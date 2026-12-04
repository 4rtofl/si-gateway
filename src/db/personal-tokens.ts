/*
 * 個人トークン(sgu_…)。「誰が使ったか」を表す。1人がいくつでも、名前を付けて発行できる。
 * トークンはハッシュだけを保存し、平文は発行したときに一度だけ返す。
 */

import {
	newId,
	newToken,
	sha256Hex,
	TOKEN_PREFIX,
	tokenHint,
} from "../lib/crypto.ts";
import { badRequest, notFound } from "../lib/errors.ts";

export interface PersonalToken {
	id: string;
	name: string;
	tokenHint: string;
	createdAt: number;
	updatedAt: number;
}

interface PersonalTokenRow {
	id: string;
	name: string;
	token_hint: string;
	created_at: number;
	updated_at: number;
}

const NAME_MAX = 60;

/** 名前を整える。空なら断る */
export function personalTokenName(value: unknown): string {
	const name = String(value ?? "")
		.trim()
		.slice(0, NAME_MAX);
	if (name === "") {
		throw badRequest("名前を入れてください");
	}
	return name;
}

export async function listPersonalTokens(
	db: D1Database,
	userId: string,
): Promise<PersonalToken[]> {
	const { results } = await db
		.prepare(
			"SELECT id, name, token_hint, created_at, updated_at FROM personal_tokens WHERE user_id = ? ORDER BY created_at, id",
		)
		.bind(userId)
		.all<PersonalTokenRow>();
	return results.map((row) => ({
		id: row.id,
		name: row.name,
		tokenHint: row.token_hint,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}));
}

/** 個人トークンを発行する。ID と、トークン(平文)を返す */
export async function createPersonalToken(
	db: D1Database,
	userId: string,
	name: string,
	now = Date.now(),
): Promise<{ id: string; token: string }> {
	const id = newId();
	const token = newToken(TOKEN_PREFIX.personal);
	await db
		.prepare(
			"INSERT INTO personal_tokens (id, user_id, name, token_hash, token_hint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(id, userId, name, await sha256Hex(token), tokenHint(token), now, now)
		.run();
	return { id, token };
}

export async function renamePersonalToken(
	db: D1Database,
	userId: string,
	id: string,
	name: string,
	now = Date.now(),
): Promise<void> {
	const result = await db
		.prepare(
			"UPDATE personal_tokens SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?",
		)
		.bind(name, now, id, userId)
		.run();
	if (result.meta.changes === 0) {
		throw notFound("個人トークンが見つかりません");
	}
}

/** 発行し直す。名前はそのままで、新しいトークン(平文)を返す。古いトークンは使えなくなる */
export async function rotatePersonalToken(
	db: D1Database,
	userId: string,
	id: string,
	now = Date.now(),
): Promise<string> {
	const token = newToken(TOKEN_PREFIX.personal);
	const result = await db
		.prepare(
			"UPDATE personal_tokens SET token_hash = ?, token_hint = ?, updated_at = ? WHERE id = ? AND user_id = ?",
		)
		.bind(await sha256Hex(token), tokenHint(token), now, id, userId)
		.run();
	if (result.meta.changes === 0) {
		throw notFound("個人トークンが見つかりません");
	}
	return token;
}

/** 削除する。使用量は利用者で記録しているので、消しても変わらない */
export async function deletePersonalToken(
	db: D1Database,
	userId: string,
	id: string,
): Promise<void> {
	const result = await db
		.prepare("DELETE FROM personal_tokens WHERE id = ? AND user_id = ?")
		.bind(id, userId)
		.run();
	if (result.meta.changes === 0) {
		throw notFound("個人トークンが見つかりません");
	}
}
