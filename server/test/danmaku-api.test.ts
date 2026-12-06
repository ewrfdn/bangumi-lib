import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Response } from 'undici'

test('a catalog video exposes its episode, syncs several sources, and can download the last good original', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'anishare-danmaku-'))
  const library = path.join(temporary, 'library')
  const dataDir = path.join(temporary, 'data')
  const video = '/Series/Season 1/第10集.mp4'
  await fs.mkdir(path.join(library, 'Series', 'Season 1'), { recursive: true })
  await fs.writeFile(path.join(library, video), 'video')
  process.env.ENV_FILE = path.join(temporary, 'missing.env')
  process.env.BANGUMI_LIBRARY = library
  delete process.env.MEDIA_LIBRARIES
  const { createApp } = await import('../src/app.ts')
  const originalXml = '<?xml version="1.0"?><i><d p="1.25,1,25,16777215">测试 &amp; 弹幕</d></i>'
  const secondXml = '<i><d p="0,5,24,255">顶部</d></i>'
  const downloads: string[] = []
  let online = true
  const app = await createApp({
    dbPath: ':memory:', dataDir, logger: false, authSecret: '',
    danmakuFetch: async (url) => {
      const playerId = new URL(url).searchParams.get('playerID') || ''
      downloads.push(playerId)
      return online ? new Response(playerId.startsWith('11-4107841-') ? originalXml : secondXml) : new Response('', { status: 503 })
    },
  })
  try {
    const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload })
    const media = (await post('/api/media', { title: '作品' })).json().item
    const folder = (await post('/api/local-media', { libraryId: 'bangumi', folderPath: 'Series', mediaId: media.id })).json().item
    const episode = (await post('/api/local-media-videos', {
      localMediaId: folder.id, mediaPath: 'Season 1/第10集.mp4', videoIndex: 10,
    })).json().item
    const videoInfo = (await app.inject(`/api/video?${new URLSearchParams({ library: 'bangumi', path: video })}`)).json()
    assert.equal(videoInfo.episodeId, episode.id)
    assert.equal(videoInfo.hasDanmaku, false)
    const series = (await app.inject('/api/library/series?library=bangumi&path=/Series')).json()
    assert.equal(series.videos[0].episodeId, episode.id)

    const route = `/api/episodes/${episode.id}/danmaku`
    const originalUrl = 'https://www.tucao.my/play/h4107841/'
    const added = await post(route, { sourceSite: 'tucao', originalUrl })
    assert.equal(added.statusCode, 201)
    const first = added.json().item
    assert.equal(first.downloadUrl, null)
    assert.equal(first.originalUrl, originalUrl)
    const second = await post(route, { originalUrl: 'https://www.tucao.my/index.php?m=mukio&c=index&a=init&playerID=11-4107913-1-9' })
    assert.equal(second.statusCode, 201)
    assert.equal((await post(route, { originalUrl: 'https://example.com/play/h4107841/' })).statusCode, 400)
    const associated = (await app.inject(`/api/video?${new URLSearchParams({ library: 'bangumi', path: video })}`)).json()
    assert.equal(associated.hasDanmaku, true)
    assert.deepEqual((await app.inject(`${route}/playback`)).json().items, [])
    assert.deepEqual(downloads, [])

    const synced = await app.inject({ method: 'POST', url: `${route}/sync` })
    assert.equal(synced.statusCode, 200)
    assert.deepEqual(downloads.sort(), ['11-4107841-1-9', '11-4107913-1-9'])
    assert.deepEqual(synced.json().sources.map((source: { status: string }) => source.status), ['updated', 'updated'])
    assert.deepEqual(synced.json().items, [
      { time: 0, text: '顶部', color: 255, mode: 5, size: 24 },
      { time: 1.25, text: '测试 & 弹幕', color: 16777215, mode: 1, size: 25 },
    ])

    const [saved] = (await app.inject(route)).json().items
    assert.ok(saved.updatedAt > 0)
    assert.equal(saved.type, 'xml')
    assert.equal(await fs.readFile(path.join(dataDir, 'danmaku', saved.downloadedPath), 'utf8'), originalXml)
    const raw = await app.inject(saved.downloadUrl)
    assert.match(raw.headers['content-disposition'] || '', /^attachment;/)
    assert.equal(raw.body, originalXml)

    online = false
    const cached = (await app.inject(`${route}/playback`)).json()
    assert.deepEqual(cached.items, synced.json().items)
    assert.ok(cached.sources.every((source: { status: string }) => source.status === 'cached'))
    assert.equal(downloads.length, 2)
    const offline = await app.inject({ method: 'POST', url: `${route}/sync` })
    assert.deepEqual(offline.json().items, synced.json().items)
    assert.equal(offline.json().sources[0].status, 'cached')
    assert.equal((await app.inject(route)).json().items[0].updatedAt, saved.updatedAt)
    assert.equal((await app.inject({ method: 'DELETE', url: `${route}/${saved.id}` })).statusCode, 200)
    assert.equal((await app.inject(saved.downloadUrl)).statusCode, 404)
    await assert.rejects(fs.access(path.join(dataDir, 'danmaku', saved.downloadedPath)), { code: 'ENOENT' })
    const [remaining] = (await app.inject(route)).json().items
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/local-media-videos/${episode.id}` })).statusCode, 200)
    assert.equal((await app.inject(route)).statusCode, 404)
    await assert.rejects(fs.access(path.join(dataDir, 'danmaku', remaining.downloadedPath)), { code: 'ENOENT' })
  } finally {
    await app.close()
    await fs.rm(temporary, { recursive: true, force: true })
  }
})
