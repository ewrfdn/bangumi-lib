import { open } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import { HttpError } from '../errors.ts'
import type { DanmakuSource } from '../model/danmaku.model.ts'
import type { DanmakuService } from '../service/danmaku.service.ts'
import type { CatalogResource } from '../service/catalog-validation.ts'
import { bodyFields, id } from '../service/catalog-validation.ts'
import type { LocalMediaVideo } from '../types.ts'

interface EpisodeRoute {
  Params: { episodeId: string }
}
interface SourceRoute {
  Params: { episodeId: string; sourceId: string }
}

const episodeRoute = '/api/episodes/:episodeId/danmaku'

function sourceResponse(source: DanmakuSource) {
  return {
    ...source,
    downloadUrl: source.downloadedPath ? `/api/episodes/${source.episodeId}/danmaku/${source.id}/raw` : null,
  }
}

export function registerDanmakuController(app: FastifyInstance, { danmaku, episodes }: {
  danmaku: DanmakuService
  episodes: Pick<CatalogResource<LocalMediaVideo>, 'get'>
}): void {
  app.get<EpisodeRoute>(episodeRoute, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const episode = episodes.get(request.params.episodeId)
    return { items: danmaku.listSources(episode.id).map(sourceResponse) }
  })

  app.post<EpisodeRoute & { Body: unknown }>(episodeRoute, (request, reply) => {
    const episode = episodes.get(request.params.episodeId)
    const body = bodyFields(request.body, { sourceSite: value => value, originalUrl: value => value },
      { sourceSite: 'tucao' }, ['originalUrl'])
    return reply.code(201).send({ item: sourceResponse(danmaku.addSource(episode.id, body.sourceSite, body.originalUrl)) })
  })

  app.post<EpisodeRoute>(`${episodeRoute}/sync`, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const episode = episodes.get(request.params.episodeId)
    return danmaku.syncEpisode(episode.id)
  })

  app.get<EpisodeRoute>(`${episodeRoute}/playback`, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const episode = episodes.get(request.params.episodeId)
    return danmaku.loadCachedEpisode(episode.id)
  })

  app.delete<SourceRoute>(`${episodeRoute}/:sourceId`, async (request) => {
    const episode = episodes.get(request.params.episodeId)
    const removed = await danmaku.removeSource(episode.id, id(request.params.sourceId))
    if (!removed) throw new HttpError(404, '弹幕来源不存在')
    return { ok: true }
  })

  app.get<SourceRoute>(`${episodeRoute}/:sourceId/raw`, { exposeHeadRoute: false }, async (request, reply) => {
    const episode = episodes.get(request.params.episodeId)
    const sourceId = id(request.params.sourceId)
    for (let attempt = 0; attempt < 2; attempt++) {
      const resource = await danmaku.getRawFile(episode.id, sourceId)
      if (!resource) continue
      try {
        const file = await open(resource.path, 'r')
        const extension = /^[a-z\d]+$/i.test(resource.type) ? resource.type : 'bin'
        return reply.type('application/octet-stream').header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Disposition', `attachment; filename="danmaku-${episode.id}-${sourceId}.${extension}"`)
          .send(file.createReadStream())
      } catch (error) {
        // A refresh may have replaced the file between resolving the path and opening it.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    throw new HttpError(404, '弹幕原文件尚未下载')
  })
}
