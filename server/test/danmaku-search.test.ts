import test from 'node:test'
import assert from 'node:assert/strict'
import type { CrawlerHttpClient } from '../src/crawler/http-client.ts'
import { searchTucao } from '../src/service/tucao-search.ts'

test('C-site search keeps absolute episode labels separate from playback part numbers', async () => {
  const requested: string[] = []
  const client: Pick<CrawlerHttpClient, 'requestText'> = {
    async requestText(url, options) {
      const request = new URL(url)
      requested.push(request.href)
      assert.equal(request.origin, 'https://www.tucao.my')
      assert.ok(options?.signal)
      if (request.pathname === '/index.php') {
        assert.equal(request.searchParams.get('info[title]'), '动画 & 标题')
        return `<a class="t" href="https://elsewhere.test/play/h123/">站外条目</a>
          <a href="/play/h123/" class="p vp"><img></a>
          <a class="t" href="/play/h123/">动画 &amp; 标题 <strong>第二季</strong></a>
          <a href='/play/h456/' class='t'>无法读取的结果</a>`
      }
      if (request.pathname === '/play/h456/') throw new Error('Network error')
      return `<ul class='hidden' id='player_code' mid='123_'>
        <li>type=video&amp;file=https://example.test/title%20%5B25%5D.mp4|**type=video&amp;file=external|第 26 集**type=video&amp;file=external|备份**type=video&amp;file=unknown|</li><li>11-123-1</li></ul>`
    },
  }
  const rows = await searchTucao(client, '动画 & 标题', new AbortController().signal)
  assert.equal(requested.length, 3)
  assert.deepEqual(rows, [
    {
      title: '动画 & 标题 第二季', pageUrl: 'https://www.tucao.my/play/h123/',
      episodes: [
        { number: 25, part: 1, numberFrom: 'file', url: 'https://www.tucao.my/play/h123/#1' },
        { number: 26, part: 2, numberFrom: 'label', url: 'https://www.tucao.my/play/h123/#2' },
        { number: 4, part: 4, numberFrom: 'part', url: 'https://www.tucao.my/play/h123/#4' },
      ],
    },
    { title: '无法读取的结果', pageUrl: 'https://www.tucao.my/play/h456/', episodes: [] },
  ])
})
