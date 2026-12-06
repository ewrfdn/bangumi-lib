import type { CatalogModels } from '../../model/catalog.model.ts'
import type { AgentTool } from '../types.ts'
import { array, fail, integer, number, object, ok } from './tool-kit.ts'

export interface EpisodeToolDependencies {
  models: CatalogModels
  mediaId: number
  localMediaId: number
  pendingIds: ReadonlyArray<number>
}

interface ParsedVideoUpdate {
  id: number
  videoType: 'main' | 'extra'
  videoIndex: number
}

const MAX_BATCH = 100

/**
 * 剧集解析专用工具：把 Agent 根据路径/文件名/时长判定的正片/番外与集号批量落库，
 * 并标记 episodeParsed = true。严格限定在当前 localMediaId + mediaId 范围内。
 */
export function createEpisodeTools({ models, mediaId, localMediaId, pendingIds }: EpisodeToolDependencies): AgentTool[] {
  const remaining = new Set(pendingIds)

  return [
    {
      name: 'save_video_episodes',
      label: '保存剧集解析结果',
      description: '批量保存视频的正片/番外类型与集号，并标记为已解析。所有 pendingVideos 均保存完毕后自动结束。',
      parameters: object({
        videos: array(object({
          id: integer('视频记录 ID，必须来自本次提供的视频列表'),
          videoType: { type: 'string', enum: ['main', 'extra'], description: 'main=正片，extra=番外/特典/SP/PV/OP/ED/总集篇' },
          videoIndex: number('集号；正片必须是非负整数（如 1、2、12，第 0 话可用 0）；番外排在正片之后（如 12.01、12.02）'),
        }, ['id', 'videoType', 'videoIndex']), `已解析的视频列表，每次 1-${MAX_BATCH} 条`),
      }, ['videos']),
      executionMode: 'sequential',
      async execute(_id, params, signal) {
        signal?.throwIfAborted()
        const list = Array.isArray(params.videos) ? params.videos : fail('videos 必须是数组')
        if (!list.length || list.length > MAX_BATCH) fail(`一次需要提交 1-${MAX_BATCH} 条视频`)

        const seen = new Set<number>()
        const updates: ParsedVideoUpdate[] = []
        for (const item of list) {
          const videoId = Number(item?.id)
          if (!Number.isSafeInteger(videoId) || videoId < 1) fail(`视频 ID 无效：${String(item?.id)}`)
          if (seen.has(videoId)) fail(`视频 ID 重复：${videoId}`)
          seen.add(videoId)

          const video = models.videos.find({ id: videoId })
          if (!video || video.localMediaId !== localMediaId || video.mediaId !== mediaId || video.missing) {
            fail(`视频 ${videoId} 不在当前待解析目录范围内`)
          }

          const videoType = item?.videoType
          if (videoType !== 'main' && videoType !== 'extra') {
            fail(`视频 ${videoId} 的 videoType 必须是 main 或 extra`)
          }

          const videoIndex = Number(item?.videoIndex)
          if (!Number.isFinite(videoIndex) || videoIndex < 0 || videoIndex > 1_000_000) {
            fail(`视频 ${videoId} 的 videoIndex 无效`)
          }
          if (videoType === 'main' && !Number.isInteger(videoIndex)) {
            fail(`视频 ${videoId} 是正片，videoIndex 必须是整数；如为 11.5/6.5 等总集篇或特别篇请将 videoType 设为 extra`)
          }
          updates.push({ id: videoId, videoType, videoIndex })
        }

        models.transaction(() => {
          for (const update of updates) {
            models.videos.update({ id: update.id }, {
              videoType: update.videoType,
              videoIndex: update.videoIndex,
              episodeParsed: true,
            })
          }
        })

        for (const update of updates) remaining.delete(update.id)
        const remainingPendingIds = [...remaining]
        const details = {
          saved: updates.length,
          remainingPending: remainingPendingIds.length,
          ...(remainingPendingIds.length ? { remainingPendingIds } : {}),
        }
        return { ...ok(details), ...(remainingPendingIds.length === 0 ? { terminate: true } : {}) }
      },
    },
  ]
}
