/*
 * sigw キーの「Daichoo の精算に含めない」(migrations/0013、docs/design.md 3.2、6)。
 * 発行と変更で入れたり外したりできること、送らなければ変えないこと、変えられる人だけが変えられること、
 * 入れた sigw キーの使用量が精算の合計に入らないこと、削除した sigw キーでも効くこと
 */

import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api/router.ts";
import type { SettlementPreviewJson, SigwKeyJson } from "../src/api/types.ts";
import { createSession } from "../src/db/sessions.ts";
import { getSettlement } from "../src/settle/run.ts";
import { FakeD1 } from "./fake-d1.ts";

const MONTH = "2026-11";
// sigw キーを発行し、API キーを登録する人(U1)、使う人(U2)、どれにも関わらない人(U3)
const U1 = "100000000000000001";
const U2 = "100000000000000002";
const U3 = "100000000000000003";

const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
} as unknown as ExecutionContext;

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
	// 為替レートを手で決めておく(為替 API を呼ばない)
	db.rows(
		"INSERT INTO fx_overrides (month, usd_jpy, set_by, updated_at) VALUES (?, 150, ?, ?)",
		MONTH,
		U1,
		now,
	);
	const env = {
		DB: db.asD1(),
		KEY_ENCRYPTION_SECRET: "test-secret",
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
			ctx,
		);
		return {
			status: response.status,
			body: (await response.json()) as unknown,
		};
	};
	const settings = {
		purpose: "記事要約",
		allowedModels: null,
		monthlyLimitUsd: null,
		expiresOn: null,
	};
	/** U1 が sigw キーを発行する */
	const issue = async (extra: Record<string, unknown> = {}) => {
		const created = await call(U1, "POST", "/sigw-keys", {
			...settings,
			apiKeys: [{ provider: "anthropic", apiKey: "sk-ant-real-key-0001" }],
			...extra,
		});
		expect(created.status).toBe(200);
		return (created.body as { id: string }).id;
	};
	const key = async (id: string) =>
		(await call(U1, "GET", `/sigw-keys/${id}`)).body as SigwKeyJson;
	let events = 0;
	/** その sigw キーで、利用者が U1 の API キーを使った呼び出しを1つ足す */
	const use = (sigwKeyId: string, userId: string, costNano: number | null) => {
		events += 1;
		db.rows(
			`INSERT INTO usage_events (id, month, created_at, user_id, sigw_key_id, provider_key_id, owner_id, provider, method, path, status, cost_nano_usd)
			 VALUES (?, ?, ?, ?, ?, 'pk', ?, 'anthropic', 'POST', '/v1/messages', 200, ?)`,
			`event-${events}`,
			MONTH,
			now,
			userId,
			sigwKeyId,
			U1,
			costNano,
		);
	};
	const preview = async () => {
		const response = await call(U1, "GET", `/settlements/${MONTH}`);
		expect(response.status).toBe(200);
		return (response.body as SettlementPreviewJson).detail;
	};
	return { db, env, call, settings, issue, key, use, preview };
}

describe("「Daichoo の精算に含めない」の設定", () => {
	it("発行のときは、送らなければ含める。送れば含めない", async () => {
		const { issue, key } = await setup();
		expect((await key(await issue())).settlementExcluded).toBe(false);
		expect(
			(await key(await issue({ settlementExcluded: true }))).settlementExcluded,
		).toBe(true);
	});

	it("変更で入れたり外したりできる。送らなければ変えない", async () => {
		const { call, settings, issue, key } = await setup();
		const id = await issue();

		const on = await call(U1, "PATCH", `/sigw-keys/${id}`, {
			...settings,
			settlementExcluded: true,
		});
		expect(on.status).toBe(200);
		expect((await key(id)).settlementExcluded).toBe(true);

		// 前の CLI は settlementExcluded を送らない
		const untouched = await call(U1, "PATCH", `/sigw-keys/${id}`, {
			...settings,
			purpose: "名前を変えた",
		});
		expect(untouched.status).toBe(200);
		expect((await key(id)).purpose).toBe("名前を変えた");
		expect((await key(id)).settlementExcluded).toBe(true);

		const off = await call(U1, "PATCH", `/sigw-keys/${id}`, {
			...settings,
			settlementExcluded: false,
		});
		expect(off.status).toBe(200);
		expect((await key(id)).settlementExcluded).toBe(false);
	});

	it("sigw キーを変えられない人は、入れられない", async () => {
		const { call, settings, issue, key } = await setup();
		const id = await issue();
		const refused = await call(U3, "PATCH", `/sigw-keys/${id}`, {
			...settings,
			settlementExcluded: true,
		});
		expect(refused.status).toBe(403);
		expect((await key(id)).settlementExcluded).toBe(false);
	});
});

describe("「Daichoo の精算に含めない」の sigw キーの精算", () => {
	it("含めないキーの使用量は、精算の行に入れず、別に合計する", async () => {
		const { issue, use, preview } = await setup();
		const included = await issue();
		const excluded = await issue({ settlementExcluded: true });
		use(included, U2, 10_000_000_000);
		use(excluded, U2, 4_000_000_000);
		use(excluded, U3, 2_000_000_000);
		// 自分のキーを自分で使った分は、含めないキーでも selfUseNano に数える
		use(included, U1, 1_000_000_000);
		use(excluded, U1, 500_000_000);
		// 含めないキーの、料金が不明な呼び出しは数えない
		use(included, U2, null);
		use(excluded, U2, null);

		const detail = await preview();
		expect(
			detail.lines.map((line) => [line.debtorId, line.costNano, line.yen]),
		).toEqual([[U2, 10_000_000_000, 1500]]);
		expect(detail.excludedNano).toBe(6_000_000_000);
		expect(detail.selfUseNano).toBe(1_500_000_000);
		expect(detail.unpriced).toBe(1);
	});

	it("精算するときの設定で決まる。外すと、その月の分が精算に入る", async () => {
		const { call, settings, issue, use, preview } = await setup();
		const id = await issue({ settlementExcluded: true });
		use(id, U2, 4_000_000_000);
		expect((await preview()).lines).toEqual([]);

		await call(U1, "PATCH", `/sigw-keys/${id}`, {
			...settings,
			settlementExcluded: false,
		});
		const detail = await preview();
		expect(detail.lines.map((line) => line.yen)).toEqual([600]);
		expect(detail.excludedNano).toBe(0);
	});

	it("削除した sigw キーでも、含めない設定は効く", async () => {
		const { call, issue, use, preview } = await setup();
		const id = await issue({ settlementExcluded: true });
		use(id, U2, 4_000_000_000);
		expect((await call(U1, "POST", `/sigw-keys/${id}/delete`)).status).toBe(
			200,
		);
		const detail = await preview();
		expect(detail.lines).toEqual([]);
		expect(detail.excludedNano).toBe(4_000_000_000);
	});

	it("0013 より前に精算した月は、excludedNano を 0 として読む", async () => {
		const { db, env } = await setup();
		db.rows(
			"INSERT INTO settlements (month, usd_jpy, fx_source, lines, settled_at, settled_by) VALUES ('2026-10', 150, 'manual', ?, 0, 'cron')",
			JSON.stringify({ lines: [], unpriced: 0, selfUseNano: 7 }),
		);
		expect((await getSettlement(env.DB, "2026-10"))?.detail).toEqual({
			lines: [],
			unpriced: 0,
			selfUseNano: 7,
			excludedNano: 0,
		});
	});
});
