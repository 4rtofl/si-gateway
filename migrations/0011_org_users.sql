-- 「Org ユーザーを識別する」を sigw キーの設定にし、GitHub Actions からの呼び出しを受け付ける。
-- docs/design.md「3.2 sigw キーの設定」「4.5 Bobert からの代理の呼び出し」「4.6 GitHub Actions からの呼び出し」

-- Org ユーザーを識別する(代理専用)。1 なら、この sigw キーは個人トークン(sgk_….sgu_…)では呼べず、
-- Bobert(BobertGateway)と GitHub Actions(github_tokens)からだけ呼べる。一度入れたら外せない
ALTER TABLE sigw_keys ADD COLUMN delegated_only INTEGER NOT NULL DEFAULT 0;

-- これまでの、プロバイダキーごとの代理専用(0003)を、sigw キーに移す。
-- 代理専用の API キーを1つでも登録した sigw キーは、sigw キーごと代理専用にする。
-- provider_keys.delegated_only は、0011 からは使わない(残しておく)
UPDATE sigw_keys SET delegated_only = 1
WHERE id IN (
	SELECT l.sigw_key_id FROM sigw_key_providers l
	JOIN provider_keys p ON p.id = l.provider_key_id
	WHERE p.delegated_only = 1 AND p.deleted_at IS NULL
);

-- GitHub Actions の OIDC トークンと取り替えた、短い期限の sigw のトークン(sgg_…)。
-- sigw キーと一緒に(sgk_….sgg_…)使う。利用者は、OIDC トークンの actor_id から決めた Discord ID
CREATE TABLE github_tokens (
	id TEXT PRIMARY KEY,
	token_hash TEXT NOT NULL UNIQUE,
	sigw_key_id TEXT NOT NULL REFERENCES sigw_keys (id),
	user_id TEXT NOT NULL REFERENCES users (id),
	github_actor TEXT NOT NULL,
	github_actor_id TEXT NOT NULL,
	repository TEXT NOT NULL,
	run_id TEXT,
	workflow_ref TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX github_tokens_expires ON github_tokens (expires_at);
