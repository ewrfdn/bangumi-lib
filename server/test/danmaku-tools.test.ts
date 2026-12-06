import assert from 'node:assert/strict'
import test from 'node:test'
import { createDanmakuTools } from '../src/agent/tools/danmaku.tools.ts'

const pageUrl = 'https://www.tucao.my/play/h4107841/'
const sourceSite = 'tucao'
const existingUrl = 'https://www.tucao.my/play/h123/#1'
const candidate = {
  title: 'FX战士久留美', sourceSite, pageUrl,
  episodes: [
    { number: 1, part: 1, numberFrom: 'label', url: `${pageUrl}#1` },
    { number: 2, part: 2, numberFrom: 'file', url: `${pageUrl}#2` },
    { number: 3, part: 3, numberFrom: 'part', url: `${pageUrl}#3` },
  ],
}

test('scan associates only a searched candidate to scoped episodes and preserves existing sources', async () => {
  const sources = new Map([[11, [{ id: 101, originalUrl: existingUrl }]]])
  let inTransaction = false
  const tools = createDanmakuTools({
    danmaku: {
      searchSources: async query => {
        assert.equal(query, candidate.title)
        return [candidate]
      },
      listSources: episodeId => sources.get(episodeId) ?? [],
      addSource: (episodeId, site, originalUrl) => {
        assert.equal(inTransaction, true)
        assert.equal(site, sourceSite)
        const source = { id: 102, originalUrl }
        sources.set(episodeId, [source])
        return source
      },
    },
    requireEpisode(episodeId) {
      assert.ok([11, 12, 13].includes(episodeId))
    },
    scan: {
      episodes: () => [{ id: 11, number: 1 }, { id: 12, number: 2 }, { id: 13, number: 3 }],
      transaction(operation) {
        inTransaction = true
        try { return operation() } finally { inTransaction = false }
      },
    },
  })
  assert.deepEqual(tools.map(tool => tool.name), ['search_danmaku', 'list_danmaku_sources', 'associate_danmaku_episodes'])
  const [search, , associate] = tools
  await assert.rejects(associate.execute('call', { pageUrl }), /本轮搜索/)
  await search.execute('call', { query: candidate.title, episodeNumber: 1 })
  await assert.rejects(associate.execute('call', { pageUrl: `${pageUrl}#1` }), /本轮搜索/)
  assert.deepEqual((await associate.execute('call', { pageUrl })).details, {
    title: candidate.title, pageUrl, added: 1, skippedExisting: 1, unmatched: 1,
  })
  assert.equal(sources.get(11)[0].originalUrl, existingUrl)
  assert.equal(sources.get(12)[0].originalUrl, `${pageUrl}#2`)
  assert.equal(sources.has(13), false)
  assert.equal((await associate.execute('call', { pageUrl })).details.added, 0)
})

test('chat exposes scoped list and direct source changes', async () => {
  const source = { id: 31, episodeId: 1, sourceSite, originalUrl: `${pageUrl}#1` }
  const tools = createDanmakuTools({
    danmaku: {
      searchSources: async () => [candidate],
      listSources: () => [source],
      addSource: (episodeId, site, url) => {
        assert.deepEqual([episodeId, site, url], [1, sourceSite, source.originalUrl])
        return source
      },
      removeSource: async (episodeId, sourceId) => episodeId === 1 && sourceId === 31 ? source : null,
    },
    requireEpisode(episodeId) { assert.equal(episodeId, 1) },
  })
  assert.deepEqual(tools.map(tool => tool.name), ['search_danmaku', 'list_danmaku_sources', 'add_danmaku_source', 'remove_danmaku_source'])
  const [, list, add, remove] = tools
  assert.deepEqual((await list.execute('call', { episodeId: 1 })).details, { items: [source] })
  const { episodeId, originalUrl } = source
  assert.deepEqual((await add.execute('call', { episodeId, sourceSite, originalUrl })).details, { item: source })
  await assert.rejects(remove.execute('call', { episodeId: 1, sourceId: 32 }), /弹幕来源不存在/)
  assert.deepEqual((await remove.execute('call', { episodeId: 1, sourceId: 31 })).details, { ok: true, item: source })
})
