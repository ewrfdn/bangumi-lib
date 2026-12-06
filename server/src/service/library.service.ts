import path from 'node:path'
import { config } from '../config.ts'
import { HttpError } from '../errors.ts'
import { directoryAvailable, listDirectory, naturalCompare } from '../model/media.model.ts'
import { capabilities } from './ffmpeg.service.ts'
import type { AniShareDatabase, DatabaseInfo } from '../model/database.ts'
import type { MediaEntry, ScanSeries } from '../model/media.model.ts'
import type { FfmpegCapabilities } from './ffmpeg.service.ts'
import type { AppConfig, Library, LocalMedia, LocalMediaVideo, Media, Model } from '../types.ts'

const STATUS_DIR_TIMEOUT_MS = 2_000

export interface LibraryAvailability extends Library {
  available: boolean
}

export interface LibraryEntry extends LibraryAvailability {
  seriesCount: number | null
  videoCount: number | null
  error?: string
}

export interface LibraryStatus extends FfmpegCapabilities {
  ok: boolean
  root: string
  rootExists: boolean
  defaultLibraryId: string
  libraries: LibraryAvailability[]
  database: DatabaseInfo
  authEnabled: boolean
  version: string
}

export interface LibraryCatalog {
  root: string
  libraryId: string
  libraryName: string
  available: boolean
  series: LibrarySeries[]
  error?: string
}

/** A database-backed series entry grouped by top-level folder, with its bound media metadata. */
export type LibrarySeries = ScanSeries & { media: Media | null; mediaCount: number; localCover: string | null }

export interface SeriesVideo {
  episodeId: number | null
  name: string
  path: string
  seasonPath: string
  seasonName: string
  mediaId: number | null
  coverPath: string | null
  videoType: 'main' | 'extra'
  videoIndex: number
  episodeParsed: boolean
  durationMs: number | null
  width: number | null
  height: number | null
  frameCount: number | null
  size: number
  mtime: number
}

export interface LibrarySeriesDetail {
  libraryId: string
  libraryName: string
  path: string
  name: string
  kind: 'dir' | 'video'
  count: number
  poster: string | null
  media: Media[]
  videos: SeriesVideo[]
}

export interface LibraryDirectory {
  path: string
  root: string
  libraryId: string
  libraryName: string
  items: MediaEntry[]
}

export interface LibraryService {
  status(): Promise<LibraryStatus>
  libraries(): Promise<{ defaultLibraryId: string; libraries: LibraryEntry[] }>
  catalog(libraryId?: string): Promise<LibraryCatalog>
  series(pathValue?: string, libraryId?: string): Promise<LibrarySeriesDetail>
  list(directory?: string, libraryId?: string): Promise<LibraryDirectory>
}

export interface LibraryServiceOptions {
  database: AniShareDatabase
  settings?: AppConfig
}

function listAll<T>(model: Model<T>, filters: Record<string, unknown>): T[] {
  const items: T[] = []
  let offset = 0
  while (true) {
    const page = model.list({ limit: 1000, offset, filters })
    items.push(...page.items)
    offset += page.items.length
    if (!page.items.length || offset >= page.total) return items
  }
}

const encodeVirtualPath = (relPath: string): string =>
  '/' + relPath.split('/').filter(Boolean).map(encodeURIComponent).join('/')

const fullRelativePath = (folderPath: string, mediaPath: string): string =>
  folderPath ? `${folderPath}/${mediaPath}` : mediaPath

const topSegmentOf = (folderPath: string): string => folderPath.split('/').filter(Boolean)[0] ?? ''

