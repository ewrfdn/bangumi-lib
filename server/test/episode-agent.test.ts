import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'anishare-episode-agent-'))
process.env.ENV_FILE = path.join(temporary, 'missing.env')
process.env.DATA_DIR = path.join(temporary, 'data')
process.env.BANGUMI_LIBRARY = path.join(temporary, 'library')

const { config } = await import('../src/config.ts')
const { createDatabase } = await import('../src/model/database.ts')
const { createCatalogService } = await import('../src/service/catalog.service.ts')
const { createLocalMediaService } = await import('../src/service/local-media.service.ts')
const { createMediaSyncService } = await import('../src/service/media-sync.service.ts')
const { createScanService } = await import('../src/service/scan.service.ts')
const { EpisodeAgent } = await import('../src/agent/agents/episode.agent.ts')
const { createEpisodeTools } = await import('../src/agent/tools/episode.tools.ts')

test.after(() => fs.rm(temporary, { recursive: true, force: true }))

test('save_video_episodes validates scope/types atomically and terminates once pending IDs finish', (t) => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const models = db.catalog
  const catalog = createCatalogService(models)
  const media = catalog.create({ title: '学生会也有洞！', mediaType: 'anime', episodeCount: 12 })
  const otherMedia = catalog.create({ title: '其他番剧', mediaType: 'anime', episodeCount: 12 })
  const binding = models.localMedia.create({
    libraryId: 'bangumi', folderName: '学生会也有洞', folderPath: '学生会也有洞', folderHash: 'h1', mediaId: media.id,
  })
  const otherBinding = models.localMedia.create({
    libraryId: 'bangumi', folderName: '其他番剧', folderPath: '其他番剧', folderHash: 'h2', mediaId: otherMedia.id,
  })
  const ep0 = models.videos.create({
    localMediaId: binding.id, mediaId: media.id, mediaPath: '第0话.mp4', title: '第0话.mp4',
    videoType: 'main', videoIndex: 1, episodeParsed: false, mtimeMs: 1,
  })
  const ep1 = models.videos.create({
    localMediaId: binding.id, mediaId: media.id, mediaPath: '[Nekomoe][01][1080p].mp4', title: '[Nekomoe][01][1080p].mp4',
    videoType: 'main', videoIndex: 2, episodeParsed: false, mtimeMs: 1,
  })
  const extra = models.videos.create({
    localMediaId: binding.id, mediaId: media.id, mediaPath: '特典/PV.mkv', title: 'PV.mkv',
    videoType: 'main', videoIndex: 3, episodeParsed: false, mtimeMs: 1,
  })
  const outsider = models.videos.create({
    localMediaId: otherBinding.id, mediaId: otherMedia.id, mediaPath: '01.mkv', title: '01.mkv',
    videoType: 'main', videoIndex: 1, episodeParsed: false, mtimeMs: 1,
  })

  const [saveTool] = createEpisodeTools({
    models, mediaId: media.id, localMediaId: binding.id, pendingIds: [ep0.id, ep1.id, extra.id],
  })

  return (async () => {
    // 非法输入原子拒绝，不能部分落库。
    await assert.rejects(
      saveTool.execute('bad-1', { videos: [{ id: ep1.id, videoType: 'main', videoIndex: 11.5 }] }),
      /必须是整数/,
    )
    await assert.rejects(
      saveTool.execute('bad-2', { videos: [{ id: outsider.id, videoType: 'main', videoIndex: 1 }] }),
      /不在当前待解析目录范围内/,
    )
    await assert.rejects(
      saveTool.execute('bad-3', {
        videos: [
          { id: ep1.id, videoType: 'main', videoIndex: 1 },
          { id: ep1.id, videoType: 'main', videoIndex: 2 },
        ],
      }),
      /重复/,
    )
    assert.equal(models.videos.find({ id: ep1.id }).episodeParsed, false)

    // 部分提交返回 remainingPendingIds 且不终止循环。
    const partial = await saveTool.execute('call-1', {
      videos: [
        { id: ep0.id, videoType: 'main', videoIndex: 0 },
        { id: ep1.id, videoType: 'main', videoIndex: 1 },
      ],
    })
    assert.equal(partial.terminate, undefined)
    assert.deepEqual(partial.details, { saved: 2, remainingPending: 1, remainingPendingIds: [extra.id] })
    assert.equal(models.videos.find({ id: ep0.id }).videoIndex, 0)
    assert.equal(models.videos.find({ id: ep0.id }).episodeParsed, true)
    assert.equal(models.videos.find({ id: ep1.id }).videoIndex, 1)
    assert.equal(models.videos.find({ id: ep1.id }).episodeParsed, true)

    // 补齐剩余项后自动 terminate。
    const finished = await saveTool.execute('call-2', {
      videos: [{ id: extra.id, videoType: 'extra', videoIndex: 12.01 }],
    })
    assert.equal(finished.terminate, true)
    assert.deepEqual(finished.details, { saved: 1, remainingPending: 0 })
    const savedExtra = models.videos.find({ id: extra.id })
    assert.equal(savedExtra.videoType, 'extra')
    assert.equal(savedExtra.videoIndex, 12.01)
    assert.equal(savedExtra.episodeParsed, true)
  })()
})

