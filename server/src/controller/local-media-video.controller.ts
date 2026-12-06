import type { FastifyInstance } from 'fastify'
import type { LocalMediaVideo } from '../types.ts'
import type { CatalogResource } from '../service/catalog-validation.ts'
import type { DanmakuService } from '../service/danmaku.service.ts'
import { registerCrud } from './catalog-http.ts'

/** Dependencies injected by the composition root (see app.ts / routes.ts). */
export interface LocalMediaVideoControllerDependencies {
  readonly localMediaVideoService: CatalogResource<LocalMediaVideo>
  readonly danmaku: Pick<DanmakuService, 'listSources' | 'removeEpisodeFiles'>
}

export function registerLocalMediaVideoController(
  app: FastifyInstance,
  { localMediaVideoService, danmaku }: LocalMediaVideoControllerDependencies,
): void {
  registerCrud<LocalMediaVideo>(app, '/api/local-media-videos', localMediaVideoService, async (id) => {
    const episode = localMediaVideoService.get(id)
    const sources = danmaku.listSources(episode.id)
    const result = localMediaVideoService.remove(id)
    await danmaku.removeEpisodeFiles(sources)
    return result
  })
}
