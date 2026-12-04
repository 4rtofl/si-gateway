/*
 * 個人トークンを、1人がいくつでも、名前を付けて発行する(migrations/0010、docs/design.md 3.4)。
 * マイグレーションでの移し替え、API での発行・名前の変更・発行し直す・削除、中継での利用者の決め方
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApi } from "../src/api/router.ts";
import type { PersonalTokenJson } from "../src/api/types.ts";
import { createSession } from "../src/db/sessions.ts";
import { encryptText, sha256Hex } from "../src/lib/crypto.ts";
import { clearAuthCache } from "../src/proxy/auth.ts";
import { handleProxy } from "../src/proxy/handler.ts";
import { PROVIDERS } from "../src/proxy/providers.ts";
import { FakeD1 } from "./fake-d1.ts";

const SECRET = "test-secret";
const SIGW_TOKEN = "sgk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaWXYZ";
const OLD_PERSONAL_TOKEN = "sgu_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const U1 = "100000000000000001";
const U2 = "100000000000000002";

function fakeCtx() {
	const pending: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
		passThroughOnException: () => {},
		props: {},
	} as unknown as ExecutionContext;
	return { ctx, settle: () => Promise.all(pending) };
}

beforeEach(() => {
	clearAuthCache();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			Response.json(
				{ model: "m", usage: { input_tokens: 10, output_tokens: 5 } },
				{ headers: { "content-type": "application/json" } },
			),
		),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("マイグレーション 0010", () => {
	it("今までの個人トークンを「個人トークン」という名前で移し、users の列は空にする", async () => {
		const db = new FakeD1({ before: "0010" });
		const now = Date.now();
		db.rows(
			"INSERT INTO users (id, name, personal_token_hash, personal_token_hint, created_at, updated_at) VALUES (?, 'U1', ?, 'sgu_bbb…bbb', ?, ?), (?, 'U2', NULL, NULL, ?, ?)",
			U1,
			await sha256Hex(OLD_PERSONAL_TOKEN),
			now,
			now,
			U2,
			now,
			now,
		);
		db.migrate();
		expect(
			db.rows(
				"SELECT user_id, name, token_hash, token_hint FROM personal_tokens",
			),
		).toEqual([
			{
				user_id: U1,
				name: "個人トークン",
				token_hash: await sha256Hex(OLD_PERSONAL_TOKEN),
				token_hint: "sgu_bbb…bbb",
			},
		]);
		expect(
			db.rows(
				"SELECT COUNT(*) AS n FROM users WHERE personal_token_hash IS NOT NULL OR personal_token_hint IS NOT NULL",
			),
		).toEqual([{ n: 0 }]);
	});
});

async function setup() {
	const db = new FakeD1();
	const now = Date.now();
	db.rows(
		"INSERT INTO users (id, name, created_at, updated_at) VALUES (?, 'U1', ?, ?), (?, 'U2', ?, ?)",
		U1,
		now,
		now,
		U2,
		now,
		now,
	);
	db.rows(
		"INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES ('pk', ?, 'anthropic', 'k', ?, 'real', ?)",
		U2,
		await encryptText(SECRET, "sk-ant-real"),
		now,
	);
	db.rows(
		"INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at) VALUES ('sk', ?, 'テスト', ?, 'sgk_aaa…XYZ', ?, ?)",
		U1,
		await sha256Hex(SIGW_TOKEN),
		now,
		now,
	);
	db.rows(
		"INSERT INTO sigw_key_providers (sigw_key_id, provider, provider_key_id, created_at) VALUES ('sk', 'anthropic', 'pk', ?)",
		now,
	);
	const env = {
		DB: db.asD1(),
		KEY_ENCRYPTION_SECRET: SECRET,
		ALLOWED_DISCORD_IDS: [U1, U2].join(","),
	} as unknown as Env;
	const sessions: Record<string, string> = {
		[U1]: await createSession(env.DB, U1, "cli"),
		[U2]: await createSession(env.DB, U2, "cli"),
	};
	const call = async (
		user: string,
		method: string,
		path: string,
		body?: unknown,
	) => {
		const response = await handleApi(
			new Request(`https://portal/api${path}`, {
				method,
				headers: {
					authorization: `Bearer ${sessions[user]}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			env,
			fakeCtx().ctx,
		);
		const text = await response.text();
		return {
			status: response.status,
			body: (text ? JSON.parse(text) : null) as unknown,
		};
	};
	const list = async (user: string) =>
		(await call(user, "GET", "/personal-tokens")).body as PersonalTokenJson[];
	const create = async (user: string, name: string) => {
		const result = await call(user, "POST", "/personal-tokens", { name });
		expect(result.status).toBe(200);
		return result.body as { id: string; token: string };
	};
	/** その個人トークンで中継を呼ぶ。キャッシュは毎回読み直す */
	const send = async (personalToken: string) => {
		clearAuthCache();
		const { ctx, settle } = fakeCtx();
		const response = await handleProxy(
			new Request("https://sigw/anthropic/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${SIGW_TOKEN}.${personalToken}`,
				},
				body: JSON.stringify({ model: "m" }),
			}),
			env,
			ctx,
			PROVIDERS.anthropic,
			"/v1/messages",
			"",
		);
		await settle();
		return response.status;
	};
	return { db, call, list, create, send };
}

