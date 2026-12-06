import { HttpError } from '../errors.ts'
import { VIDEO_EXTS } from '../model/media.model.ts'
import type { AgentRunResult } from '../agent/types.ts'
import type { ScanAncestorBinding } from '../agent/agents/bangumi.agent.ts'
import type { CatalogModels } from '../model/catalog.model.ts'
import type { DanmakuModel } from '../model/danmaku.model.ts'
import type { AppConfig, LibraryId, Logger, LocalMedia, Model } from '../types.ts'
import type { LibFolderService, ScanFolderChange } from './lib-folder.service.ts'
import type {
  DanmakuScanAgentContext, DanmakuScanAgentResult,
  EpisodeParseAgentContext, EpisodeParseAgentResult, MediaAgentContext,
} from './media-agent.service.ts'

/** 本层是否有可直接入库的视频文件（字幕/图片/压缩包不算）。 */
const hasDirectVideo = (entries: ScanFolderChange['entries']): boolean =>
  entries.items.some((item) => item.kind === 'file' && typeof item.ext === 'string' && VIDEO_EXTS.has(`.${item.ext.toLowerCase()}`))
const EPISODE_PARSE_BATCH_SIZE = 40
const EPISODE_PARSE_RETRY_MS = 60 * 60 * 1000
const DANMAKU_SEARCH_RETRY_MS = 60 * 60 * 1000

function* listAll<T>(model: Model<T>, filters: Record<string, unknown>): Iterable<T> {
  let offset = 0
  while (true) {
    const page = model.list({ limit: 1000, offset, filters })
    yield* page.items
    offset += page.items.length
    if (!page.items.length || offset >= page.total) return
  }
}

/** 扫描服务依赖的 Agent 能力；与 media-agent.service 的方法一一对应。 */
export interface ScanAgent {
  enabled(): boolean
  classify(context: MediaAgentContext): Promise<AgentRunResult>
  parseEpisodes?(context: EpisodeParseAgentContext): Promise<EpisodeParseAgentResult>
  associateDanmaku?(context: DanmakuScanAgentContext): Promise<DanmakuScanAgentResult>
}

