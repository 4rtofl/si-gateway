-- 個人トークンを、1人がいくつでも、名前を付けて発行できるようにする。docs/design.md「3. キーの種類」「3.4 個人トークン」
-- これまでの users.personal_token_hash と personal_token_hint を、新しい表に移す。
-- 移したトークンは、そのまま使える(名前は「個人トークン」にする)。
-- users の2つの列は、UNIQUE の列で消せない(SQLite の ALTER TABLE DROP COLUMN は UNIQUE の列を消せない)ので、空にして残す
CREATE TABLE personal_tokens (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id),
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	token_hint TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX personal_tokens_user ON personal_tokens (user_id, created_at);

INSERT INTO personal_tokens (id, user_id, name, token_hash, token_hint, created_at, updated_at)
SELECT lower(hex(randomblob(8))), id, '個人トークン', personal_token_hash, COALESCE(personal_token_hint, ''), updated_at, updated_at
FROM users
WHERE personal_token_hash IS NOT NULL;

UPDATE users SET personal_token_hash = NULL, personal_token_hint = NULL;
