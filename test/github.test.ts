/*
 * 「Org ユーザーを識別する」(sigw キーの代理専用)と、GitHub Actions からの呼び出し(migrations/0011、docs/design.md 3.2、4.6)。
 * マイグレーションでの移し替え、OIDC トークンの取り替え、sgk_….sgg_… での中継、設定の変更
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateSigwKey } from "../src/db/keys.ts";
import { encryptText, sha256Hex } from "../src/lib/crypto.ts";
import { clearAuthCache } from "../src/proxy/auth.ts";
import {
	clearJwksCache,
	GITHUB_OIDC_ISSUER,
	GITHUB_TOKEN_TTL_MS,
	handleGithubToken,
	parseGithubMembers,
} from "../src/proxy/github.ts";
import { handleProxy } from "../src/proxy/handler.ts";
import { PROVIDERS } from "../src/proxy/providers.ts";
import { FakeD1 } from "./fake-d1.ts";

const SECRET = "test-secret";
const SIGW_TOKEN = "sgk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_SIGW_TOKEN = "sgk_cccccccccccccccccccccccccccccccc";
const PERSONAL_TOKEN = "sgu_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MEMBER = "1148088717907595324";
const OTHER_MEMBER = "687896063545180253";
const ORG_ID = "338377614";
const GITHUB_ACTOR_ID = "142487969";
const KID = "test-kid";

async function rsaKeyPair(): Promise<CryptoKeyPair> {
	return (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
}

const pair = await rsaKeyPair();
const signingKey = pair.privateKey;
const publicJwk = (await crypto.subtle.exportKey(
	"jwk",
	pair.publicKey,
)) as JsonWebKey;
const otherSigningKey = (await rsaKeyPair()).privateKey;

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function jsonPart(value: unknown): string {
	return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** GitHub Actions の OIDC トークンの形の JWT を作る。claims で既定のクレームを上書きする */
async function oidcToken(
	claims: Record<string, unknown> = {},
	options: { key?: CryptoKey; kid?: string } = {},
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const header = jsonPart({
		alg: "RS256",
		typ: "JWT",
		kid: options.kid ?? KID,
	});
	const payload = jsonPart({
		iss: GITHUB_OIDC_ISSUER,
		aud: "sigw",
		iat: now,
		nbf: now - 5,
		exp: now + 300,
		actor: "4rna-y",
		actor_id: GITHUB_ACTOR_ID,
		repository: "4rtofl/Bobert",
		repository_owner: "4rtofl",
		repository_owner_id: ORG_ID,
		run_id: "12345",
		workflow_ref: "4rtofl/Bobert/.github/workflows/claude.yml@refs/heads/main",
		...claims,
	});
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		options.key ?? signingKey,
		new TextEncoder().encode(`${header}.${payload}`),
	);
	return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

let upstreamCalls: string[] = [];

beforeEach(() => {
	clearAuthCache();
	clearJwksCache();
	upstreamCalls = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === `${GITHUB_OIDC_ISSUER}/.well-known/jwks`) {
				return Response.json({
					keys: [{ ...publicJwk, kid: KID, alg: "RS256", use: "sig" }],
				});
			}
			upstreamCalls.push(url);
			return Response.json(
				{
					model: "claude-sonnet-4-5",
					usage: { input_tokens: 10, output_tokens: 5 },
				},
				{ headers: { "content-type": "application/json" } },
			);
		}),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

function fakeCtx() {
	const pending: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
		passThroughOnException: () => {},
		props: {},
	} as unknown as ExecutionContext;
	return { ctx, settle: () => Promise.all(pending) };
}

/**
 * メンバー2人と、Anthropic の API キーを登録した sigw キー2つ(key-1 と key-2)。
 * key-1 の「Org ユーザーを識別する」は options.delegatedOnly で決める。key-2 は入れておく
 */
