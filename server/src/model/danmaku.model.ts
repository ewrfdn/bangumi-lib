import type { Database as DatabaseHandle } from 'better-sqlite3'

export interface DanmakuSourceInput {
  episodeId: number
  sourceSite: string
  originalUrl: string
  type: string
}

export interface DanmakuSource extends DanmakuSourceInput {
  id: number
  downloadedPath: string | null
  updatedAt: number | null
}

export interface DanmakuModel {
  listByEpisode(episodeId: number): DanmakuSource[]
  find(episodeId: number, id: number): DanmakuSource | null
  add(input: DanmakuSourceInput): DanmakuSource
  remove(episodeId: number, id: number): DanmakuSource | null
  updateDownload(episodeId: number, id: number, downloadedPath: string, updatedAt: number): DanmakuSource | null
}

const COLUMNS = `id, episode_id AS episodeId, source_site AS sourceSite, original_url AS originalUrl,
  type, downloaded_path AS downloadedPath, updated_at AS updatedAt`

export function createDanmakuModel(db: DatabaseHandle): DanmakuModel {
  const list = db.prepare<[number], DanmakuSource>(
    `SELECT ${COLUMNS} FROM episode_danmaku WHERE episode_id = ? ORDER BY id`)
  const find = db.prepare<[number, number], DanmakuSource>(
    `SELECT ${COLUMNS} FROM episode_danmaku WHERE episode_id = ? AND id = ?`)
  const insert = db.prepare<DanmakuSourceInput>(`
    INSERT INTO episode_danmaku (episode_id, source_site, original_url, type)
    VALUES (@episodeId, @sourceSite, @originalUrl, @type)
    ON CONFLICT(episode_id, source_site, original_url) DO NOTHING
  `)
  const findByLink = db.prepare<DanmakuSourceInput, DanmakuSource>(`
    SELECT ${COLUMNS} FROM episode_danmaku
    WHERE episode_id = @episodeId AND source_site = @sourceSite AND original_url = @originalUrl
  `)
  const remove = db.prepare<[number, number], DanmakuSource>(`
    DELETE FROM episode_danmaku WHERE episode_id = ? AND id = ? RETURNING ${COLUMNS}
  `)
  const updateDownload = db.prepare<[string, number, number, number, number], DanmakuSource>(`
    UPDATE episode_danmaku SET downloaded_path = ?, updated_at = ?
    WHERE episode_id = ? AND id = ? AND (updated_at IS NULL OR updated_at <= ?)
    RETURNING ${COLUMNS}
  `)
  const add = db.transaction((input: DanmakuSourceInput) => {
    insert.run(input)
    const source = findByLink.get(input)
    if (!source) throw new Error('弹幕来源保存失败')
    return source
  })

  return {
    listByEpisode: (episodeId) => list.all(episodeId),
    find: (episodeId, id) => find.get(episodeId, id) ?? null,
    add: (input) => add.immediate(input),
    remove: (episodeId, id) => remove.get(episodeId, id) ?? null,
    updateDownload: (episodeId, id, downloadedPath, updatedAt) =>
      updateDownload.get(downloadedPath, updatedAt, episodeId, id, updatedAt) ?? null,
  }
}