async function checkDirectoryAvailable(directory: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      directoryAvailable(directory),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), STATUS_DIR_TIMEOUT_MS) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Catalog and availability policy, independent of HTTP and response objects. */
export function createLibraryService({ database, settings = config }: LibraryServiceOptions): LibraryService {
  const resolveLibrary = (id?: string): Library => settings.getLibrary(id || settings.defaultLibraryId)

  const bindingsFor = (libraryId: string): LocalMedia[] =>
    listAll(database.catalog.localMedia, { libraryId })

  const mediaOf = (bindings: LocalMedia[]): Map<number, Media> => {
    const result = new Map<number, Media>()
    for (const binding of bindings) {
      if (result.has(binding.mediaId)) continue
      const media = database.catalog.media.find({ id: binding.mediaId })
      if (media) result.set(binding.mediaId, media)
    }
    return result
  }

  /**
   * 汇总一组绑定下的非缺失视频；如果存在嵌套绑定覆盖同一文件，以路径更深的绑定为准，
   * 避免同一视频在作品卡片计数或详情页里重复出现。
   */
  const collectUniqueVideos = (bindings: LocalMedia[]): Array<{ binding: LocalMedia; video: LocalMediaVideo; fullRel: string }> => {
    const byFullRel = new Map<string, { binding: LocalMedia; video: LocalMediaVideo; fullRel: string }>()
    const ordered = bindings
      .slice()
      .sort((a, b) => a.folderPath.length - b.folderPath.length || naturalCompare(a.folderPath, b.folderPath))
    for (const binding of ordered) {
      const rows = listAll(database.catalog.videos, { localMediaId: binding.id, missing: false })
      for (const video of rows) {
        const fullRel = fullRelativePath(binding.folderPath, video.mediaPath)
        byFullRel.set(fullRel, { binding, video, fullRel })
      }
    }
    return [...byFullRel.values()]
  }

  const buildCatalogEntries = (library: Library): LibrarySeries[] => {
    const bindings = bindingsFor(library.id)
    if (!bindings.length) return []
    const mediaById = mediaOf(bindings)
    const groups = new Map<string, LocalMedia[]>()
    for (const binding of bindings) {
      const key = topSegmentOf(binding.folderPath)
      if (!key) continue
      const list = groups.get(key)
      if (list) list.push(binding)
      else groups.set(key, [binding])
    }

    const entries: LibrarySeries[] = []
    for (const [relRoot, groupBindings] of groups) {
      const ordered = groupBindings.slice().sort((left, right) => {
        const leftSeason = mediaById.get(left.mediaId)?.season ?? 999
        const rightSeason = mediaById.get(right.mediaId)?.season ?? 999
        if (leftSeason !== rightSeason) return leftSeason - rightSeason
        return left.folderPath.length - right.folderPath.length || naturalCompare(left.folderPath, right.folderPath)
      })
      const primary = ordered[0]
      const media = primary ? mediaById.get(primary.mediaId) ?? null : null
      const uniqueVideos = collectUniqueVideos(ordered)
      const countByBinding = new Map<number, number>()
      for (const entry of uniqueVideos) {
        countByBinding.set(entry.binding.id, (countByBinding.get(entry.binding.id) ?? 0) + 1)
      }
      let localCover: string | null = null
      if (!media?.cover) {
        const mainCover = uniqueVideos.find(({ video }) => video.videoType !== 'extra' && video.coverPath)?.video.coverPath
        const anyCover = uniqueVideos.find(({ video }) => video.coverPath)?.video.coverPath
        localCover = mainCover ?? anyCover ?? null
      }
      const items = ordered.map((binding) => {
        const subPath = binding.folderPath === relRoot ? '' : binding.folderPath.slice(relRoot.length + 1)
        return {
          name: subPath || '全部剧集',
          path: encodeVirtualPath(binding.folderPath),
          libraryId: library.id,
          kind: 'dir' as const,
          count: countByBinding.get(binding.id) ?? 0,
        }
      })
      entries.push({
        name: relRoot,
        path: encodeVirtualPath(relRoot),
        libraryId: library.id,
        kind: 'dir',
        poster: null,
        count: uniqueVideos.length,
        items,
        media,
        mediaCount: new Set(ordered.map((binding) => binding.mediaId)).size,
        localCover,
      })
    }
    entries.sort((left, right) => naturalCompare(left.name, right.name))
    return entries
  }

  return {
    async status(): Promise<LibraryStatus> {
      const checks = await Promise.all(settings.libraries.map(async (library) => ({
        ...library,
        available: await checkDirectoryAvailable(library.root),
      })))
      const defaultEntry = checks.find((item) => item.id === settings.defaultLibraryId) ?? checks[0]
      return {
        ok: true,
        root: settings.mediaRoot,
        rootExists: defaultEntry ? defaultEntry.available : await checkDirectoryAvailable(settings.mediaRoot),
        defaultLibraryId: settings.defaultLibraryId,
        libraries: checks,
        ...await capabilities(),
        database: database.info(),
        authEnabled: Boolean(settings.authSecret),
        version: '0.1.0',
      }
    },
    async libraries(): Promise<{ defaultLibraryId: string; libraries: LibraryEntry[] }> {
      return {
        defaultLibraryId: settings.defaultLibraryId,
        libraries: settings.libraries.map((library): LibraryEntry => {
          const entries = buildCatalogEntries(library)
          return {
            ...library,
            available: true,
            seriesCount: entries.length,
            videoCount: entries.reduce((total, item) => total + item.count, 0),
          }
        }),
      }
    },
    async catalog(libraryId?: string): Promise<LibraryCatalog> {
      const library = resolveLibrary(libraryId)
      return {
        root: library.root,
        libraryId: library.id,
        libraryName: library.name,
        available: true,
        series: buildCatalogEntries(library),
      }
    },
    async series(pathValue?: string, libraryId?: string): Promise<LibrarySeriesDetail> {
      const library = resolveLibrary(libraryId)
      if (typeof pathValue !== 'string' || !pathValue.trim()) throw new HttpError(400, '缺少作品路径')
      const requested = '/' + pathValue.replace(/^\/+|\/+$/g, '')
      if (requested === '/') throw new HttpError(400, '作品路径不能是媒体库根目录')
      let decoded: string
      try { decoded = decodeURIComponent(requested) } catch { throw new HttpError(400, '非法路径编码') }
      if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes(':')) throw new HttpError(400, '非法路径')
      if (decoded.split('/').includes('..')) throw new HttpError(403, '禁止访问媒体库之外的文件')
      const relRoot = decoded.replace(/^\/+|\/+$/g, '')
      if (!relRoot) throw new HttpError(400, '作品路径不能是媒体库根目录')

      const bindings = bindingsFor(library.id)
        .filter((binding) => binding.folderPath === relRoot || binding.folderPath.startsWith(relRoot + '/'))
        .sort((a, b) => a.folderPath.length - b.folderPath.length || naturalCompare(a.folderPath, b.folderPath))
      if (!bindings.length) throw new HttpError(404, '作品不存在')

      const virtualPath = encodeVirtualPath(relRoot)
      const mediaById = mediaOf(bindings)
      const media = [...new Set(bindings.map((binding) => binding.mediaId))]
        .map((id) => mediaById.get(id))
        .filter((item): item is Media => Boolean(item))
        .sort((left, right) => (left.season ?? 999) - (right.season ?? 999) || left.id - right.id)

      const uniqueVideos = collectUniqueVideos(bindings)
      const videos: SeriesVideo[] = uniqueVideos.map(({ binding, video, fullRel }) => {
        const videoPath = encodeVirtualPath(fullRel)
        const directoryRel = fullRel.split('/').slice(0, -1).join('/')
        const subPath = directoryRel === relRoot
          ? ''
          : directoryRel.startsWith(relRoot + '/') ? directoryRel.slice(relRoot.length + 1) : directoryRel
        return {
          episodeId: video.id,
          name: path.posix.basename(video.mediaPath) || video.title,
          path: videoPath,
          seasonPath: subPath ? encodeVirtualPath(subPath) : virtualPath,
          seasonName: subPath || '全部剧集',
          mediaId: binding.mediaId,
          coverPath: video.coverPath ?? null,
          videoType: video.videoType === 'extra' ? 'extra' : 'main',
          videoIndex: video.videoIndex,
          episodeParsed: Boolean(video.episodeParsed),
          durationMs: video.durationMs ?? null,
          width: video.width ?? null,
          height: video.height ?? null,
          frameCount: video.frameCount ?? null,
          size: video.sizeBytes ?? 0,
          mtime: video.mtimeMs ?? 0,
        }
      })
      videos.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }))

      return {
        libraryId: library.id,
        libraryName: library.name,
        path: virtualPath,
        name: path.posix.basename(relRoot),
        kind: 'dir',
        count: videos.length,
        poster: null,
        media,
        videos,
      }
    },
    async list(directory?: string, libraryId?: string): Promise<LibraryDirectory> {
      const library = resolveLibrary(libraryId)
      const virtualPath = directory ? (directory.startsWith('/') ? directory : '/' + directory) : '/'
      return {
        path: virtualPath, root: library.root, libraryId: library.id, libraryName: library.name,
        items: await listDirectory(virtualPath, library.id),
      }
    },
  }
}
