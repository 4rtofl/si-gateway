/*
 * JSON API の応答の型。Web UI(ui/)と CLI(cli/)からも読み込む。
 * 金額は nano USD(10^-9 USD)の整数、時刻は UNIX ミリ秒。
 */

export type ProviderIdJson =
	| "openai"
	| "anthropic"
	| "xai"
	| "openrouter"
	| "typesafe";

export interface MemberJson {
	id: string;
	name: string;
	avatar: string | null;
}

export interface ProviderJson {
	id: ProviderIdJson;
	label: string;
	clientBasePath: string;
	/** プロバイダの、API キーを発行する画面 */
	keysUrl: string;
}

export interface MeJson {
	user: MemberJson;
	members: MemberJson[];
	providers: ProviderJson[];
	/** LLM を呼び出すときのオリジン(クライアントの base URL に使う) */
	proxyOrigin: string;
	/** CLI のインストールスクリプトを配るオリジン。手元(localhost)では null */
	cliOrigin: string | null;
	/** 今月(日本時間) */
	month: string;
}

/**
 * sigw キーに登録した API キー(プロバイダキー)。同じプロバイダに何本でも登録できる。
 * キーそのものは返さず、末尾4文字だけを返す
 */
export interface LinkedProviderKeyJson {
	/** プロバイダキーの ID */
	id: string;
	provider: ProviderIdJson;
	/** 末尾4文字 */
	keyLast4: string;
	/** 登録した人 */
	ownerId: string;
	ownerName: string;
	/** プロバイダキーが無効。このプロバイダだけ呼べない */
	disabled: boolean;
	/** 登録した時刻 */
	linkedAt: number;
	/** 呼び出した人が、このキーを差し替え・外すことができるか(登録した人と、sigw キーを発行した人) */
	editable: boolean;
}

export interface SigwKeyJson {
	id: string;
	/** 登録した API キー。プロバイダの並び(openai、anthropic、xai、openrouter、typesafe)の順で、同じプロバイダの中では登録した順 */
	providerKeys: LinkedProviderKeyJson[];
	createdBy: string;
	createdByName: string;
	purpose: string;
	tokenHint: string;
	allowedModels: string[] | null;
	monthlyLimitNano: number | null;
	expiresAt: number | null;
	createdAt: number;
	revokedAt: number | null;
	/** 削除した時刻。削除したキーは、GET /sigw-keys?includeDeleted=1 でだけ返す */
	deletedAt: number | null;
	/** Org ユーザーを識別する(代理専用)。個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べる */
	delegatedOnly: boolean;
	/** Daichoo の精算に含めない。この sigw キーの使用量は、精算の合計に入れず、台帳にも書かない */
	settlementExcluded: boolean;
	/** 呼び出した人が、設定の変更・無効化・削除と、トークンの表示をできるか(発行した人だけ)。API キーを足すのは誰でもできる */
	editable: boolean;
	/** トークンを表示できるか(POST /sigw-keys/:id/token)。0012 より前に発行したキーは false */
	tokenRevealable: boolean;
	/** 今月の使用額(全プロバイダの合計) */
	monthSpendNano: number;
	monthRequests: number;
}

/** POST /sigw-keys/:id/token の応答。sigw キーのトークン(平文) */
export interface SigwKeyTokenJson {
	token: string;
}

/** sigw キーに登録する API キー。PUT /sigw-keys/:id/providers/:provider では provider を使わない(パスで決まる) */
export interface SigwKeyApiKeyInput {
	provider?: string;
	apiKey?: string;
	/** 前の形の、API キーごとの代理専用。0011 から sigw キーの設定(SigwKeyInput.delegatedOnly)になったので、true なら 400 で断る */
	delegatedOnly?: boolean;
}

export interface SigwKeyInput {
	/** 発行のときに登録する API キー。同じプロバイダに2つ以上でも、0個でもよい。変更(PATCH)では使わない */
	apiKeys?: SigwKeyApiKeyInput[];
	purpose: string;
	/** 空の配列か null なら制限なし */
	allowedModels: string[] | null;
	/** USD。null なら上限なし */
	monthlyLimitUsd: number | null;
	/** 日本時間の日付(2026-12-31)。null なら期限なし */
	expiresOn: string | null;
	/** Org ユーザーを識別する(代理専用)。送らなければ変えない。一度 true にしたら false にはできない */
	delegatedOnly?: boolean;
	/** Daichoo の精算に含めない。送らなければ変えない(発行では含める) */
	settlementExcluded?: boolean;
}

