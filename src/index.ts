/*
 * sigw の Worker の入口。docs/design.md「2. 全体の構成」
 * - /openai/* などのプロバイダのパス: 中継(src/proxy/)
 * - /api/*: JSON API(src/api/)
 * - /auth/*: Discord でのログイン(src/web/auth.ts)
 * - それ以外: Web UI(ui/ をビルドしたもの。Static Assets が返す)
 * PROXY_HOST(si.sigw.4rtofl.org)では中継だけを受け付け、ほかのパスは 404 にする。
 * CLI_HOST(cli.sigw.4rtofl.org)では、CLI のインストールスクリプトだけを配る(src/web/cli-dist.ts)。
 * 名前付きのエントリポイント BobertGateway は、Bobert からの Service Binding だけが呼べる代理の入口(src/proxy/bobert.ts)。
 * /sigw/key は BobertGateway でだけ答え、ここ(公開の入口)では 404 にする。
 * /sigw/github/token は、GitHub Actions の OIDC トークンを sigw のトークン(sgg_…)に取り替える(src/proxy/github.ts)。
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { handleApi } from "./api/router.ts";
import { purgeOldKeyRefs } from "./db/key-refs.ts";
import { purgeDeletedProviderKeys } from "./db/keys.ts";
import { purgeExpiredSessions } from "./db/sessions.ts";
import { jstDayAndHour, monthOf, previousMonth } from "./lib/time.ts";
import { repriceUnpriced, syncLiteLlmPrices } from "./pricing/store.ts";
import { pollAgentSessions } from "./proxy/agent-sessions.ts";
import { handleBobertRequest, SIGW_KEY_PATH } from "./proxy/bobert.ts";
import {
	GITHUB_TOKEN_PATH,
	handleGithubToken,
	purgeExpiredGithubTokens,
} from "./proxy/github.ts";
import { handleProxy, upstreamOrigin } from "./proxy/handler.ts";
import { matchProviderPath, PROVIDERS } from "./proxy/providers.ts";
import { getSettlement, runSettlement } from "./settle/run.ts";
import { finishLogin, logout, startLogin } from "./web/auth.ts";
import { handleCliHost } from "./web/cli-dist.ts";

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		if (env.CLI_HOST && url.hostname === env.CLI_HOST) {
			return handleCliHost(request, env, ctx);
		}
		// sigw キーの問い合わせは BobertGateway だけのもの。公開の入口では、Web UI の画面も返さずに 404 にする
		if (url.pathname === SIGW_KEY_PATH) {
			return Response.json({ error: "見つかりません" }, { status: 404 });
		}
		// GitHub Actions の OIDC トークンの取り替えは、中継と同じく、どのドメインでも受け付ける
		if (url.pathname === GITHUB_TOKEN_PATH) {
			return handleGithubToken(request, env);
		}
		const provider = matchProviderPath(url.pathname);
		if (provider) {
			return handleProxy(
				request,
				env,
				ctx,
				provider.provider,
				provider.upstreamPath,
				url.search,
			);
		}
		if (env.PROXY_HOST && url.hostname === env.PROXY_HOST) {
			return Response.json(
				{
					error: `${env.PROXY_HOST} は LLM の中継だけに使います。/openai、/anthropic、/xai、/openrouter、/typesafe で始まるパスを指定してください`,
				},
				{ status: 404 },
			);
		}
		if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
			return handleApi(request, env, ctx);
		}
		if (url.pathname === "/auth/login" && request.method === "GET") {
			return startLogin(request, env);
		}
		if (url.pathname === "/auth/callback" && request.method === "GET") {
			return finishLogin(request, env);
		}
		if (url.pathname === "/auth/logout" && request.method === "POST") {
			return logout(request, env);
		}
		return env.ASSETS.fetch(request);
	},

	async scheduled(controller, env, ctx): Promise<void> {
		if (controller.cron === AGENT_SESSIONS_CRON) {
			ctx.waitUntil(runAgentSessionsPoll(env, controller.scheduledTime));
			return;
		}
		ctx.waitUntil(runScheduled(env, controller.scheduledTime));
	},
} satisfies ExportedHandler<Env>;

/** Managed Agents のセッションを読む Cron。wrangler.jsonc の triggers.crons と同じ文字列にする */
export const AGENT_SESSIONS_CRON = "*/5 * * * *";

/**
 * 5分ごとに動く。Managed Agents のセッションの使用量を読み、増えた分を記録する(docs/design.md 5.3)。
 * そのあとで、削除したプロバイダキーのうち、セッションが終わったものの暗号化したキーを消す(3.3)
 */
export async function runAgentSessionsPoll(
	env: Env,
	now: number,
): Promise<void> {
	try {
		const counts = await pollAgentSessions(
			env,
			upstreamOrigin(env, PROVIDERS.anthropic),
			now,
		);
		if (counts.recorded + counts.terminated + counts.not_found + counts.error) {
			console.log("Managed Agents のセッションを読みました", counts);
		}
	} catch (error) {
		console.error("Managed Agents のセッションを読めませんでした", error);
	}
	// 削除したプロバイダキーのうち、セッションが終わったものから、暗号化したキーを消す(docs/design.md 3.3)
	try {
		const purged = await purgeDeletedProviderKeys(env.DB);
		if (purged > 0) {
			console.log(
				`削除したプロバイダキー ${purged} 件の、暗号化したキーを消しました`,
			);
		}
	} catch (error) {
		console.error("削除したプロバイダキーを消せませんでした", error);
	}
}

/**
 * Bobert からの代理の呼び出しの入口。Bobert の wrangler.jsonc の
 * services: [{ binding: "SIGW", service: "sigw", entrypoint: "BobertGateway" }] から呼ぶ。
 * 名前付きのエントリポイントは公開のドメインからは届かないので、Service Binding からしか呼べない
 */
export class BobertGateway extends WorkerEntrypoint<Env> {
	override async fetch(request: Request): Promise<Response> {
		return handleBobertRequest(request, this.env, this.ctx);
	}
}

/**
 * 毎日 0:05・3:05・6:05(日本時間)に動く。
 * - 0時台: 価格表を同期し、料金が不明な呼び出しを計算し直す。期限切れのセッションを消す
 * - 毎月1日: 前月がまだ精算されていなければ精算する(失敗したら、3時台と6時台にやり直す)
 */
export async function runScheduled(env: Env, now: number): Promise<void> {
	const { day, hour } = jstDayAndHour(now);
	if (hour === 0) {
		try {
			const synced = await syncLiteLlmPrices(env.DB);
			const repriced = await repriceUnpriced(env.DB);
			console.log(`価格表を同期しました(${synced} 件、再計算 ${repriced} 件)`);
		} catch (error) {
			console.error("価格表を同期できませんでした", error);
		}
		await purgeExpiredSessions(env.DB, now);
		try {
			await purgeExpiredGithubTokens(env.DB, now);
		} catch (error) {
			console.error("期限の切れた GitHub のトークンを消せませんでした", error);
		}
		try {
			await purgeOldKeyRefs(env.DB, now);
		} catch (error) {
			console.error("古い応答の手がかりを消せませんでした", error);
		}
	}
	if (day === 1) {
		const month = previousMonth(monthOf(now));
		if (await getSettlement(env.DB, month)) {
			return;
		}
		try {
			const settlement = await runSettlement(
				env,
				month,
				"cron",
				undefined,
				now,
			);
			console.log(
				`${month} を精算しました(${settlement.detail.lines.length} 行)`,
			);
		} catch (error) {
			console.error(`${month} を精算できませんでした`, error);
		}
	}
}