async function setup(
	options: { delegatedOnly?: boolean; expiresAt?: number | null } = {},
) {
	const db = new FakeD1();
	const now = Date.now();
	db.rows(
		"INSERT INTO users (id, name, created_at, updated_at) VALUES (?, 'A', ?, ?), (?, 'B', ?, ?)",
		MEMBER,
		now,
		now,
		OTHER_MEMBER,
		now,
		now,
	);
	db.rows(
		"INSERT INTO personal_tokens (id, user_id, name, token_hash, token_hint, created_at, updated_at) VALUES ('pt-1', ?, 'テスト', ?, 'sgu_…', ?, ?)",
		MEMBER,
		await sha256Hex(PERSONAL_TOKEN),
		now,
		now,
	);
	db.rows(
		"INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES ('pk-1', ?, 'anthropic', 'k', ?, '…key', ?), ('pk-2', ?, 'anthropic', 'k', ?, '…key', ?)",
		OTHER_MEMBER,
		await encryptText(SECRET, "sk-ant-1"),
		now,
		OTHER_MEMBER,
		await encryptText(SECRET, "sk-ant-2"),
		now,
	);
	db.rows(
		`INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at, delegated_only, expires_at)
		 VALUES ('key-1', ?, 'Actions', ?, 'sgk_aaa…aaa', ?, ?, ?, ?), ('key-2', ?, 'ほか', ?, 'sgk_ccc…ccc', ?, ?, 1, NULL)`,
		OTHER_MEMBER,
		await sha256Hex(SIGW_TOKEN),
		now,
		now,
		options.delegatedOnly === false ? 0 : 1,
		options.expiresAt ?? null,
		OTHER_MEMBER,
		await sha256Hex(OTHER_SIGW_TOKEN),
		now,
		now,
	);
	db.rows(
		"INSERT INTO sigw_key_providers (sigw_key_id, provider, provider_key_id, created_at) VALUES ('key-1', 'anthropic', 'pk-1', ?), ('key-2', 'anthropic', 'pk-2', ?)",
		now,
		now,
	);
	const env = {
		DB: db.asD1(),
		KEY_ENCRYPTION_SECRET: SECRET,
		GITHUB_OIDC_OWNER_ID: ORG_ID,
		GITHUB_MEMBERS: `${GITHUB_ACTOR_ID}=${MEMBER}, 86245490=999`,
	} as unknown as Env;
	return { db, env };
}

