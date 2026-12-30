/*
 * 1つの sigw キーに、同じプロバイダの API キーが2本以上あるときの選び方(migrations/0014、docs/design.md 4.7)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	KEY_REF_TTL_MS,
	purgeOldKeyRefs,
	saveKeyRefs,
} from "../src/db/key-refs.ts";
import { encryptText, sha256Hex } from "../src/lib/crypto.ts";
import { clearAuthCache } from "../src/proxy/auth.ts";
import { handleProxy } from "../src/proxy/handler.ts";
import { keyHints } from "../src/proxy/pick-key.ts";
import { PROVIDERS, type ProviderId } from "../src/proxy/providers.ts";
import { FakeD1 } from "./fake-d1.ts";
import { sse } from "./helpers.ts";

const SECRET = "test-secret";
const SIGW_TOKEN = "sgk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaWXYZ";
const PERSONAL_TOKEN = "sgu_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

let used: (string | null)[] = [];
/** 偽のプロバイダが次に返す応答。なければ、使用量だけの応答 */
let replies: Response[] = [];

beforeEach(() => {
	clearAuthCache();
	used = [];
	replies = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const headers = new Headers(init.headers);
			used.push(
				headers.get("x-api-key") ??
					headers.get("authorization")?.replace("Bearer ", "") ??
					null,
			);
			return (
				replies.shift() ??
				Response.json({
					type: "message",
					model: "m",
					usage: { input_tokens: 1, output_tokens: 1 },
				})
			);
		}),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** u1・u2・u3 が1本ずつ持つ provider のキーを、この順に登録した sigw キー */
