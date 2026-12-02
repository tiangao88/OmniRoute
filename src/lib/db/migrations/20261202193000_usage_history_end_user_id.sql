-- Established only by a locally verified application assertion and admitted key.
-- Existing usage keeps NULL; no historical identities are guessed.
ALTER TABLE usage_history ADD COLUMN end_user_id TEXT;
