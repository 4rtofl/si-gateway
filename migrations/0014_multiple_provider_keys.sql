-- 1つの sigw キーに、同じプロバイダの API キーを何本でも登録できるようにする。docs/design.md「3.2 sigw キーの設定」
-- 主キーを (sigw_key_id, provider) から (sigw_key_id, provider_key_id) に変える。SQLite は主キーを変えられないので、表を作り直す。
-- この表を参照する外部キーはない
CREATE TABLE sigw_key_providers_new (
	sigw_key_id TEXT NOT NULL REFERENCES sigw_keys (id),
	provider TEXT NOT NULL,
	provider_key_id TEXT NOT NULL REFERENCES provider_keys (id),
	-- 結び付けた時刻。同じプロバイダの中では、いちばん古いものが「先頭のキー」になる(4.7)。差し替えても変えない
	created_at INTEGER NOT NULL,
	PRIMARY KEY (sigw_key_id, provider_key_id)
);
INSERT INTO sigw_key_providers_new (sigw_key_id, provider, provider_key_id, created_at)
SELECT sigw_key_id, provider, provider_key_id, created_at FROM sigw_key_providers ORDER BY rowid;
DROP TABLE sigw_key_providers;
ALTER TABLE sigw_key_providers_new RENAME TO sigw_key_providers;

CREATE INDEX sigw_key_providers_provider_key ON sigw_key_providers (provider_key_id);

-- 応答の続きの手がかり(応答の ID、出力の項目の ID、暗号化した推論のハッシュ)と、応答を作った API キー。
-- 続きの呼び出しを、同じキーに送るために使う(4.7)。30日で消す
CREATE TABLE provider_key_refs (
	provider TEXT NOT NULL,
	ref TEXT NOT NULL,
	provider_key_id TEXT NOT NULL REFERENCES provider_keys (id),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (provider, ref)
) WITHOUT ROWID;
CREATE INDEX provider_key_refs_created ON provider_key_refs (created_at);
