/*
 * sigw キーのトークンの表示(migrations/0012、docs/design.md 3.2「トークンの表示」)。
 * 発行のときにトークンを暗号化して保存すること、変えられる人だけが表示できること、
 * 一覧と詳細の応答にはトークンを入れないこと、0012 より前に発行したキーは表示できないこと、
 * 削除すると暗号化したトークンも消えること、中継の認証は今までどおりハッシュで通ること
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApi } from "../src/api/router.ts";
import type { SigwKeyJson } from "../src/api/types.ts";
import { createSession } from "../src/db/sessions.ts";
import { decryptText, encryptText, sha256Hex } from "../src/lib/crypto.ts";
import { clearAuthCache } from "../src/proxy/auth.ts";
import { handleProxy } from "../src/proxy/handler.ts";
import { PROVIDERS } from "../src/proxy/providers.ts";
import { FakeD1 } from "./fake-d1.ts";

const SECRET = "test-secret";
const OLD_TOKEN = "sgk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaWXYZ";
const PERSONAL_TOKEN = "sgu_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
// sigw キーを発行する人(U1)、API キーを登録する人(U2)、どれにも関わらない人(U3)
const U1 = "100000000000000001";
const U2 = "100000000000000002";
const U3 = "100000000000000003";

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

/** 3人の利用者と、0012 より前に U1 が発行した sigw キー old(暗号化したトークンがない) */
async function setup() {
	const db = new FakeD1();
	const now = Date.now();
	db.rows(
		"INSERT INTO users (id, name, created_at, updated_at) VALUES (?, 'U1', ?, ?), (?, 'U2', ?, ?), (?, 'U3', ?, ?)",
		U1,
		now,
		now,
		U2,
		now,
		now,
		U3,
		now,
		now,
	);
	db.rows(
		"INSERT INTO personal_tokens (id, user_id, name, token_hash, token_hint, created_at, updated_at) VALUES ('pt-1', ?, 'テスト', ?, 'sgu_…', ?, ?)",
		U1,
		await sha256Hex(PERSONAL_TOKEN),
		now,
		now,
	);
	db.rows(
		"INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at) VALUES ('old', ?, '前からのキー', ?, 'sgk_aaa…XYZ', ?, ?)",
		U1,
		await sha256Hex(OLD_TOKEN),
		now,
		now,
	);
	const env = {
		DB: db.asD1(),
		KEY_ENCRYPTION_SECRET: SECRET,
		ALLOWED_DISCORD_IDS: [U1, U2, U3].join(","),
	} as unknown as Env;
	const tokens: Record<string, string> = {};
	for (const user of [U1, U2, U3]) {
		tokens[user] = await createSession(env.DB, user, "cli");
	}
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
					authorization: `Bearer ${tokens[user]}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			env,
			fakeCtx().ctx,
		);
		return {
			status: response.status,
			body: (await response.json()) as unknown,
		};
	};
	/** U1 が、Anthropic の API キーを入れて sigw キーを発行する */
	const issue = async () => {
		const created = await call(U1, "POST", "/sigw-keys", {
			purpose: "記事要約",
			allowedModels: null,
			monthlyLimitUsd: null,
			expiresOn: null,
			apiKeys: [{ provider: "anthropic", apiKey: "sk-ant-real-key-0001" }],
		});
		expect(created.status).toBe(200);
		return created.body as { id: string; token: string };
	};
	const storedToken = (id: string) =>
		db.rows("SELECT encrypted_token FROM sigw_keys WHERE id = ?", id)[0]
			?.encrypted_token as string | null | undefined;
	return { db, env, call, issue, storedToken };
}

describe("sigw キーのトークンの表示", () => {
	it("発行した人は、発行したあとでも同じトークンを表示できる", async () => {
		const { call, issue } = await setup();
		const { id, token } = await issue();
		expect(token).toMatch(/^sgk_/);

		const shown = await call(U1, "POST", `/sigw-keys/${id}/token`);
		expect(shown.status).toBe(200);
		expect(shown.body).toEqual({ token });
	});

	it("トークンは、平文ではなく暗号化して保存する", async () => {
		const { issue, storedToken } = await setup();
		const { id, token } = await issue();
		const stored = storedToken(id);
		expect(stored).toMatch(/^v1\./);
		expect(stored).not.toContain(token);
		expect(await decryptText(SECRET, stored ?? "")).toBe(token);
	});

	it("発行した人だけが表示できる。API キーを登録した人も 403", async () => {
		const { db, call, issue } = await setup();
		const { id, token } = await issue();

		for (const user of [U2, U3]) {
			const refused = await call(user, "POST", `/sigw-keys/${id}/token`);
			expect(refused.status).toBe(403);
			expect(JSON.stringify(refused.body)).not.toContain(token);
		}

		// U2 が所有者の API キー(OpenRouter)を、この sigw キーに結び付ける
		const now = Date.now();
		db.rows(
			"INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES ('pk-or', ?, 'openrouter', '記事要約', ?, '…0002', ?)",
			U2,
			await encryptText(SECRET, "sk-or-real-key-0002"),
			now,
		);
		db.rows(
			"INSERT INTO sigw_key_providers VALUES (?, 'openrouter', 'pk-or', ?)",
			id,
			now,
		);
		expect((await call(U1, "POST", `/sigw-keys/${id}/token`)).body).toEqual({
			token,
		});
		expect((await call(U2, "POST", `/sigw-keys/${id}/token`)).status).toBe(403);
		expect((await call(U3, "POST", `/sigw-keys/${id}/token`)).status).toBe(403);
	});

	it("一覧と詳細の応答には、トークンも暗号化したトークンも入れない", async () => {
		const { call, issue, storedToken } = await setup();
		const { id, token } = await issue();
		const stored = storedToken(id) ?? "";

		const list = await call(U1, "GET", "/sigw-keys");
		const detail = await call(U1, "GET", `/sigw-keys/${id}`);
		for (const response of [list, detail]) {
			const text = JSON.stringify(response.body);
			expect(text).not.toContain(token);
			expect(text).not.toContain(stored);
			expect(text).not.toContain("encrypted");
		}
		const keys = list.body as SigwKeyJson[];
		expect(keys.find((key) => key.id === id)?.tokenRevealable).toBe(true);
		expect((detail.body as SigwKeyJson).tokenRevealable).toBe(true);
	});

	it("0012 より前に発行したキーは、表示できない(400)", async () => {
		const { call } = await setup();
		const detail = await call(U1, "GET", "/sigw-keys/old");
		expect((detail.body as SigwKeyJson).tokenRevealable).toBe(false);
		expect((detail.body as SigwKeyJson).editable).toBe(true);

		const shown = await call(U1, "POST", "/sigw-keys/old/token");
		expect(shown.status).toBe(400);
		expect(JSON.stringify(shown.body)).toContain("表示できません");
	});

	it("無効にしたキーでも表示できる。削除すると、暗号化したトークンも消えて 404 になる", async () => {
		const { call, issue, storedToken } = await setup();
		const { id, token } = await issue();

		expect((await call(U1, "DELETE", `/sigw-keys/${id}`)).status).toBe(200);
		expect((await call(U1, "POST", `/sigw-keys/${id}/token`)).body).toEqual({
			token,
		});

		expect((await call(U1, "POST", `/sigw-keys/${id}/delete`)).status).toBe(
			200,
		);
		expect(storedToken(id)).toBeNull();
		expect((await call(U1, "POST", `/sigw-keys/${id}/token`)).status).toBe(404);
	});

	it("見つからないキーは 404", async () => {
		const { call } = await setup();
		expect((await call(U1, "POST", "/sigw-keys/nothing/token")).status).toBe(
			404,
		);
	});

	it("表示したトークンで、今までどおり中継を呼べる", async () => {
		const { env, call, issue } = await setup();
		const { id } = await issue();
		const shown = await call(U1, "POST", `/sigw-keys/${id}/token`);
		const { token } = shown.body as { token: string };

		const { ctx, settle } = fakeCtx();
		const response = await handleProxy(
			new Request("https://sigw/anthropic/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}.${PERSONAL_TOKEN}`,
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
		expect(response.status).toBe(200);
	});
});
