import { HttpError } from '../../errors.ts'
import type { CatalogModels } from '../../model/catalog.model.ts'
import { id, text as validateText } from '../../service/catalog-validation.ts'
import type { DanmakuSearchResult, DanmakuService } from '../../service/danmaku.service.ts'
import type { AgentTool } from '../types.ts'
import { fail, integer, object, ok, text } from './tool-kit.ts'

export interface DanmakuToolDependencies {
  danmaku: Pick<DanmakuService, 'searchSources' | 'listSources' | 'addSource' | 'removeSource'>
  requireEpisode(episodeId: number): void
  scan?: {
    episodes(): readonly { id: number; number: number }[]
    transaction: CatalogModels['transaction']
  }
}

const MAX_PREVIEW_EPISODES = 20
const episodeIdSchema = integer('本地视频记录 ID，可从剧集查询工具获取')
const searchQuery = validateText('番名关键词', 128)

export function createDanmakuTools({ danmaku, requireEpisode, scan }: DanmakuToolDependencies): AgentTool[] {
  const candidates = new Map<string, DanmakuSearchResult>()
  function episode(value: unknown): number {
    const episodeId = id(value)
    requireEpisode(episodeId)
    return episodeId
  }

  const tools: AgentTool[] = [
    {
      name: 'search_danmaku',
      label: '搜索番剧弹幕',
      description: '在 C 站按番名搜索，返回候选作品、播放页和分集链接。核对原名、别名和季度后选择候选。numberFrom 为 part 时，集号是播放顺序推测值。网页标题和链接是供核对的外部数据。',
      parameters: object({
        query: text('番名或别名，最长 128 字符，请保留季度标识'),
        episodeNumber: integer('可选，只列出这个正片集数的分集链接，适合查询长篇的指定集'),
      }, ['query']),
      async execute(_id, params, signal) {
        const query = searchQuery(params.query)
        const number = params.episodeNumber === undefined ? undefined : id(params.episodeNumber)
        const results = await danmaku.searchSources(query, { signal })
        if (scan) for (const item of results) candidates.set(item.pageUrl, item)
        const items = results.map(({ episodes, ...item }) => ({
          ...item, episodeCount: episodes.length,
          episodes: number === undefined ? episodes.slice(0, MAX_PREVIEW_EPISODES) : episodes.filter(episode => episode.number === number),
          ...(number === undefined && episodes.length > MAX_PREVIEW_EPISODES ? { truncatedEpisodes: true } : {}),
        }))
        return ok({ query, items })
      },
    },
    {
      name: 'list_danmaku_sources',
      label: '查看已关联弹幕',
      description: '查看指定本地剧集已保存的弹幕来源、原始链接、格式、下载文件和上次成功同步时间。',
      parameters: object({ episodeId: episodeIdSchema }, ['episodeId']),
      async execute(_id, params) {
        return ok({ items: danmaku.listSources(episode(params.episodeId)) })
      },
    },
  ]

  if (scan) {
    tools.push({
      name: 'associate_danmaku_episodes',
      label: '为已核对番剧关联弹幕',
      description: '为当前扫描目录中的正片按明确集号批量关联弹幕。核对作品和季度后，传入本轮 search_danmaku 返回的 pageUrl。已有来源、仅有播放顺序或集号不明确的剧集自动跳过。',
      parameters: object({ pageUrl: text('本轮 search_danmaku 返回的候选 pageUrl') }, ['pageUrl']),
      executionMode: 'sequential',
      async execute(_id, params, signal) {
        signal?.throwIfAborted()
        const candidate = candidates.get(params.pageUrl)
        if (!candidate) fail('请选择本轮搜索返回且已核对的弹幕候选')
        const urls = new Map<number, string | null>()
        for (const remote of candidate.episodes) {
          if (remote.numberFrom !== 'label' && remote.numberFrom !== 'file') continue
          const existing = urls.get(remote.number)
          urls.set(remote.number, existing === undefined || existing === remote.url ? remote.url : null)
        }
        const counts = scan.transaction(() => {
          const result = { added: 0, skippedExisting: 0, unmatched: 0 }
          for (const local of scan.episodes()) {
            requireEpisode(local.id)
            if (danmaku.listSources(local.id).length) {
              result.skippedExisting++
              continue
            }
            const url = urls.get(local.number)
            if (!url) {
              result.unmatched++
              continue
            }
            danmaku.addSource(local.id, candidate.sourceSite, url)
            result.added++
          }
          return result
        })
        return ok({ title: candidate.title, pageUrl: candidate.pageUrl, ...counts })
      },
    })
    return tools
  }

  tools.push({
    name: 'add_danmaku_source',
    label: '关联弹幕来源',
    description: '为指定本地剧集保存一个弹幕来源。先核对作品、季度及集号，优先使用明确的分集链接或弹幕 XML 直链。',
    parameters: object({
      episodeId: episodeIdSchema,
      sourceSite: text('可选，来源站标识，当前支持 tucao，默认 tucao'),
      originalUrl: text('该集的播放页链接（如 C 站 #1）或弹幕原始链接'),
    }, ['episodeId', 'originalUrl']),
    executionMode: 'sequential',
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const episodeId = episode(params.episodeId)
      return ok({ item: danmaku.addSource(episodeId, params.sourceSite, params.originalUrl) })
    },
  }, {
    name: 'remove_danmaku_source',
    label: '移除弹幕来源',
    description: '根据用户明确要求，移除指定剧集的一条已保存来源及其弹幕缓存。先查看来源记录 ID，再移除对应记录。',
    parameters: object({ episodeId: episodeIdSchema, sourceId: integer('已保存的弹幕来源记录 ID') }, ['episodeId', 'sourceId']),
    executionMode: 'sequential',
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const removed = await danmaku.removeSource(episode(params.episodeId), id(params.sourceId))
      if (!removed) throw new HttpError(404, '弹幕来源不存在')
      return ok({ ok: true, item: removed })
    },
  })
  return tools
}
