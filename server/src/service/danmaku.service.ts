import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseXml, XmlDocumentType, XmlElement } from '@rgrove/parse-xml'
import { createHttpClient } from '../crawler/http-client.ts'
import type { CrawlerHttpClient, FetchLike } from '../crawler/http-client.ts'
import { HttpError } from '../errors.ts'
import type { DanmakuModel, DanmakuSource, DanmakuSourceInput } from '../model/danmaku.model.ts'
import type { Logger } from '../types.ts'
import { searchTucao } from './tucao-search.ts'
import type { DanmakuSearchCandidate } from './tucao-search.ts'

const MAX_RAW_BYTES = 4 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 7_000
const SEARCH_TIMEOUT_MS = 10_000
const TUCAO_HOSTS = [
  'tucao.my', 'www.tucao.my', 'tucao7.com', 'www.tucao7.com', 'tucaoav.cc', 'www.tucaoav.cc', 'api.tucao.moe',
] as const
const TUCAO_ORIGINS = TUCAO_HOSTS.map(host => `https://${host}`)
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'

export interface DanmakuItem {
  time: number
  text: string
  color: number
  mode: number
  size: number
}

type EpisodeNumber = string | number | null | undefined
type SyncStatus = 'updated' | 'cached' | 'unavailable'

interface ResolvedDownload {
  url: URL
  referer: string
}

interface DanmakuProvider {
  type: string
  origins: readonly string[]
  resolve(originalUrl: string, episodeNumber: EpisodeNumber): ResolvedDownload
  parse(raw: Buffer): DanmakuItem[]
  search?(client: CrawlerHttpClient, keyword: string, signal: AbortSignal): Promise<DanmakuSearchCandidate[]>
}

interface SyncedSource {
  id: number
  status: SyncStatus
  items: DanmakuItem[]
}

export interface DanmakuSyncResult {
  items: DanmakuItem[]
  sources: Array<{ id: number; status: SyncStatus }>
}

export interface DanmakuSearchResult extends DanmakuSearchCandidate {
  sourceSite: string
}

export interface DanmakuServiceOptions {
  getEpisodeNumber?: (episodeId: number) => EpisodeNumber
  fetchImpl?: FetchLike
  logger?: Logger
}

function invalidUrl(message = '请输入有效的 C 站剧集链接或 XML 弹幕链接'): HttpError {
  return new HttpError(400, message, 'INVALID_DANMAKU_URL')
}

function resolveTucao(originalUrl: string, episodeNumber: EpisodeNumber): ResolvedDownload {
  let input: URL
  try { input = new URL(originalUrl) } catch { throw invalidUrl() }
  if (!['http:', 'https:'].includes(input.protocol) || input.username || input.password || input.port ||
      !TUCAO_ORIGINS.includes(`https://${input.hostname}`)) throw invalidUrl()

  // The published backup uses the bare host. Always fetch over HTTPS.
  const host = input.hostname === 'www.tucao7.com' ? 'tucao7.com' : input.hostname
  const origin = `https://${host}`
  const page = /^\/play\/h([1-9]\d{0,14})\/?$/.exec(input.pathname)
  let seriesId: string
  let index: string
  if (page) {
    const selection = input.hash ? input.hash.slice(1) : String(episodeNumber ?? '')
    if (!/^\d{1,8}$/.test(selection) || Number(selection) < 1) {
      throw invalidUrl('C 站播放页需要用 #1、#2 等指定分集，或关联到有明确集数的正片')
    }
    seriesId = page[1]
    index = String(Number(selection) - 1)
  } else {
    const params = input.searchParams
    const player = /^11-([1-9]\d{0,14})-1-(\d{1,8})$/.exec(params.get('playerID') ?? '')
    const keys = [...params.keys()]
    if (input.pathname !== '/index.php' || input.hash || !player || params.get('m') !== 'mukio' ||
        params.get('a') !== 'init' || params.get('c') !== 'index' || new Set(keys).size !== keys.length ||
        keys.some(key => !['playerID', 'm', 'a', 'c', 'r'].includes(key))) throw invalidUrl()
    seriesId = player[1]
    index = String(Number(player[2]))
  }

  const url = new URL('/index.php', origin)
  url.search = new URLSearchParams({ m: 'mukio', c: 'index', a: 'init', playerID: `11-${seriesId}-1-${index}` }).toString()
  return { url, referer: `${origin}/play/h${seriesId}/` }
}