test('EpisodeAgent formats compact prompts for both normal and large folders', (t) => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const agent = new EpisodeAgent(db.catalog)
  assert.equal(agent.type, 'episode')
  assert.match(agent.systemPrompt(), /save_video_episodes/)

  const smallPrompt = agent.userPrompt({
    media: {
      id: 5, title: '学生会也有洞！', mediaType: 'anime', season: 1, episodeCount: 12, airedOn: '2026-10-01',
      attribute: { metadata: { originalTitle: '生徒会にも穴はある！', aliases: ['NamaAnaru'] } },
    },
    localMediaId: 5,
    folderPath: '学生会也有洞',
    existingVideos: [
      { id: 31, mediaPath: '[Nekomoe][01].mp4', videoType: 'main', videoIndex: 1, sizeBytes: 374_000_000, durationMs: 1425_000 },
    ],
    pendingVideos: [
      { id: 32, mediaPath: '[Sakurato][07].mkv', videoType: 'main', videoIndex: 2, sizeBytes: 307_920_965, durationMs: 1420_000 },
    ],
  })
  assert.match(smallPrompt, /"existingVideos"/)
  assert.match(smallPrompt, /"durationSec": 1420/)
  assert.match(smallPrompt, /"originalTitle": "生徒会にも穴はある！"/)

  const largeExisting = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: index + 1, mediaPath: `ep-${index + 1}.mkv`, videoType: 'main', videoIndex: index + 1, sizeBytes: 500_000_000, durationMs: 1420_000,
    })),
    ...Array.from({ length: 25 }, (_, index) => ({
      id: 100 + index, mediaPath: `特典/sp-${index + 1}.mkv`, videoType: 'extra',
      videoIndex: Number((12 + (index + 1) / 100).toFixed(2)), sizeBytes: 20_000_000, durationMs: 30_000,
    })),
  ]
  const largePrompt = agent.userPrompt({
    media: { id: 10, title: '吊带袜天使', mediaType: 'anime', season: 1, episodeCount: 13, airedOn: '2010-10-01' },
    localMediaId: 10,
    folderPath: '吊带袜天使',
    existingVideos: largeExisting,
    pendingVideos: [
      { id: 200, mediaPath: '特典/sp-26.mkv', videoType: 'main', videoIndex: 38, sizeBytes: 15_000_000, durationMs: 25_000 },
    ],
  })
  assert.match(largePrompt, /"existingMain"/)
  assert.match(largePrompt, /"existingExtraSummary"/)
  assert.match(largePrompt, /"maxIndex": 12\.25/)
})