async function setup(provider: ProviderId = "anthropic") {
	const db = new FakeD1();
	const now = Date.now();
	for (const n of [1, 2, 3]) {
		db.rows(
			"INSERT INTO users (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
			`u${n}`,
			`U${n}`,
		);
	}
	db.rows(
		"INSERT INTO personal_tokens (id, user_id, name, token_hash, token_hint, created_at, updated_at) VALUES ('pt', 'u1', 'テスト', ?, 'sgu_…', 1, 1)",
		await sha256Hex(PERSONAL_TOKEN),
	);
	db.rows(
		"INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at) VALUES ('sk', 'u1', 'テスト', ?, 'sgk_…', 1, 1)",
		await sha256Hex(SIGW_TOKEN),
	);
	for (const n of [1, 2, 3]) {
		db.rows(
			"INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES (?, ?, ?, 'x', ?, '…real', 1)",
			`pk${n}`,
			`u${n}`,
			provider,
			await encryptText(SECRET, `real-${n}`),
		);
		db.rows(
			"INSERT INTO sigw_key_providers (sigw_key_id, provider, provider_key_id, created_at) VALUES ('sk', ?, ?, ?)",
			provider,
			`pk${n}`,
			now,
		);
	}
	const env = {
		DB: db.asD1(),
		KEY_ENCRYPTION_SECRET: SECRET,
	} as unknown as Env;
	const send = async (method: string, path: string, body?: unknown) => {
		const pending: Promise<unknown>[] = [];
		const response = await handleProxy(
			new Request(`https://sigw/${provider}${path}`, {
				method,
				headers: {
					"content-type": "application/json",
					"x-api-key": `${SIGW_TOKEN}.${PERSONAL_TOKEN}`,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			env,
			{
				waitUntil: (promise: Promise<unknown>) => pending.push(promise),
			} as unknown as ExecutionContext,
			PROVIDERS[provider],
			path.split("?")[0] ?? path,
			new URL(path, "https://x").search,
		);
		await Promise.all(pending);
		return response;
	};
	return { db, send };
}

function randoms(...values: number[]) {
	const mock = vi.spyOn(Math, "random");
	for (const value of values) mock.mockReturnValueOnce(value);
}

describe("Anthropic の API キーの選び方", () => {
	it("Messages は呼び出しごとに無作為に選び、選んだキーの持ち主で記録する", async () => {
		const { db, send } = await setup();
		randoms(0.99, 0, 0.5);
		for (let i = 0; i < 3; i++) {
			await send("POST", "/v1/messages", { model: "m", messages: [] });
		}
		expect(used).toEqual(["real-3", "real-1", "real-2"]);
		expect(
			db.rows(
				"SELECT provider_key_id, owner_id FROM usage_events ORDER BY owner_id",
			),
		).toEqual([
			{ provider_key_id: "pk1", owner_id: "u1" },
			{ provider_key_id: "pk2", owner_id: "u2" },
			{ provider_key_id: "pk3", owner_id: "u3" },
		]);
	});

	it("ワークスペースに結び付くものは、いつも先頭のキーを使う", async () => {
		const { send } = await setup();
		vi.spyOn(Math, "random").mockReturnValue(0.99);
		await send("POST", "/v1/sessions", { agent: "agent_1" });
		await send("GET", "/v1/sessions/sesn_1");
		await send("GET", "/v1/files");
		await send("POST", "/v1/messages", { model: "m", container: "c_1" });
		expect(used).toEqual(["real-1", "real-1", "real-1", "real-1"]);
	});

	it("無効なキーは選ばない。全部が無効なら 401", async () => {
		const { db, send } = await setup();
		db.rows("UPDATE provider_keys SET disabled_at = 1 WHERE id <> 'pk2'");
		for (const value of [0, 0.99]) {
			randoms(value);
			await send("POST", "/v1/messages", { model: "m" });
		}
		expect(used).toEqual(["real-2", "real-2"]);
		db.rows("UPDATE provider_keys SET disabled_at = 1");
		clearAuthCache();
		expect((await send("POST", "/v1/messages", { model: "m" })).status).toBe(
			401,
		);
	});
});

describe("前の応答の続き", () => {
	const RESPONSES = "/v1/responses";

	for (const provider of ["openai", "xai"] as const) {
		it(`${provider}: ID と出力の項目のどちらで続けても、応答を作ったキーを使う`, async () => {
			const { send } = await setup(provider);
			const reasoning = {
				type: "reasoning",
				id: "rs_1",
				encrypted_content: "secret",
			};
			replies = [
				Response.json({ id: "resp_1", model: "m", output: [reasoning] }),
			];
			randoms(0.5);
			await send("POST", RESPONSES, { model: "m", input: "hi" });
			// ここから先は、無作為に選べば3本目になる
			vi.spyOn(Math, "random").mockReturnValue(0.99);
			const user = { role: "user", content: "hi" };
			await send("POST", RESPONSES, {
				input: "next",
				previous_response_id: "resp_1",
			});
			await send("POST", RESPONSES, { input: [user, reasoning, user] });
			// ID を付けずに、暗号化した推論だけを送り返すクライアントもある
			await send("POST", RESPONSES, {
				input: [user, { type: "reasoning", encrypted_content: "secret" }],
			});
			await send("GET", `${RESPONSES}/resp_1`);
			await send("POST", `${RESPONSES}/resp_1/cancel`);
			await send("POST", RESPONSES, { input: [user] });
			expect(used).toEqual([...Array(6).fill("real-2"), "real-3"]);
		});
	}

	it("ストリーミングの応答からも、手がかりを記録する", async () => {
		const { db, send } = await setup("openai");
		const item = { type: "reasoning", id: "rs_1", encrypted_content: "x" };
		replies = [
			new Response(
				sse([
					{ type: "response.created", response: { id: "resp_1", model: "m" } },
					{ type: "response.output_text.delta", delta: "a" },
					{ type: "response.output_item.done", item },
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							output: [item],
							usage: { input_tokens: 3, output_tokens: 2 },
						},
					},
				]),
				{ headers: { "content-type": "text/event-stream" } },
			),
		];
		await send("POST", RESPONSES, { input: "hi", stream: true });
		expect(db.rows("SELECT ref FROM provider_key_refs ORDER BY ref")).toEqual([
			{ ref: `enc:${await sha256Hex("x")}` },
			{ ref: "resp_1" },
			{ ref: "rs_1" },
		]);
		// 使用量の読み取りは変わらない
		expect(
			db.rows("SELECT model, input_tokens, output_tokens FROM usage_events"),
		).toEqual([{ model: "m", input_tokens: 3, output_tokens: 2 }]);
	});

	it("OpenRouter の生成の照会は、生成したキーを使う", async () => {
		const { send } = await setup("openrouter");
		replies = [Response.json({ id: "gen-1", model: "m" })];
		randoms(0.99);
		await send("POST", "/api/v1/chat/completions", { model: "m" });
		await send("GET", "/api/v1/generation?id=gen-1");
		expect(used).toEqual(["real-3", "real-3"]);
	});

	it("知らない応答の続きと、外したキーの応答の続きは、先頭のキーを使う", async () => {
		const { db, send } = await setup("openai");
		await saveKeyRefs(db.asD1(), "openai", "pk2", ["resp_2"], 1);
		db.rows("DELETE FROM sigw_key_providers WHERE provider_key_id = 'pk2'");
		vi.spyOn(Math, "random").mockReturnValue(0.99);
		await send("POST", RESPONSES, { previous_response_id: "resp_9" });
		await send("POST", RESPONSES, { previous_response_id: "resp_2" });
		expect(used).toEqual(["real-1", "real-1"]);
	});

	it("キーが1本なら記録しない。30日たった手がかりは消す", async () => {
		const { db, send } = await setup("openai");
		db.rows("DELETE FROM sigw_key_providers WHERE provider_key_id <> 'pk1'");
		replies = [Response.json({ id: "resp_1", model: "m" })];
		await send("POST", RESPONSES, { input: "hi" });
		expect(db.rows("SELECT * FROM provider_key_refs")).toEqual([]);

		await saveKeyRefs(db.asD1(), "openai", "pk1", ["old"], 1);
		await saveKeyRefs(db.asD1(), "openai", "pk1", ["new"], 2);
		await purgeOldKeyRefs(db.asD1(), KEY_REF_TTL_MS + 2);
		expect(db.rows("SELECT ref FROM provider_key_refs")).toEqual([
			{ ref: "new" },
		]);
	});
});

describe("無作為に選んでよいリクエスト", () => {
	const check = async (
		provider: ProviderId,
		path: string,
		body: Record<string, unknown>,
	) =>
		(await keyHints(provider, "POST", path, "", body, JSON.stringify(body)))
			.independent;

	it("どのプロバイダでも、ふつうの推論は無作為に選ぶ", async () => {
		const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };
		for (const [provider, path] of [
			["openai", "/v1/chat/completions"],
			["openai", "/v1/responses"],
			["openai", "/v1/embeddings"],
			["anthropic", "/v1/messages"],
			["xai", "/v1/chat/completions"],
			["xai", "/v1/responses"],
			["openrouter", "/api/v1/chat/completions"],
			["typesafe", "/v1/systemone"],
		] as const) {
			expect(await check(provider, path, chat), `${provider}${path}`).toBe(
				true,
			);
		}
		// JSON でない本文(音声のファイル)
		expect(
			(
				await keyHints(
					"openai",
					"POST",
					"/v1/audio/transcriptions",
					"",
					null,
					null,
				)
			).independent,
		).toBe(true);
	});

	it("Anthropic: ファイルとコンテナーを使うリクエストを除く", async () => {
		const messages = (body: Record<string, unknown>) =>
			check("anthropic", "/v1/messages", body);
		const tool = (type: string) => messages({ tools: [{ type }] });
		expect(await tool("custom")).toBe(true);
		expect(await tool("web_search_20250305")).toBe(true);
		expect(await tool("web_search_20260209")).toBe(false);
		expect(await tool("code_execution_20250825")).toBe(false);
		expect(await messages({ container: { skills: [] } })).toBe(false);
		expect(
			await messages({
				messages: [{ content: [{ source: { type: "file", file_id: "f" } }] }],
			}),
		).toBe(false);
		// 文章に出てきただけなら、ファイルではない
		expect(
			await messages({ messages: [{ content: '{"file_id": "f"}' }] }),
		).toBe(true);
	});

	it("OpenAI と xAI: アカウントに残るものを使うか作るリクエストを除く", async () => {
		const responses = (body: Record<string, unknown>) =>
			check("openai", "/v1/responses", body);
		expect(await responses({ conversation: "conv_1" })).toBe(false);
		expect(await responses({ prompt: { id: "pmpt_1" } })).toBe(false);
		expect(await responses({ model: "ft:gpt:x" })).toBe(false);
		expect(await responses({ tools: [{ type: "code_interpreter" }] })).toBe(
			false,
		);
		expect(
			await responses({
				tools: [{ type: "file_search", vector_store_ids: ["vs"] }],
			}),
		).toBe(false);
		expect(await check("openai", "/v1/chat/completions", { store: true })).toBe(
			false,
		);
		expect(await check("xai", "/v1/chat/completions", { deferred: true })).toBe(
			false,
		);
		expect(await check("openai", "/v1/files", {})).toBe(false);
	});
});

