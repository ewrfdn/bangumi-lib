import type { CatalogModels } from '../../model/catalog.model.ts'
import type { Media } from '../../types.ts'
import { BaseAgent } from '../base.agent.ts'
import { createEpisodeTools } from '../tools/episode.tools.ts'

export interface EpisodeAgentVideo {
  id: number
  mediaPath: string
  videoType: string
  videoIndex: number
  sizeBytes: number | null
  durationMs: number | null
}

export interface EpisodeAgentContext {
  media: Pick<Media, 'id' | 'title' | 'mediaType' | 'season' | 'episodeCount' | 'airedOn'> & { attribute?: Media['attribute'] }
  localMediaId: number
  folderPath: string
  existingVideos: ReadonlyArray<EpisodeAgentVideo>
  pendingVideos: ReadonlyArray<EpisodeAgentVideo>
}

const COMPACT_EXISTING_LIMIT = 30
const EXISTING_MAIN_LIMIT = 60

const formatPending = (video: EpisodeAgentVideo) => ({
  id: video.id,
  path: video.mediaPath,
  ...(video.sizeBytes ? { sizeMB: Number((video.sizeBytes / 1048576).toFixed(1)) } : {}),
  ...(video.durationMs ? { durationSec: Math.round(video.durationMs / 1000) } : {}),
})

const formatExisting = (video: EpisodeAgentVideo) => ({
  id: video.id,
  path: video.mediaPath,
  type: video.videoType,
  index: video.videoIndex,
})

/**
 * 剧集解析 Agent：读取影视资料与视频文件名/目录/大小/时长，
 * 批量判定每个视频是正片（main）还是番外（extra）及其集号（videoIndex）。
 */
export class EpisodeAgent extends BaseAgent<EpisodeAgentContext> {
  readonly type = 'episode'
  readonly label = '剧集集数解析'
  readonly maxTurns = 4
  readonly maxToolCalls = 8
  readonly timeoutMs = 90_000

  readonly #models: CatalogModels

  constructor(models: CatalogModels) {
    super()
    this.#models = models
  }

  systemPrompt(): string {
    return this.promptFile('episode-parse.md')
  }

  userPrompt({ media, folderPath, existingVideos, pendingVideos }: EpisodeAgentContext): string {
    const metadata = media.attribute?.metadata as { originalTitle?: string; aliases?: string[] } | undefined
    const payload: Record<string, unknown> = {
      media: {
        id: media.id,
        title: media.title,
        originalTitle: metadata?.originalTitle ?? null,
        aliases: Array.isArray(metadata?.aliases) ? metadata.aliases.slice(0, 6) : [],
        mediaType: media.mediaType,
        season: media.season,
        episodeCount: media.episodeCount,
        airedOn: media.airedOn,
      },
      folderPath,
    }
    if (existingVideos.length <= COMPACT_EXISTING_LIMIT) {
      payload.existingVideos = existingVideos.map(formatExisting)
    } else {
      const existingMain = existingVideos.filter((video) => video.videoType === 'main')
      const existingExtra = existingVideos.filter((video) => video.videoType === 'extra')
      const maxExtraIndex = existingExtra.reduce((max, video) => Math.max(max, video.videoIndex), 0)
      payload.existingMain = existingMain.slice(0, EXISTING_MAIN_LIMIT).map(formatExisting)
      payload.existingExtraSummary = {
        count: existingExtra.length,
        maxIndex: maxExtraIndex,
        recent: existingExtra.slice(-5).map(formatExisting),
      }
    }
    payload.pendingVideos = pendingVideos.map(formatPending)
    return `请解析以下待解析视频的正片/番外类型与集号，并调用 save_video_episodes 批量保存。\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``
  }

  tools({ media, localMediaId, pendingVideos }: EpisodeAgentContext) {
    return createEpisodeTools({
      models: this.#models,
      mediaId: media.id,
      localMediaId,
      pendingIds: pendingVideos.map((video) => video.id),
    })
  }
}
