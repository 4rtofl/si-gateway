/*
 * 精算の実行。docs/design.md「6. 精算」
 */

import { listUsers } from "../db/users.ts";
import { GitHubAppAuth } from "../github/app-auth.ts";
import { GitHubContents } from "../github/contents.ts";
import { badRequest } from "../lib/errors.ts";
import { defaultFetch, type Fetch } from "../lib/http.ts";
import { isMonth, monthOf } from "../lib/time.ts";
import { repriceUnpriced } from "../pricing/store.ts";
import {
	computeSettlementLines,
	type PairTotal,
	type SettlementLine,
} from "./compute.ts";
import { fetchUsdJpy } from "./fx.ts";
import { appendSettlementLines, ledgerPath } from "./ledger.ts";

export interface SettlementDetail {
	lines: SettlementLine[];
	/** 料金が不明で、精算に入らなかった呼び出しの数 */
	unpriced: number;
	/** 自分のキーを自分で使った分(請求しない) */
	selfUseNano: number;
	/** 「Daichoo の精算に含めない」の sigw キーで、ほかの人のキーを使った分(請求しない) */
	excludedNano: number;
}

export interface Settlement {
	month: string;
	usdJpy: number;
	fxSource: string;
	detail: SettlementDetail;
	ledgerUrl: string | null;
	settledAt: number;
	settledBy: string;
}

export interface SettlementPreview {
	month: string;
	usdJpy: number;
	fxSource: string;
	detail: SettlementDetail;
	totals: PairTotal[];
	settled: Settlement | null;
}

export async function getSettlement(
	db: D1Database,
	month: string,
): Promise<Settlement | null> {
	const row = await db
		.prepare("SELECT * FROM settlements WHERE month = ?")
		.bind(month)
		.first<{
			month: string;
			usd_jpy: number;
			fx_source: string;
			lines: string;
			ledger_url: string | null;
			settled_at: number;
			settled_by: string;
		}>();
	if (!row) {
		return null;
	}
	// 0013 より前に精算した月には excludedNano がない
	const detail = JSON.parse(row.lines) as Omit<
		SettlementDetail,
		"excludedNano"
	> & { excludedNano?: number };
	return {
		month: row.month,
		usdJpy: row.usd_jpy,
		fxSource: row.fx_source,
		detail: { ...detail, excludedNano: detail.excludedNano ?? 0 },
		ledgerUrl: row.ledger_url,
		settledAt: row.settled_at,
		settledBy: row.settled_by,
	};
}

export async function listSettlements(db: D1Database): Promise<Settlement[]> {
	const { results } = await db
		.prepare("SELECT month FROM settlements ORDER BY month DESC LIMIT 24")
		.all<{ month: string }>();
	const settlements: Settlement[] = [];
	for (const row of results) {
		const settlement = await getSettlement(db, row.month);
		if (settlement) settlements.push(settlement);
	}
	return settlements;
}

export async function getFxOverride(
	db: D1Database,
	month: string,
): Promise<number | null> {
	const row = await db
		.prepare("SELECT usd_jpy FROM fx_overrides WHERE month = ?")
		.bind(month)
		.first<{ usd_jpy: number }>();
	return row?.usd_jpy ?? null;
}

/** その月の為替レートを手で決める。null なら、決めたレートを消す */
export async function setFxOverride(
	db: D1Database,
	month: string,
	usdJpy: number | null,
	userId: string,
): Promise<void> {
	if (!isMonth(month)) {
		throw badRequest("月は「2026-11」の形で指定してください");
	}
	if (usdJpy === null) {
		await db
			.prepare("DELETE FROM fx_overrides WHERE month = ?")
			.bind(month)
			.run();
		return;
	}
	if (!(usdJpy > 50 && usdJpy < 500)) {
		throw badRequest(
			"為替レートは 1 USD あたりの円で入れてください(例 154.32)",
		);
	}
	await db
		.prepare(
			`INSERT INTO fx_overrides (month, usd_jpy, set_by, updated_at) VALUES (?1, ?2, ?3, ?4)
			 ON CONFLICT (month) DO UPDATE SET usd_jpy = ?2, set_by = ?3, updated_at = ?4`,
		)
		.bind(month, usdJpy, userId, Date.now())
		.run();
}

/** 利用者と所有者の組ごとの合計。「Daichoo の精算に含めない」の sigw キーの分は、分けて合計する */
interface PairTotalRow extends PairTotal {
	/** 「Daichoo の精算に含めない」の sigw キーの分 */
	excluded: boolean;
}

/**
 * 含めないかどうかは、精算するときの sigw キーの設定で決める。
 * 削除した sigw キーも行は残るので、設定はそのまま効く。sigw キーの行がなければ、含める
 */