function parseTucao(raw: Buffer): DanmakuItem[] {
  const document = parseXml(new TextDecoder('utf-8', { fatal: true }).decode(raw), {
    maxElementDepth: 8, preserveDocumentType: true,
  })
  if (document.root?.name !== 'i' || document.children.some(node => node instanceof XmlDocumentType)) {
    throw new Error('弹幕 XML 文档无效')
  }

  const items: DanmakuItem[] = []
  for (const node of document.root.children) {
    if (!(node instanceof XmlElement) || node.name !== 'd') continue
    const fields = node.attributes.p?.split(',')
    if (!fields || fields.length < 4 || fields.slice(0, 4).some(field => !field.trim())) continue
    const [time, mode, size, color] = fields.map(Number)
    const text = node.text.trim()
    if (!text || !Number.isFinite(time) || time < 0 || ![1, 2, 3, 4, 5].includes(mode) ||
        !Number.isFinite(size) || size < 1 || !Number.isInteger(color) || color < 0 || color > 0xffffff) continue
    items.push({ time, text, color, mode: mode < 4 ? 1 : mode, size })
  }
  return items
}

const providers = new Map<string, DanmakuProvider>([
  ['tucao', { type: 'xml', origins: TUCAO_ORIGINS, resolve: resolveTucao, parse: parseTucao, search: searchTucao }],
])

function requireProvider(sourceSite: string): DanmakuProvider {
  const provider = providers.get(sourceSite)
  if (!provider) throw new HttpError(400, '不支持该弹幕来源站', 'INVALID_DANMAKU_SOURCE')
  return provider
}

export function resolveDanmakuSource(sourceSite: unknown, originalUrl: unknown,
  episodeNumber?: EpisodeNumber): Omit<DanmakuSourceInput, 'episodeId'> {
  const site = sourceSite === undefined ? 'tucao' : typeof sourceSite === 'string' ? sourceSite.trim().toLowerCase() : ''
  const provider = requireProvider(site)
  if (typeof originalUrl !== 'string' || originalUrl.length > 2048) throw invalidUrl()
  const url = originalUrl.trim()
  provider.resolve(url, episodeNumber)
  return { sourceSite: site, originalUrl: url, type: provider.type }
}

/** Downloads versioned raw files and publishes them by updating the catalog pointer. */
export class DanmakuService {
  private readonly root: string
  private readonly model: DanmakuModel
  private readonly options: DanmakuServiceOptions
  private readonly clients = new Map<string, CrawlerHttpClient>()
  private readonly inFlight = new Map<number, Promise<SyncedSource>>()

  constructor(model: DanmakuModel, storageDir: string, options: DanmakuServiceOptions = {}) {
    this.model = model
    this.options = options
    this.root = path.resolve(storageDir)
  }

  listSources(episodeId: number): DanmakuSource[] {
    return this.model.listByEpisode(episodeId)
  }

  async searchSources(keyword: string, { sourceSite = 'tucao', signal }: { sourceSite?: string; signal?: AbortSignal } = {}): Promise<DanmakuSearchResult[]> {
    const query = keyword.trim()
    if (!query || query.length > 128) throw new HttpError(400, '弹幕搜索关键词应为 1 到 128 个字符', 'INVALID_DANMAKU_SEARCH')
    const provider = requireProvider(sourceSite)
    if (!provider.search) throw new HttpError(400, '该弹幕来源站不支持搜索', 'INVALID_DANMAKU_SEARCH')
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
    const results = await provider.search(this.client(sourceSite, provider), query, signal ? AbortSignal.any([signal, timeout]) : timeout)
    signal?.throwIfAborted()
    return results.map(result => ({ ...result, sourceSite }))
  }

  addSource(episodeId: number, sourceSite: unknown, originalUrl: unknown): DanmakuSource {
    return this.model.add({ episodeId, ...resolveDanmakuSource(sourceSite, originalUrl, this.options.getEpisodeNumber?.(episodeId)) })
  }

  async removeSource(episodeId: number, sourceId: number): Promise<DanmakuSource | null> {
    const removed = this.model.remove(episodeId, sourceId)
    if (!removed) return null
    await this.removeEpisodeFiles([removed])
    return removed
  }

  /** Removes cached originals after their rows have been deleted, including by catalog cascade. */
  async removeEpisodeFiles(sources: readonly DanmakuSource[]): Promise<void> {
    await Promise.all(sources.map(async source => {
      await this.inFlight.get(source.id)
      await this.discard(this.storedFile(source), source.id)
    }))
  }

  async getRawFile(episodeId: number, sourceId: number): Promise<{ path: string; type: string } | null> {
    const source = this.model.find(episodeId, sourceId)
    if (!source) return null
    const file = this.storedFile(source)
    if (!file) return null
    const stat = await fs.stat(file).catch(() => null)
    return stat?.isFile() ? { path: file, type: source.type } : null
  }