describe("個人トークンの API", () => {
	it("名前を付けて、いくつでも発行でき、どれでも自分として呼べる", async () => {
		const { db, list, create, send } = await setup();
		const laptop = await create(U1, "ノート PC");
		const server = await create(U1, "  サーバー  ");
		expect(laptop.token).toMatch(/^sgu_[0-9A-Za-z]{32}$/);
		expect(laptop.token).not.toBe(server.token);

		const tokens = await list(U1);
		expect(tokens.map((token) => token.name)).toEqual([
			"ノート PC",
			"サーバー",
		]);
		expect(tokens[0]?.tokenHint).toBe(
			`${laptop.token.slice(0, 7)}…${laptop.token.slice(-3)}`,
		);
		// トークンそのものは返さない
		expect(JSON.stringify(tokens)).not.toContain(laptop.token);
		// ほかの人の一覧には出ない
		expect(await list(U2)).toEqual([]);

		expect(await send(laptop.token)).toBe(200);
		expect(await send(server.token)).toBe(200);
		expect(
			db.rows("SELECT user_id FROM usage_events").map((row) => row.user_id),
		).toEqual([U1, U1]);
	});

	it("名前は空にできない", async () => {
		const { call } = await setup();
		expect(
			(await call(U1, "POST", "/personal-tokens", { name: "  " })).status,
		).toBe(400);
		expect((await call(U1, "POST", "/personal-tokens", {})).status).toBe(400);
	});

	it("名前を変えられる。トークンはそのまま使える", async () => {
		const { call, list, create, send } = await setup();
		const { id, token } = await create(U1, "前の名前");
		expect(
			(
				await call(U1, "PATCH", `/personal-tokens/${id}`, {
					name: "新しい名前",
				})
			).status,
		).toBe(200);
		expect((await list(U1)).map((item) => item.name)).toEqual(["新しい名前"]);
		expect(
			(await call(U1, "PATCH", `/personal-tokens/${id}`, { name: "" })).status,
		).toBe(400);
		expect(await send(token)).toBe(200);
	});

	it("発行し直すと、名前はそのままで、古いトークンは使えなくなる", async () => {
		const { call, list, create, send } = await setup();
		const { id, token: before } = await create(U1, "ノート PC");
		const rotated = await call(U1, "POST", `/personal-tokens/${id}/rotate`);
		expect(rotated.status).toBe(200);
		const after = (rotated.body as { token: string }).token;
		expect(after).not.toBe(before);
		const [item] = await list(U1);
		expect(item?.name).toBe("ノート PC");
		expect(item?.tokenHint).toBe(`${after.slice(0, 7)}…${after.slice(-3)}`);
		expect(await send(before)).toBe(401);
		expect(await send(after)).toBe(200);
	});

	it("削除すると使えなくなる。ほかのトークンは使える", async () => {
		const { call, list, create, send } = await setup();
		const first = await create(U1, "1つめ");
		const second = await create(U1, "2つめ");
		expect(
			(await call(U1, "DELETE", `/personal-tokens/${first.id}`)).status,
		).toBe(200);
		expect((await list(U1)).map((item) => item.id)).toEqual([second.id]);
		expect(await send(first.token)).toBe(401);
		expect(await send(second.token)).toBe(200);
	});

	it("ほかの人の個人トークンは、変えることも消すこともできない", async () => {
		const { call, create, send } = await setup();
		const { id, token } = await create(U1, "U1 のもの");
		expect(
			(await call(U2, "PATCH", `/personal-tokens/${id}`, { name: "x" })).status,
		).toBe(404);
		expect(
			(await call(U2, "POST", `/personal-tokens/${id}/rotate`)).status,
		).toBe(404);
		expect((await call(U2, "DELETE", `/personal-tokens/${id}`)).status).toBe(
			404,
		);
		expect(await send(token)).toBe(200);
	});

	it("前の CLI の POST /me/personal-token は断る", async () => {
		const { call } = await setup();
		expect((await call(U1, "POST", "/me/personal-token")).status).toBe(400);
	});
});
