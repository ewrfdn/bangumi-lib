-- v9: track whether each video's episode number and type have been parsed by the agent or edited manually.
ALTER TABLE local_media_video ADD COLUMN episode_parsed INTEGER NOT NULL DEFAULT 0 CHECK (episode_parsed IN (0, 1));
