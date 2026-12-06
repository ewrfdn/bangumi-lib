import { HttpError } from '../../errors.ts'
import type { CatalogModels } from '../../model/catalog.model.ts'
import type { DanmakuService } from '../../service/danmaku.service.ts'
import type { Media } from '../../types.ts'
import { BaseAgent } from '../base.agent.ts'
import { createDanmakuTools } from '../tools/danmaku.tools.ts'

export interface DanmakuAgentContext {
  media: Pick<Media, 'id' | 'title' | 'season' | 'episodeCount' | 'airedOn'> & { attribute?: Media['attribute'] }
  localMediaId: number
  folderPath: string
  episodes: ReadonlyArray<{ id: number; number: number; title: string }>
}

export class DanmakuAgent extends BaseAgent<DanmakuAgentContext> {
  readonly type = 'danmaku'
  readonly label = '扫描弹幕关联'
  readonly maxTurns = 6
  readonly maxToolCalls = 12
  readonly timeoutMs = 45_000

  readonly #danmaku: DanmakuService
  readonly #models: CatalogModels

  constructor(danmaku: DanmakuService, models: CatalogModels) {
    super()
    this.#danmaku = danmaku
    this.#models = models
  }

  systemPrompt(): string {
    return this.promptFile('danmaku-scan.md')
  }

  userPrompt({ media, folderPath, episodes }: DanmakuAgentContext): string {
    const metadata = media.attribute?.metadata as { originalTitle?: string; aliases?: string[] } | undefined
    return JSON.stringify({
      title: media.title,
      originalTitle: metadata?.originalTitle,
      aliases: Array.isArray(metadata?.aliases) ? metadata.aliases.slice(0, 8) : [],
      season: media.season,
      episodeCount: media.episodeCount,
      airedOn: media.airedOn,
      folderPath,
      episodes: episodes.map(({ id, number }) => ({ id, number })),
    })
  }

  tools({ media, localMediaId, episodes }: DanmakuAgentContext) {
    const allowed = new Map(episodes.map((episode) => [episode.id, episode]))
    const isCurrent = (episode: { id: number; number: number }): boolean => {
      const video = this.#models.videos.find({ id: episode.id })
      return video?.localMediaId === localMediaId && video.mediaId === media.id && !video.missing &&
        video.videoType === 'main' && video.videoIndex === episode.number
    }
    return createDanmakuTools({
      danmaku: this.#danmaku,
      requireEpisode(id) {
        const episode = allowed.get(id)
        if (!episode || !isCurrent(episode)) throw new HttpError(404, '剧集不在本次弹幕关联范围内')
      },
      scan: { episodes: () => episodes.filter(isCurrent), transaction: this.#models.transaction },
    })
  }
}
