-- v8: multiple remote danmaku sources per episode, with their latest raw files.
CREATE TABLE episode_danmaku (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL REFERENCES local_media_video(id) ON DELETE CASCADE,
  source_site TEXT NOT NULL CHECK (length(trim(source_site)) > 0),
  original_url TEXT NOT NULL CHECK (length(trim(original_url)) > 0),
  type TEXT NOT NULL CHECK (length(trim(type)) > 0),
  downloaded_path TEXT CHECK (downloaded_path IS NULL OR length(trim(downloaded_path)) > 0),
  updated_at INTEGER CHECK (updated_at IS NULL OR (typeof(updated_at) = 'integer' AND updated_at >= 0)),
  UNIQUE (episode_id, source_site, original_url),
  CHECK ((downloaded_path IS NULL) = (updated_at IS NULL))
);
CREATE INDEX episode_danmaku_order ON episode_danmaku(episode_id, id);
