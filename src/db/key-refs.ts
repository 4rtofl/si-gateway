/*
 * 応答の続きの手がかり(応答の ID など)と、応答を作った API キーの対応(D1 の provider_key_refs)。
 * 同じプロバイダに2本以上の API キーがあるときだけ使う。docs/design.md「4.7 API キーの選び方」
 */

/** OpenAI と xAI は、応答を30日で消す。それより古い手がかりは要らない */
export const KEY_REF_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function saveKeyRefs(
	db: D1Database,
	provider: string,
	providerKeyId: string,
	refs: string[],
	now: number,
): Promise<void> {
	if (refs.length === 0) {
		return;
	}
	// 1つの JSON で渡し、bind できる数の上限(100)に当たらないようにする
	await db
		.prepare(
			`INSERT OR IGNORE INTO provider_key_refs (provider, ref, provider_key_id, created_at)
			 SELECT ?, value, ?, ? FROM json_each(?)`,
		)
		.bind(provider, providerKeyId, now, JSON.stringify(refs))
		.run();
}

/** refs の前にあるものから探し、providerKeyIds のどれかが作ったものがあれば、そのキーの ID を返す */
export async function findKeyByRefs(
	db: D1Database,
	provider: string,
	refs: string[],
	providerKeyIds: string[],
): Promise<string | null> {
	const row = await db
		.prepare(
			`SELECT r.provider_key_id AS id FROM json_each(?) j
			 JOIN provider_key_refs r ON r.provider = ? AND r.ref = j.value
			 WHERE r.provider_key_id IN (SELECT value FROM json_each(?))
			 ORDER BY j.key LIMIT 1`,
		)
		.bind(JSON.stringify(refs), provider, JSON.stringify(providerKeyIds))
		.first<{ id: string }>();
	return row?.id ?? null;
}

export async function purgeOldKeyRefs(
	db: D1Database,
	now: number,
): Promise<void> {
	await db
		.prepare("DELETE FROM provider_key_refs WHERE created_at < ?")
		.bind(now - KEY_REF_TTL_MS)
		.run();
}