async function pairTotals(
	db: D1Database,
	month: string,
): Promise<PairTotalRow[]> {
	const { results } = await db
		.prepare(
			`SELECT e.user_id, e.owner_id, COALESCE(s.settlement_excluded, 0) AS excluded,
				COALESCE(SUM(e.cost_nano_usd), 0) AS cost, COUNT(*) AS requests,
				SUM(e.cost_nano_usd IS NULL) AS unpriced
			 FROM usage_events e LEFT JOIN sigw_keys s ON s.id = e.sigw_key_id
			 WHERE e.month = ? GROUP BY e.user_id, e.owner_id, COALESCE(s.settlement_excluded, 0)`,
		)
		.bind(month)
		.all<{
			user_id: string;
			owner_id: string;
			excluded: number;
			cost: number;
			requests: number;
			unpriced: number;
		}>();
	return results.map((row) => ({
		userId: row.user_id,
		ownerId: row.owner_id,
		costNano: row.cost,
		requests: row.requests,
		unpriced: row.unpriced,
		excluded: row.excluded === 1,
	}));
}

async function resolveRate(
	db: D1Database,
	month: string,
	fetcher: Fetch,
): Promise<{ usdJpy: number; fxSource: string }> {
	const override = await getFxOverride(db, month);
	if (override !== null) {
		return { usdJpy: override, fxSource: "manual" };
	}
	const rate = await fetchUsdJpy(fetcher);
	return { usdJpy: rate.usdJpy, fxSource: rate.source };
}

async function buildDetail(
	db: D1Database,
	month: string,
	usdJpy: number,
): Promise<{ detail: SettlementDetail; totals: PairTotal[] }> {
	const rows = await pairTotals(db, month);
	// 精算に入れるのは、含めないキーでない分だけ
	const totals: PairTotal[] = rows
		.filter((row) => !row.excluded)
		.map(({ excluded: _excluded, ...total }) => total);
	const names = new Map(
		(await listUsers(db)).map((user) => [user.id, user.name]),
	);
	const lines = computeSettlementLines(month, totals, usdJpy, names);
	return {
		totals,
		detail: {
			lines,
			unpriced: totals.reduce((sum, total) => sum + total.unpriced, 0),
			// 含めないキーでも、自分のキーを自分で使った分は、こちらに数える
			selfUseNano: rows
				.filter((row) => row.userId === row.ownerId)
				.reduce((sum, row) => sum + row.costNano, 0),
			excludedNano: rows
				.filter((row) => row.excluded && row.userId !== row.ownerId)
				.reduce((sum, row) => sum + row.costNano, 0),
		},
	};
}

/** 精算のプレビュー。精算済みなら、そのときのレートで計算する */
export async function previewSettlement(
	env: Env,
	month: string,
	fetcher: Fetch = defaultFetch,
): Promise<SettlementPreview> {
	if (!isMonth(month)) {
		throw badRequest("月は「2026-11」の形で指定してください");
	}
	const settled = await getSettlement(env.DB, month);
	const rate = settled
		? { usdJpy: settled.usdJpy, fxSource: settled.fxSource }
		: await resolveRate(env.DB, month, fetcher);
	const { detail, totals } = await buildDetail(env.DB, month, rate.usdJpy);
	return { month, ...rate, detail, totals, settled };
}

/**
 * 精算して、Daichoo の台帳にコミットする。終わっていない月(今月以降)と、精算済みの月は断る。
 * 台帳に同じ id の行があれば足さないので、途中で失敗してやり直しても、二重には書かない。
 */
export async function runSettlement(
	env: Env,
	month: string,
	actor: string,
	fetcher: Fetch = defaultFetch,
	now = Date.now(),
): Promise<Settlement> {
	if (!isMonth(month)) {
		throw badRequest("月は「2026-11」の形で指定してください");
	}
	if (month >= monthOf(now)) {
		throw badRequest(`${month} はまだ終わっていないので、精算できません`);
	}
	const existing = await getSettlement(env.DB, month);
	if (existing) {
		throw badRequest(`${month} は精算済みです`);
	}
	await repriceUnpriced(env.DB);
	const rate = await resolveRate(env.DB, month, fetcher);
	const { detail } = await buildDetail(env.DB, month, rate.usdJpy);

	let ledgerUrl: string | null = null;
	if (detail.lines.length > 0) {
		const auth = new GitHubAppAuth(
			{
				clientId: env.GITHUB_APP_CLIENT_ID,
				privateKey: env.GITHUB_APP_PRIVATE_KEY,
			},
			env.DAICHOO_REPOSITORY,
			fetcher,
		);
		const contents = new GitHubContents(
			{
				repository: env.DAICHOO_REPOSITORY,
				branch: env.DAICHOO_BRANCH,
				token: () => auth.token(),
			},
			fetcher,
		);
		const path = ledgerPath(month);
		await contents.updateFile(
			path,
			`sigw: ${month} の LLM の利用料を記録`,
			(current) =>
				appendSettlementLines(current, month, detail.lines, rate.usdJpy, now),
		);
		ledgerUrl = contents.fileUrl(path);
	}

	const settlement: Settlement = {
		month,
		usdJpy: rate.usdJpy,
		fxSource: rate.fxSource,
		detail,
		ledgerUrl,
		settledAt: now,
		settledBy: actor,
	};
	await env.DB.prepare(
		"INSERT INTO settlements (month, usd_jpy, fx_source, lines, ledger_url, settled_at, settled_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
	)
		.bind(
			month,
			rate.usdJpy,
			rate.fxSource,
			JSON.stringify(detail),
			ledgerUrl,
			now,
			actor,
		)
		.run();
	return settlement;
}