describe("マイグレーション 0014", () => {
	it("結び付きを移し、どのプロバイダでも2本以上を許す", () => {
		const db = new FakeD1({ before: "0014" });
		db.sqlite.exec(`
			INSERT INTO users (id, name, created_at, updated_at) VALUES ('u1', 'A', 1, 1);
			INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, created_at, updated_at) VALUES ('sk', 'u1', 'x', 'h', 'x', 1, 1);
			INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES
				('a1', 'u1', 'anthropic', 'x', 'e', 'x', 1),
				('o1', 'u1', 'openai', 'x', 'e', 'x', 1), ('o2', 'u1', 'openai', 'x', 'e', 'x', 1);
			INSERT INTO sigw_key_providers VALUES ('sk', 'anthropic', 'a1', 5), ('sk', 'openai', 'o1', 6);
		`);
		const before = db.rows("SELECT * FROM sigw_key_providers");
		db.migrate();
		expect(db.rows("SELECT * FROM sigw_key_providers")).toEqual(before);
		db.rows("INSERT INTO sigw_key_providers VALUES ('sk', 'openai', 'o2', 7)");
		// 同じキーを2回は結び付けられない
		expect(() =>
			db.rows(
				"INSERT INTO sigw_key_providers VALUES ('sk', 'openai', 'o2', 8)",
			),
		).toThrow();
		expect(db.rows("PRAGMA foreign_key_check")).toEqual([]);
	});
});