/** 扫描服务用到媒体同步的两个入口。 */
export interface ScanMediaSync {
  findBinding(libraryId: LibraryId, relPath: string): LocalMedia | null
  syncVideos(binding: LocalMedia, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>
}

export interface ScanLibraryOptions {
  maxDepth?: number
  /** 强制重新分类所有目录（用于重试上一次 Agent 没识别出来的目录）。 */
  force?: boolean
  signal?: AbortSignal
}

export interface LibraryScanSummary {
  libraryId: string
  classified: number
  synced: number
  deferred: number
  visited: number
  changed: number
  failed: number
  episodesParsed: number
  episodesFailed: number
  danmakuLinked: number
  danmakuFailed: number
  missing: number
  durationMs: number
}

export interface ScanService {
  scanLibrary(libraryId: LibraryId, options?: ScanLibraryOptions): Promise<LibraryScanSummary>
}

export interface ScanServiceDependencies {
  libFolderService: LibFolderService
  mediaSync: ScanMediaSync
  models: CatalogModels
  settings: AppConfig
  mediaAgent?: ScanAgent
  danmaku?: Pick<DanmakuModel, 'listByEpisode'>
  logger?: Logger
}

/**
 * 扫描编排：目录变更 → 已绑定且有资料来源的直接同步视频，其余交给 Agent。
 * Agent 未启用时只做确定性同步，并把待分类目录留到下一次扫描。
 */
export function createScanService({ libFolderService, mediaSync, models, settings, mediaAgent, danmaku, logger }: ScanServiceDependencies): ScanService {
  const completedEpisodeParses = new Map<number, { fingerprint: string; retryAt: number }>()
  const completedDanmakuSearches = new Map<number, { fingerprint: string; retryAt: number }>()
  /**
   * 查出当前目录所有已绑定的祖先目录（从浅到深）。
   * 祖先绑定会递归同步视频，子目录里的视频通常已经是该作品的番外/资源；
   * 把绑定信息交给 Agent，避免它把子目录误判成新作品或重复绑定。
   */
  const ancestorBindings = (libraryId: LibraryId, relPath: string): ScanAncestorBinding[] => {
    const segments = relPath.split('/').filter(Boolean)
    const result: ScanAncestorBinding[] = []
    for (let depth = 1; depth < segments.length; depth += 1) {
      const path = segments.slice(0, depth).join('/')
      const binding = mediaSync.findBinding(libraryId, path)
      if (!binding) continue
      const media = models.media.find({ id: binding.mediaId })
      result.push({
        path,
        localMediaId: binding.id,
        mediaId: binding.mediaId,
        title: media?.title ?? '',
        season: media?.season ?? 1,
        episodeCount: media?.episodeCount ?? 0,
        dataSource: media?.dataSource ?? null,
        dataSourceUrl: media?.dataSourceUrl ?? null,
      })
    }
    return result
  }

  async function scanLibrary(libraryId: LibraryId, { maxDepth = 4, force = false, signal }: ScanLibraryOptions = {}): Promise<LibraryScanSummary> {
    const startedAt = Date.now()
    const library = settings.getLibrary(libraryId)
    const summary = {
      libraryId: library.id, classified: 0, synced: 0, deferred: 0, failed: 0,
      episodesParsed: 0, episodesFailed: 0, danmakuLinked: 0, danmakuFailed: 0,
    }
    const syncedBindings = new Set<number>()

    const result = await libFolderService.scan(library.id, {
      maxDepth, force, signal,
      onChanged: async ({ library: current, folder, entries }: ScanFolderChange): Promise<void> => {
        const binding = mediaSync.findBinding(current.id, folder.relPath)
        const media = binding ? models.media.find({ id: binding.mediaId }) : null

        // 信息已存在：不打扰模型，直接对齐视频文件。
        if (binding && media?.dataSource) {
          const synced = await mediaSync.syncVideos(binding, { signal })
          syncedBindings.add(binding.id)
          summary.synced += 1
          logger?.info?.({ library: current.id, folder: folder.relPath, ...synced }, '已绑定目录：仅同步视频')
          return
        }

        // 逐层扫描的归类边界：本层直接出现视频文件的目录才交给 Agent（绑定路径就是
        // 这个视频目录的完整相对路径）；纯容器目录不调用模型，直接标记 scanned，
        // 等子目录里真正出现视频时再绑定子目录。
        if (!hasDirectVideo(entries)) {
          logger?.info?.({ library: current.id, folder: folder.relPath }, '目录本层无视频文件：跳过归类')
          return
        }

        if (!mediaAgent?.enabled()) {
          summary.deferred += 1
          throw new HttpError(409, 'AI Agent 未启用，目录等待下次扫描', 'AI_DISABLED')
        }

        // 子目录可能位于已绑定作品内部（特典/番外/字幕组资源）；把祖先绑定信息一并交给
        // Agent，由它决定是复用祖先绑定还是报告需要拆分的独立作品。
        const ancestors = binding ? [] : ancestorBindings(current.id, folder.relPath)
        const outcome = await mediaAgent.classify({ library, folder, entries, binding, ancestors, signal })
        summary.classified += 1
        logger?.info?.({
          library: current.id, folder: folder.relPath, ancestors: ancestors.length,
          turns: outcome?.turns, toolCalls: outcome?.toolCalls,
        }, '目录已交给 Agent 处理')
      },
    })

    // 目录 mtime 未变化时不会触发 onChanged；已绑定目录仍要补扫，才能补齐新视频
    // 和缺失的视频中间帧封面。同步是幂等的，已处理的绑定不重复执行。
    const bindings = [...listAll(models.localMedia, { libraryId: library.id })]
    for (const binding of bindings) {
      if (syncedBindings.has(binding.id)) continue
      if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
      try {
        await mediaSync.syncVideos(binding, { signal })
        syncedBindings.add(binding.id)
        summary.synced += 1
      } catch (error) {
        if (signal?.aborted) throw error
        summary.failed += 1
        logger?.warn?.({ library: library.id, folder: binding.folderPath, error: (error as Error).message }, '已绑定目录补扫失败')
      }
    }

    // 剧集类型与集号由 EpisodeAgent 主导解析；放在弹幕关联之前，确保弹幕只匹配已核实的集号。
    if (mediaAgent?.parseEpisodes && mediaAgent.enabled()) {
      const now = Date.now()
      for (const [id, state] of completedEpisodeParses) {
        if (state.retryAt <= now) completedEpisodeParses.delete(id)
      }
      const byPathOrder = (left: { mediaPath: string }, right: { mediaPath: string }): number =>
        left.mediaPath.localeCompare(right.mediaPath, 'zh-CN', { numeric: true })
      const toAgentVideo = (video: {
        id: number; mediaPath: string; videoType: string; videoIndex: number; sizeBytes: number | null; durationMs: number | null
      }) => ({
        id: video.id, mediaPath: video.mediaPath, videoType: video.videoType,
        videoIndex: video.videoIndex, sizeBytes: video.sizeBytes, durationMs: video.durationMs,
      })

      for (const binding of bindings) {
        if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
        if (!syncedBindings.has(binding.id)) continue
        const media = models.media.find({ id: binding.mediaId })
        if (!media) continue

        const pendingAll = [...listAll(models.videos, { localMediaId: binding.id, missing: false })]
          .filter((video) => !video.episodeParsed)
          .sort(byPathOrder)
        if (!pendingAll.length) continue

        const fingerprintOf = (rows: typeof pendingAll): string => JSON.stringify([
          media.id, media.updatedAt, rows.map((video) => [video.id, video.mediaPath, video.mtimeMs]),
        ])
        const initialFingerprint = fingerprintOf(pendingAll)
        if (!force && completedEpisodeParses.get(binding.id)?.fingerprint === initialFingerprint) continue
        completedEpisodeParses.delete(binding.id)

        const { id, title, mediaType, season, episodeCount, airedOn, attribute } = media
        let hadError = false
        let hadToolFailure = false

        for (let offset = 0; offset < pendingAll.length; offset += EPISODE_PARSE_BATCH_SIZE) {
          if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
          const batch = pendingAll.slice(offset, offset + EPISODE_PARSE_BATCH_SIZE)
          const existing = [...listAll(models.videos, { localMediaId: binding.id, missing: false })]
            .filter((video) => video.episodeParsed)
            .sort(byPathOrder)

          let toolFailed = false
          try {
            const outcome = await mediaAgent.parseEpisodes({
              media: { id, title, mediaType, season, episodeCount, airedOn, attribute },
              localMediaId: binding.id,
              folderPath: binding.folderPath,
              existingVideos: existing.map(toAgentVideo),
              pendingVideos: batch.map(toAgentVideo),
              signal,
            })
            toolFailed = Boolean(outcome?.toolFailed)
          } catch (error) {
            if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
            hadError = true
            summary.episodesFailed += 1
            logger?.warn?.({ library: library.id, folder: binding.folderPath, error: (error as Error).message }, '自动解析剧集集数失败')
            break
          }

          if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
          const parsedInBatch = batch.filter((video) => models.videos.find({ id: video.id })?.episodeParsed).length
          summary.episodesParsed += parsedInBatch
          if (toolFailed && parsedInBatch < batch.length) {
            hadToolFailure = true
            summary.episodesFailed += 1
          }
          if (parsedInBatch === 0) break
        }

        if (!hadError && !hadToolFailure) {
          const remaining = [...listAll(models.videos, { localMediaId: binding.id, missing: false })]
            .filter((video) => !video.episodeParsed)
            .sort(byPathOrder)
          if (remaining.length) {
            completedEpisodeParses.set(binding.id, {
              fingerprint: fingerprintOf(remaining),
              retryAt: Date.now() + EPISODE_PARSE_RETRY_MS,
            })
          }
        }
      }
    }

    if (danmaku && mediaAgent?.associateDanmaku && mediaAgent.enabled()) {
      const now = Date.now()
      for (const [id, search] of completedDanmakuSearches) {
        if (search.retryAt <= now) completedDanmakuSearches.delete(id)
      }
      for (const binding of bindings) {
        if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
        if (!syncedBindings.has(binding.id)) continue
        const media = models.media.find({ id: binding.mediaId })
        if (media?.mediaType !== 'anime') continue

        const episodes = [...listAll(models.videos, { localMediaId: binding.id, videoType: 'main', missing: false })]
          .filter(video => video.episodeParsed && Number.isSafeInteger(video.videoIndex) && video.videoIndex > 0 && !danmaku.listByEpisode(video.id).length)
          .map(video => ({ id: video.id, number: video.videoIndex, title: video.title }))
        if (!episodes.length) continue

        const fingerprint = JSON.stringify([media.id, media.updatedAt, episodes.map(({ id, number }) => [id, number])])
        if (!force && completedDanmakuSearches.get(binding.id)?.fingerprint === fingerprint) continue
        completedDanmakuSearches.delete(binding.id)

        const { id, title, season, episodeCount, airedOn, attribute } = media
        let completed = false
        let toolFailed = false
        try {
          const outcome = await mediaAgent.associateDanmaku({
            media: { id, title, season, episodeCount, airedOn, attribute },
            localMediaId: binding.id, folderPath: binding.folderPath, episodes, signal,
          })
          toolFailed = Boolean(outcome?.toolFailed)
          completed = outcome?.stopReason === 'stop' && !toolFailed
        } catch (error) {
          if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
          summary.danmakuFailed += 1
          logger?.warn?.({ library: library.id, folder: binding.folderPath, error: (error as Error).message }, '自动关联弹幕失败')
        }
        if (signal?.aborted) throw new HttpError(499, '扫描已取消', 'CANCELLED')
        const linked = episodes.filter(episode => danmaku.listByEpisode(episode.id).length).length
        summary.danmakuLinked += linked
        if (toolFailed && linked < episodes.length) summary.danmakuFailed += 1
        if (completed && linked < episodes.length) {
          completedDanmakuSearches.set(binding.id, { fingerprint, retryAt: Date.now() + DANMAKU_SEARCH_RETRY_MS })
        }
      }
    }

    return { ...summary, ...result, failed: summary.failed + result.failed, durationMs: Date.now() - startedAt }
  }

  return { scanLibrary }
}
