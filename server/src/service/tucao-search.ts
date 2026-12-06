import type { CrawlerHttpClient } from '../crawler/http-client.ts'

const SEARCH_ORIGIN = 'https://www.tucao.my'
const MAX_CANDIDATES = 6
const MAX_PARTS = 1_500
const SEARCH_HEADERS = { accept: 'text/html,application/xhtml+xml', referer: `${SEARCH_ORIGIN}/`, 'cache-control': 'no-cache' }
const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export interface DanmakuSearchEpisode {
  number: number
  part: number
  numberFrom: 'label' | 'file' | 'part'
  url: string
}

export interface DanmakuSearchCandidate {
  title: string
  pageUrl: string
  episodes: DanmakuSearchEpisode[]
}

function attribute(attrs: string, name: string): string {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
  return match?.[1] ?? match?.[2] ?? ''
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, code: string) => {
    const name = code.toLowerCase()
    if (!name.startsWith('#')) return Object.hasOwn(HTML_ENTITIES, name) ? HTML_ENTITIES[name] : entity
    const value = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1))
    return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : entity
  }).trim()
}

function candidates(html: string): Array<Omit<DanmakuSearchCandidate, 'episodes'>> {
  const result = new Map<string, string>()
  for (const anchor of html.matchAll(/<a\b([^>]{0,1024})>/gi)) {
    if (!attribute(anchor[1], 'class').split(/\s+/).includes('t')) continue
    const href = attribute(anchor[1], 'href')
    const id = /^(?:https:\/\/www\.tucao\.my)?\/play\/h([1-9]\d{0,14})\/?$/.exec(href)?.[1]
    if (!id) continue
    const start = anchor.index + anchor[0].length
    const end = html.indexOf('</a>', start)
    if (end < start || end - start > 512) continue
    const title = text(html.slice(start, end))
    if (title) result.set(id, title)
    if (result.size >= MAX_CANDIDATES) break
  }
  return [...result].map(([id, title]) => ({ title, pageUrl: `${SEARCH_ORIGIN}/play/h${id}/` }))
}

function filenameNumber(entry: string): number | undefined {
  const filename = entry.slice(entry.lastIndexOf('/') + 1).split(/[?#]/, 1)[0]
  let decoded: string
  try { decoded = decodeURIComponent(filename) } catch { decoded = filename }
  const match = /第\s*(\d{1,4})\s*[集话話回]/.exec(decoded) ?? /\bS\d{1,3}\s*E(\d{1,4})\b/i.exec(decoded) ??
    /\[(\d{1,4})\]|\s-\s*(\d{1,4})(?=\s|\[|\.)/.exec(decoded)
  if (!match) return undefined
  return Number(match[1] ?? match[2]) || undefined
}

function episodes(html: string, pageUrl: string): DanmakuSearchEpisode[] {
  const playlist = /<ul\b[^>]*\sid\s*=\s*["']player_code["'][^>]*>\s*<li\b[^>]*>([^<]*)<\/li>/i.exec(html)?.[1]
  if (!playlist) return []

  // The site's #N selector counts parts from one, including uploads with absolute filenames.
  const entries: DanmakuSearchEpisode[] = []
  for (const [index, entry] of playlist.split('**', MAX_PARTS).entries()) {
    const [location, rawLabel = ''] = entry.split('|', 2)
    if (!/^type=[^&\s]+/.test(location.trim())) continue
    const label = text(rawLabel)
    if (/^(?:备用|备份|预告|番外|特典|(?:PV|SP|OVA|OAD)\d*\b)/i.test(label)) continue
    const labelMatch = /^(?:第\s*)?(\d{1,4})(?:\s*[集话話回])?$/.exec(label)
    const labelNo = Number(labelMatch?.[1]) || undefined
    const fileNo = filenameNumber(location)
    const part = index + 1
    entries.push({ number: labelNo ?? fileNo ?? part, part, numberFrom: labelNo ? 'label' : fileNo ? 'file' : 'part', url: `${pageUrl}#${part}` })
  }
  return entries
}

export async function searchTucao(client: Pick<CrawlerHttpClient, 'requestText'>, keyword: string, signal: AbortSignal): Promise<DanmakuSearchCandidate[]> {
  const search = new URL('/index.php', SEARCH_ORIGIN)
  search.search = new URLSearchParams({ m: 'content', c: 'search', a: 'init', catid: '24', dosubmit: '1',
    orderby: 'a.id DESC', 'info[title]': keyword }).toString()
  const matches = candidates(await client.requestText(search, { signal, headers: SEARCH_HEADERS }))
  return Promise.all(matches.map(async match => {
    // One unavailable play page must not discard other matching results.
    const html = await client.requestText(match.pageUrl, { signal, headers: SEARCH_HEADERS }).catch(() => '')
    return { ...match, episodes: episodes(html, match.pageUrl) }
  }))
}