test('scan runs EpisodeAgent in batches before DanmakuAgent, preserves parsed rows, and resets on rebind', async (t) => {
  const libraryRoot = path.join(temporary, 'library')
  const showDir = path.join(libraryRoot, '学生会也有洞')
  await fs.mkdir(showDir, { recursive: true })
  const filenames = [
    '[Nekomoe kissaten][Seitokai ni mo Ana wa Aru!][01][1080p][JPSC].mp4',
    '[Sakurato] Seitokai ni mo Ana wa Aru！ [07][HEVC-10bit 1080P AAC][CHS&CHT].mkv',
    '[Dynamis One] Seitokai ni mo Ana wa Aru! - 09 (Baha 1920x1080 AVC AAC MP4) [9E081158].mp4',
    '特典/PV 01.mkv',
  ]
  await fs.mkdir(path.join(showDir, '特典'), { recursive: true })
  for (const rel of filenames) await fs.writeFile(path.join(showDir, rel), 'video-data')

  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const models = db.catalog
  const catalog = createCatalogService(models)
  const localMedia = createLocalMediaService(models, config)
  const mediaSync = createMediaSyncService({ models, settings: config, localMediaService: localMedia })
  const media1 = catalog.create({ title: '学生会也有洞！', mediaType: 'anime', episodeCount: 12, dataSource: 'bangumi' })
  const media2 = catalog.create({ title: '学生会也有洞！ 第二季', mediaType: 'anime', season: 2, episodeCount: 12, dataSource: 'bangumi' })
  await mediaSync.bindFolder({ libraryId: 'bangumi', relPath: '学生会也有洞', mediaId: media1.id })

  const binding = mediaSync.findBinding('bangumi', '学生会也有洞')
  const initialVideos = models.videos.list({ limit: 20, offset: 0, filters: { localMediaId: binding.id } }).items
  assert.equal(initialVideos.length, 4)
  assert.equal(initialVideos.every((video) => video.episodeParsed === false), true)

  const order = []
  const danmakuRequested = []
  const parseCalls = []

  const scanner = createScanService({
    settings: config, models, danmaku: db.danmaku, mediaSync,
    libFolderService: { async scan() { return { visited: 0, changed: 0, failed: 0, missing: 0, durationMs: 0 } } },
    mediaAgent: {
      enabled: () => true,
      async classify() { throw new Error('already bound') },
      async parseEpisodes(context) {
        order.push('parseEpisodes')
        parseCalls.push(context)
        const [save] = createEpisodeTools({
          models, mediaId: context.media.id, localMediaId: context.localMediaId,
          pendingIds: context.pendingVideos.map((v) => v.id),
        })
        const mapped = context.pendingVideos.map((video) => {
          if (video.mediaPath.includes('[01]')) return { id: video.id, videoType: 'main', videoIndex: 1 }
          if (video.mediaPath.includes('[07]')) return { id: video.id, videoType: 'main', videoIndex: 7 }
          if (video.mediaPath.includes('09')) return { id: video.id, videoType: 'main', videoIndex: 9 }
          return { id: video.id, videoType: 'extra', videoIndex: 12.01 }
        })
        await save.execute('save-1', { videos: mapped })
        return { text: '', model: 'test', stopReason: 'toolUse' }
      },
      async associateDanmaku({ episodes }) {
        order.push('associateDanmaku')
        danmakuRequested.push(episodes.map((ep) => ep.number).sort((a, b) => a - b))
        for (const ep of episodes) {
          db.danmaku.add({ episodeId: ep.id, sourceSite: 'tucao', originalUrl: `https://www.tucao.my/play/h4107864/#${ep.number}`, type: 'xml' })
        }
        return { text: '', model: 'test', stopReason: 'stop' }
      },
    },
  })

  // 第一次扫描：先由 EpisodeAgent 解析全部 4 个文件，再把已解析的 1/7/9 正片交给 DanmakuAgent。
  const first = await scanner.scanLibrary('bangumi')
  assert.deepEqual(order, ['parseEpisodes', 'associateDanmaku'])
  assert.equal(first.episodesParsed, 4)
  assert.equal(first.episodesFailed, 0)
  assert.deepEqual(danmakuRequested, [[1, 7, 9]])
  assert.equal(first.danmakuLinked, 3)

  // 第二次扫描无新文件：syncVideos 保留已解析结果，EpisodeAgent 不再被调用。
  parseCalls.length = 0
  const second = await scanner.scanLibrary('bangumi')
  assert.equal(parseCalls.length, 0)
  assert.equal(second.episodesParsed, 0)
  const afterSecond = models.videos.list({ limit: 20, offset: 0, filters: { localMediaId: binding.id } }).items
  assert.deepEqual(
    afterSecond.map((v) => [v.mediaPath, v.videoType, v.videoIndex, v.episodeParsed]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['[Dynamis One] Seitokai ni mo Ana wa Aru! - 09 (Baha 1920x1080 AVC AAC MP4) [9E081158].mp4', 'main', 9, true],
      ['[Nekomoe kissaten][Seitokai ni mo Ana wa Aru!][01][1080p][JPSC].mp4', 'main', 1, true],
      ['[Sakurato] Seitokai ni mo Ana wa Aru！ [07][HEVC-10bit 1080P AAC][CHS&CHT].mkv', 'main', 7, true],
      ['特典/PV 01.mkv', 'extra', 12.01, true],
    ],
  )

  // 换绑到新影视后，episodeParsed 重置为 false，触发重新解析。
  await mediaSync.bindFolder({ libraryId: 'bangumi', relPath: '学生会也有洞', mediaId: media2.id })
  const afterRebind = models.videos.list({ limit: 20, offset: 0, filters: { localMediaId: binding.id } }).items
  assert.equal(afterRebind.every((v) => v.episodeParsed === false), true)
})