export interface UsageSummaryJson {
	userId: string | null;
	ownerId: string | null;
	sigwKeyId: string | null;
	provider: string | null;
	model: string | null;
	requests: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	costNano: number;
	unpriced: number;
	errors: number;
}

export interface UsageOverviewJson {
	month: string;
	pairs: UsageSummaryJson[];
	byUser: UsageSummaryJson[];
	byKey: UsageSummaryJson[];
	byModel: UsageSummaryJson[];
	/** 日本時間の日(1〜31)× 利用者 × 所有者ごとの料金 */
	daily: { day: number; userId: string; ownerId: string; costNano: number }[];
}

export interface UsageEventJson {
	id: string;
	createdAt: number;
	userId: string;
	sigwKeyId: string;
	ownerId: string;
	provider: string;
	method: string;
	path: string;
	model: string | null;
	stream: boolean;
	status: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	costNano: number | null;
	costSource: string | null;
	incomplete: boolean;
	ttfbMs: number | null;
	durationMs: number | null;
	error: string | null;
	/** 代理の呼び出し(Bobert から)なら 'bobert'、公開の入口なら null */
	via: string | null;
}

export interface SettlementLineJson {
	id: string;
	payerId: string;
	payerName: string;
	debtorId: string;
	debtorName: string;
	costNano: number;
	yen: number;
}

/** 精算の内訳 */
export interface SettlementDetailJson {
	lines: SettlementLineJson[];
	/** 料金が不明で、精算に入らなかった呼び出しの数 */
	unpriced: number;
	/** 自分のキーを自分で使った分(請求しない) */
	selfUseNano: number;
	/** 「Daichoo の精算に含めない」の sigw キーで、ほかの人のキーを使った分(請求しない) */
	excludedNano: number;
}

export interface SettlementJson {
	month: string;
	usdJpy: number;
	fxSource: string;
	detail: SettlementDetailJson;
	ledgerUrl: string | null;
	settledAt: number;
	settledBy: string;
}

export interface SettlementPreviewJson {
	month: string;
	usdJpy: number;
	fxSource: string;
	detail: SettlementDetailJson;
	settled: SettlementJson | null;
	/** 精算できる月か(終わった月で、まだ精算していない) */
	settleable: boolean;
}

export interface PriceJson {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cacheWrite1h?: number;
	inputAbove200k?: number;
	outputAbove200k?: number;
	cacheReadAbove200k?: number;
	cacheWriteAbove200k?: number;
	webSearch?: number;
	tiers?: Record<string, Partial<PriceJson>>;
}

export interface PriceRowJson {
	provider: string;
	model: string;
	source: "litellm" | "manual";
	price: PriceJson;
	updatedAt: number;
}

/** 単価の入力。100万トークンあたりの USD */
export interface PriceInput {
	provider: string;
	model: string;
	inputPerM: number;
	outputPerM: number;
	cacheReadPerM?: number | null;
	cacheWritePerM?: number | null;
}

/** 個人トークン。トークンそのものは返さず、見分け用の短い文字列(sgu_AbC…xYz)だけを返す */
export interface PersonalTokenJson {
	id: string;
	name: string;
	tokenHint: string;
	createdAt: number;
	/** 名前を変えたか、発行し直した時刻 */
	updatedAt: number;
}

/** POST /api/personal-tokens の本文、PATCH /api/personal-tokens/:id の本文 */
export interface PersonalTokenInput {
	name?: string;
}

export interface CliTokenJson {
	id: string;
	label: string | null;
	createdAt: number;
	lastUsedAt: number | null;
}

/** POST /api/cli-login/start(ログインしなくても呼べる) */
export interface CliLoginStartJson {
	deviceCode: string;
	userCode: string;
	/** ブラウザで開く画面 */
	verificationUrl: string;
	expiresAt: number;
	intervalMs: number;
}

/** POST /api/cli-login/poll(ログインしなくても呼べる) */
export type CliLoginPollJson =
	| { status: "pending" | "denied" | "expired" }
	| { status: "approved"; token: string; userName: string };

/** GET /api/cli-login/:code(Web UI の許可の画面) */
export interface CliLoginJson {
	userCode: string;
	clientName: string;
	status: "pending" | "approved" | "denied";
	expiresAt: number;
}

export interface ApiErrorJson {
	error: string;
}