  async syncEpisode(episodeId: number): Promise<DanmakuSyncResult> {
    const episodeNumber = this.options.getEpisodeNumber?.(episodeId)
    const results = await Promise.all(this.listSources(episodeId).map(source => this.syncSource(source, episodeNumber)))
    return this.merge(results)
  }

  async loadCachedEpisode(episodeId: number): Promise<DanmakuSyncResult> {
    const results = await Promise.all(this.listSources(episodeId).map(source => this.cached(source)))
    return this.merge(results)
  }

  private merge(results: SyncedSource[]): DanmakuSyncResult {
    const items: DanmakuItem[] = []
    const firstSource = new Map<string, number>()
    for (const result of results) {
      for (const item of result.items) {
        // Keep repeated comments from a single pool and ignore copies from other sources.
        const key = JSON.stringify([item.time, item.text, item.mode, item.color])
        const previous = firstSource.get(key)
        if (previous === undefined) firstSource.set(key, result.id)
        if (previous === undefined || previous === result.id) items.push(item)
      }
    }
    return {
      items: items.sort((left, right) => left.time - right.time),
      sources: results.map(({ id, status }) => ({ id, status })),
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map(client => client.close()))
    await Promise.allSettled(this.inFlight.values())
  }

  private syncSource(source: DanmakuSource, episodeNumber: EpisodeNumber): Promise<SyncedSource> {
    const running = this.inFlight.get(source.id)
    if (running) return running
    const syncing = this.refresh(source, episodeNumber).finally(() => this.inFlight.delete(source.id))
    this.inFlight.set(source.id, syncing)
    return syncing
  }

  private async refresh(source: DanmakuSource, episodeNumber: EpisodeNumber): Promise<SyncedSource> {
    const id = source.id
    const provider = providers.get(source.sourceSite)
    if (!provider || provider.type !== source.type) return { id, status: 'unavailable', items: [] }
    let candidate: string | undefined
    try {
      const { url, referer } = provider.resolve(source.originalUrl, episodeNumber)
      const raw = await this.client(source.sourceSite, provider).requestBuffer(url, {
        headers: { accept: 'application/xml,text/xml,*/*;q=0.1', referer, 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      const items = provider.parse(raw)
      const current = this.model.find(source.episodeId, id)
      if (!current) return { id, status: 'unavailable', items: [] }
      const relative = `${source.episodeId}/${id}-${randomUUID()}.${provider.type}`
      candidate = path.join(this.root, relative)
      await fs.mkdir(path.dirname(candidate), { recursive: true })
      await fs.writeFile(candidate, raw, { flag: 'wx' })
      const saved = this.model.updateDownload(source.episodeId, id, relative, Math.max(Date.now(), current.updatedAt ?? 0))
      if (!saved) {
        await this.discard(candidate, id)
        return this.cached(source)
      }
      candidate = undefined
      await this.discard(this.storedFile(current), id)
      return { id, status: 'updated', items }
    } catch {
      await this.discard(candidate, id)
      this.options.logger?.warn({ sourceId: id, sourceSite: source.sourceSite }, '弹幕来源同步失败')
      return this.cached(source)
    }
  }

  private client(site: string, provider: DanmakuProvider): CrawlerHttpClient {
    const existing = this.clients.get(site)
    if (existing) return existing
    const client = createHttpClient({
      maxRedirects: 0, maxRetries: 0, timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBodyBytes: MAX_RAW_BYTES,
      concurrency: 4, minIntervalMs: 0, userAgent: USER_AGENT,
    }, { source: site, allowedOrigins: provider.origins, fetchImpl: this.options.fetchImpl })
    this.clients.set(site, client)
    return client
  }

  private async cached(source: DanmakuSource): Promise<SyncedSource> {
    const provider = providers.get(source.sourceSite)
    if (provider?.type === source.type) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const current = this.model.find(source.episodeId, source.id)
        const file = current && this.storedFile(current)
        if (!file) break
        try { return { id: source.id, status: 'cached', items: provider.parse(await fs.readFile(file)) } }
        catch (error) {
          // A concurrent refresh may have published a replacement file.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break
        }
      }
    }
    return { id: source.id, status: 'unavailable', items: [] }
  }

  private storedFile(source: DanmakuSource): string | null {
    const stored = /^(\d+)\/(\d+)-[a-f0-9-]{36}\.([a-z][a-z0-9]*)$/.exec(source.downloadedPath ?? '')
    if (!stored || Number(stored[1]) !== source.episodeId || Number(stored[2]) !== source.id || stored[3] !== source.type) return null
    return path.join(this.root, stored[0])
  }

  private async discard(file: string | null | undefined, sourceId: number): Promise<void> {
    if (!file) return
    try { await fs.rm(file, { force: true }) }
    catch { this.options.logger?.warn({ sourceId }, '清理弹幕原文件失败') }
  }
}