test('scan splits large pending folders into batches of 40 and passes prior parsed videos forward', async (t) => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const models = db.catalog
  const catalog = createCatalogService(models)
  const media = catalog.create({ title: '大目录测试', mediaType: 'anime', episodeCount: 12, dataSource: 'bangumi' })
  const binding = models.localMedia.create({
    libraryId: 'bangumi', folderName: '大目录测试', folderPath: '大目录测试', folderHash: 'large-1', mediaId: media.id,
  })
  for (let i = 1; i <= 55; i += 1) {
    models.videos.create({
      localMediaId: binding.id, mediaId: media.id, mediaPath: `file-${String(i).padStart(2, '0')}.mkv`,
      title: `file-${i}.mkv`, videoType: 'main', videoIndex: i, episodeParsed: false, mtimeMs: 1,
    })
  }

  const batchSizes = []
  const existingCounts = []
  const scanner = createScanService({
    settings: config, models,
    libFolderService: { async scan() { return { visited: 0, changed: 0, failed: 0, missing: 0, durationMs: 0 } } },
    mediaSync: { findBinding: () => null, async syncVideos() { return {} } },
    mediaAgent: {
      enabled: () => true,
      async classify() { throw new Error('unused') },
      async parseEpisodes(context) {
        batchSizes.push(context.pendingVideos.length)
        existingCounts.push(context.existingVideos.length)
        const [save] = createEpisodeTools({
          models, mediaId: context.media.id, localMediaId: context.localMediaId,
          pendingIds: context.pendingVideos.map((v) => v.id),
        })
        await save.execute('batch', {
          videos: context.pendingVideos.map((v, idx) => ({
            id: v.id,
            videoType: context.existingVideos.length + idx < 12 ? 'main' : 'extra',
            videoIndex: context.existingVideos.length + idx < 12
              ? context.existingVideos.length + idx + 1
              : Number((12 + (context.existingVideos.length + idx - 11) / 100).toFixed(2)),
          })),
        })
        return { text: '', model: 'test', stopReason: 'toolUse' }
      },
    },
  })

  const summary = await scanner.scanLibrary('bangumi')
  assert.deepEqual(batchSizes, [40, 15])
  assert.deepEqual(existingCounts, [0, 40])
  assert.equal(summary.episodesParsed, 55)
  assert.equal(summary.episodesFailed, 0)
})
