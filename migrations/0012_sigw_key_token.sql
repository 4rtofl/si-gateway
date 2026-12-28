-- sigw キーのトークンを、暗号化して保存する。docs/design.md「3.2 sigw キーの設定」
-- 発行したあとでも、Web UI でトークンを表示できるようにするため。暗号化は、プロバイダキーと同じ鍵(KEY_ENCRYPTION_SECRET)。
-- 中継の認証には、今までどおりハッシュ(token_hash)だけを使う。
-- 0012 より前に発行した sigw キーは、ハッシュしか残っていないので NULL のまま(表示できない)。
-- 列を足すだけなので、表は作り直さない
ALTER TABLE sigw_keys ADD COLUMN encrypted_token TEXT;