async function exchange(
	env: Env,
	idToken: string,
	sigwToken = SIGW_TOKEN,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await handleGithubToken(
		new Request("https://si.sigw.4rtofl.org/sigw/github/token", {
			method: "POST",
			headers: {
				authorization: `Bearer ${sigwToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ idToken }),
		}),
		env,
	);
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function callAnthropic(env: Env, apiKey: string, ctx = fakeCtx().ctx) {
	return handleProxy(
		new Request("https://si.sigw.4rtofl.org/anthropic/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": apiKey },
			body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 16 }),
		}),
		env,
		ctx,
		PROVIDERS.anthropic,
		"/v1/messages",
		"",
	);
}

function errorMessage(body: Record<string, unknown>): string {
	return String((body.error as { message?: string } | undefined)?.message);
}

describe("マイグレーション 0011", () => {
	it("代理専用の API キーを登録した sigw キーを、sigw キーごと代理専用にする", () => {
		const db = new FakeD1({ before: "0011" });
		db.sqlite.exec(`
			INSERT INTO users (id, name, created_at, updated_at) VALUES ('u1', 'A', 1, 1);
			INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at, delegated_only, deleted_at) VALUES
				('pk-a', 'u1', 'anthropic', 'a', 'enc', '…aaaa', 1, 1, NULL),
				('pk-b', 'u1', 'openrouter', 'b', 'enc', '…bbbb', 1, 0, NULL),
				('pk-c', 'u1', 'openrouter', 'c', 'enc', '…cccc', 1, 0, NULL),
				('pk-d', 'u1', 'anthropic', 'd', '', '…dddd', 1, 1, 5);
			INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at) VALUES
				('sk-bobert', 'u1', 'Bobert', 'h1', 'sgk_…', 1, 1),
				('sk-plain', 'u1', '記事', 'h2', 'sgk_…', 1, 1),
				('sk-deleted-key', 'u1', '古い', 'h3', 'sgk_…', 1, 1);
			INSERT INTO sigw_key_providers VALUES
				('sk-bobert', 'anthropic', 'pk-a', 1), ('sk-bobert', 'openrouter', 'pk-b', 1),
				('sk-plain', 'openrouter', 'pk-c', 1),
				('sk-deleted-key', 'anthropic', 'pk-d', 1);
		`);
		db.migrate();
		expect(
			db.rows("SELECT id, delegated_only FROM sigw_keys ORDER BY id"),
		).toEqual([
			{ id: "sk-bobert", delegated_only: 1 },
			{ id: "sk-deleted-key", delegated_only: 0 },
			{ id: "sk-plain", delegated_only: 0 },
		]);
		expect(db.rows("PRAGMA foreign_key_check")).toEqual([]);
	});
});

describe("GITHUB_MEMBERS", () => {
	it("「GitHub のユーザー ID=Discord の ID」をカンマ区切りで読み、形の違うものは飛ばす", () => {
		expect([
			...parseGithubMembers(" 1=10 ,2 = 20,bad=30,3=,=4,5=x").entries(),
		]).toEqual([
			["1", "10"],
			["2", "20"],
		]);
		expect(parseGithubMembers(undefined).size).toBe(0);
	});
});

describe("POST /sigw/github/token", () => {
	it("OIDC トークンを確かめ、actor_id のメンバーの、6時間の sgg_ のトークンを返す", async () => {
		const { db, env } = await setup();
		const before = Date.now();
		const { status, body } = await exchange(env, await oidcToken());
		expect(status).toBe(200);
		expect(String(body.token)).toMatch(/^sgg_[0-9A-Za-z]{32}$/);
		expect(body.userId).toBe(MEMBER);
		expect(body.userName).toBe("A");
		expect(Number(body.expiresAt)).toBeGreaterThanOrEqual(
			before + GITHUB_TOKEN_TTL_MS,
		);
		expect(Number(body.expiresAt)).toBeLessThanOrEqual(
			Date.now() + GITHUB_TOKEN_TTL_MS,
		);
		const rows = db.rows(
			"SELECT token_hash, sigw_key_id, user_id, github_actor, github_actor_id, repository, run_id FROM github_tokens",
		);
		expect(rows).toEqual([
			{
				token_hash: await sha256Hex(String(body.token)),
				sigw_key_id: "key-1",
				user_id: MEMBER,
				github_actor: "4rna-y",
				github_actor_id: GITHUB_ACTOR_ID,
				repository: "4rtofl/Bobert",
				run_id: "12345",
			},
		]);
	});

	it("期限は、sigw キーの有効期限より後にしない", async () => {
		const expiresAt = Date.now() + 3600_000;
		const { env } = await setup({ expiresAt });
		const { status, body } = await exchange(env, await oidcToken());
		expect(status).toBe(200);
		expect(body.expiresAt).toBe(expiresAt);
	});

	it("「Org ユーザーを識別する」でない sigw キーは 403 で断る", async () => {
		const { db, env } = await setup({ delegatedOnly: false });
		const { status, body } = await exchange(env, await oidcToken());
		expect(status).toBe(403);
		expect(errorMessage(body)).toContain("Org ユーザーを識別する");
		expect(db.rows("SELECT * FROM github_tokens")).toEqual([]);
	});

	it("sigw キーがないか無効なら 401", async () => {
		const { env } = await setup();
		expect(
			(
				await exchange(
					env,
					await oidcToken(),
					"sgk_nonexistent00000000000000000000",
				)
			).status,
		).toBe(401);
	});

	it.each([
		["ほかの鍵で署名した", {}, { key: otherSigningKey }],
		["GitHub の鍵にない kid", {}, { kid: "unknown" }],
		["発行者が違う", { iss: "https://example.com" }, {}],
		["audience が違う", { aud: "https://example.com" }, {}],
		["期限が切れた", { exp: Math.floor(Date.now() / 1000) - 120 }, {}],
		["actor_id がない", { actor_id: undefined }, {}],
	] as const)("%s OIDC トークンは 401 で断る", async (_, claims, options) => {
		const { db, env } = await setup();
		const { status } = await exchange(
			env,
			await oidcToken(claims as Record<string, unknown>, options),
		);
		expect(status).toBe(401);
		expect(db.rows("SELECT * FROM github_tokens")).toEqual([]);
	});

	it("ほかの Org のリポジトリと、メンバーに結び付いていない GitHub のユーザーは 403 で断る", async () => {
		const { env } = await setup();
		expect(
			(await exchange(env, await oidcToken({ repository_owner_id: "1" })))
				.status,
		).toBe(403);
		const unmapped = await exchange(
			env,
			await oidcToken({ actor: "someone", actor_id: "555" }),
		);
		expect(unmapped.status).toBe(403);
		expect(errorMessage(unmapped.body)).toContain("someone");
		// GITHUB_MEMBERS にいても、users にいない Discord の ID なら断る
		expect(
			(await exchange(env, await oidcToken({ actor_id: "86245490" }))).status,
		).toBe(403);
	});

	it("POST 以外と、本文に idToken がないものは断る", async () => {
		const { env } = await setup();
		const get = await handleGithubToken(
			new Request("https://sigw/sigw/github/token", {
				headers: { authorization: `Bearer ${SIGW_TOKEN}` },
			}),
			env,
		);
		expect(get.status).toBe(405);
		const empty = await handleGithubToken(
			new Request("https://sigw/sigw/github/token", {
				method: "POST",
				headers: { authorization: `Bearer ${SIGW_TOKEN}` },
				body: "{}",
			}),
			env,
		);
		expect(empty.status).toBe(400);
	});
});

describe("sgk_….sgg_… での中継", () => {
	it("取り替えたメンバーを利用者にし、GitHub の印を付けて記録する", async () => {
		const { db, env } = await setup();
		const { body } = await exchange(env, await oidcToken());
		const { ctx, settle } = fakeCtx();
		const response = await callAnthropic(
			env,
			`${SIGW_TOKEN}.${String(body.token)}`,
			ctx,
		);
		expect(response.status).toBe(200);
		await settle();
		expect(upstreamCalls).toEqual(["https://api.anthropic.com/v1/messages"]);
		expect(
			db.rows("SELECT user_id, owner_id, sigw_key_id, via FROM usage_events"),
		).toEqual([
			{
				user_id: MEMBER,
				owner_id: OTHER_MEMBER,
				sigw_key_id: "key-1",
				via: "github",
			},
		]);
	});

	it("取り替えたときと違う sigw キーとは使えない", async () => {
		const { env } = await setup();
		const { body } = await exchange(env, await oidcToken());
		const response = await callAnthropic(
			env,
			`${OTHER_SIGW_TOKEN}.${String(body.token)}`,
		);
		expect(response.status).toBe(401);
		expect(upstreamCalls).toEqual([]);
	});

	it("期限が切れたトークンは使えない", async () => {
		const { db, env } = await setup();
		const { body } = await exchange(env, await oidcToken());
		db.rows("UPDATE github_tokens SET expires_at = ?", Date.now() - 1);
		const response = await callAnthropic(
			env,
			`${SIGW_TOKEN}.${String(body.token)}`,
		);
		expect(response.status).toBe(401);
		const error = (await response.json()) as { error: { message: string } };
		expect(error.error.message).toContain("GitHub のトークン");
	});

	it("同じ sigw キーでも、個人トークンでは 403 で断る", async () => {
		const { env } = await setup();
		const response = await callAnthropic(
			env,
			`${SIGW_TOKEN}.${PERSONAL_TOKEN}`,
		);
		expect(response.status).toBe(403);
		expect(upstreamCalls).toEqual([]);
	});
});

describe("「Org ユーザーを識別する」の変更", () => {
	const settings = {
		purpose: "Actions",
		allowedModels: null,
		monthlyLimitNano: null,
		expiresAt: null,
	};

	it("あとから入れられるが、外せない。送らなければ変えない", async () => {
		const { db, env } = await setup({ delegatedOnly: false });
		const flag = () =>
			db.rows("SELECT delegated_only FROM sigw_keys WHERE id = 'key-1'")[0]
				?.delegated_only;
		await updateSigwKey(env.DB, "key-1", OTHER_MEMBER, settings);
		expect(flag()).toBe(0);
		await updateSigwKey(env.DB, "key-1", OTHER_MEMBER, {
			...settings,
			delegatedOnly: true,
		});
		expect(flag()).toBe(1);
		await updateSigwKey(env.DB, "key-1", OTHER_MEMBER, settings);
		expect(flag()).toBe(1);
		await expect(
			updateSigwKey(env.DB, "key-1", OTHER_MEMBER, {
				...settings,
				delegatedOnly: false,
			}),
		).rejects.toThrow("外せません");
		expect(flag()).toBe(1);
	});
});
