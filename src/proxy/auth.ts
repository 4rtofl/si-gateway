/*
 * 中継のときの認証。sigw キーと個人トークンから、利用者と、sigw キーに結び付いたプロバイダキーを引く。
 * どのプロバイダキーを使うかは、パスのプロバイダで決める(handler.ts)。同じプロバイダに2本以上あれば、その中から選ぶ(pick-key.ts)。
 * Bobert からの代理の呼び出し(BobertGateway)では、個人トークンの代わりに x-sigw-user の Discord ID で利用者を決める。
 * GitHub Actions からの呼び出しでは、OIDC トークンと取り替えたトークン(sgg_…)で利用者を決める(github.ts)。
 *
 * ストリーミングを速くするため、D1 から読んだ結果を isolate のメモリに置く(stale-while-revalidate)。
 * - 読んでから30秒までは、そのまま使う
 * - 30秒を過ぎたら、手元の値で応答しつつ、裏で読み直す(ctx.waitUntil)
 * - 10分を過ぎた値は使わず、読み直すのを待つ
 * そのため、sigw キーの無効化や削除、API キー(プロバイダキー)の登録・差し替え・外すなどの変更は、
 * 遅くとも「30秒後の次の呼び出しの、さらに次」から効く。
 * 削除したキーは D1 から読まない。削除したプロバイダキーは、動いているセッションのために暗号化したキーが残っていても、
 * deleted_at で除くので、中継には使わない(docs/design.md 3.3)。
 */

import { parseModels } from "../db/keys.ts";
import { decryptText, sha256Hex } from "../lib/crypto.ts";
import { monthOf } from "../lib/time.ts";
import { PROVIDER_IDS, type ProviderId } from "./providers.ts";

export const FRESH_MS = 30_000;
export const MAX_STALE_MS = 10 * 60_000;
/** 見つからなかった結果を覚えておく時間。発行したばかりのキーがすぐ使えるよう短くする */
const NEGATIVE_MS = 5_000;

/** 代理の呼び出しで、利用者の Discord ID を受け取るヘッダー。プロバイダには転送しない */
export const DELEGATED_USER_HEADER = "x-sigw-user";

/**
 * 呼び出しの資格情報。利用者の決め方は3つある。
 * - personalToken: 公開の入口の sgk_….sgu_…
 * - githubToken: 公開の入口の sgk_….sgg_…(GitHub Actions。docs/design.md 4.6)
 * - discordId: BobertGateway の x-sigw-user
 */
export type PublicCredential =
	| { sigwToken: string; personalToken: string }
	| { sigwToken: string; githubToken: string };

export type Credential =
	| PublicCredential
	| { sigwToken: string; discordId: string };

/** Authorization: Bearer か x-api-key の値を、「.」で区切った部分に分ける */
function credentialParts(headers: Headers): string[] {
	const authorization = headers.get("authorization");
	const raw =
		authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? headers.get("x-api-key");
	return raw ? raw.trim().split(".") : [];
}

/**
 * ヘッダーから「sgk_….sgu_…」か「sgk_….sgg_…」を取り出す。Authorization: Bearer と x-api-key の両方を見る。
 * 両方が付いていたら、個人トークンを使う
 */
export function parseCredential(headers: Headers): PublicCredential | null {
	let sigwToken: string | null = null;
	let personalToken: string | null = null;
	let githubToken: string | null = null;
	for (const part of credentialParts(headers)) {
		if (part.startsWith("sgk_")) sigwToken = part;
		else if (part.startsWith("sgu_")) personalToken = part;
		else if (part.startsWith("sgg_")) githubToken = part;
	}
	if (!sigwToken) {
		return null;
	}
	if (personalToken) {
		return { sigwToken, personalToken };
	}
	return githubToken ? { sigwToken, githubToken } : null;
}

/**
 * 代理の呼び出し(BobertGateway)のヘッダーから、sigw キーを取り出す。
 * 個人トークンは使わないので、sgk_… のほかの部分は見ない
 */
export function parseDelegatedSigwToken(headers: Headers): string | null {
	return (
		credentialParts(headers).find((part) => part.startsWith("sgk_")) ?? null
	);
}

/** x-sigw-user から Discord ID を取り出す。Discord の ID(数字だけ)の形でなければ null */
export function parseDelegatedUser(headers: Headers): string | null {
	const value = headers.get(DELEGATED_USER_HEADER)?.trim();
	return value && /^\d{1,32}$/.test(value) ? value : null;
}

/** sigw キーに結び付いた、1つのプロバイダのプロバイダキー */
export interface ProviderKeyInfo {
	providerKeyId: string;
	ownerId: string;
	/** 復号したプロバイダキー */
	apiKey: string;
	/** プロバイダキーが無効。このプロバイダの呼び出しだけを断る */
	disabled: boolean;
}

export interface KeyInfo {
	sigwKeyId: string;
	purpose: string;
	/** プロバイダごとのプロバイダキー(登録した順)。結び付いていないプロバイダはない */
	providers: Partial<Record<ProviderId, ProviderKeyInfo[]>>;
	allowedModels: string[] | null;
	monthlyLimitNano: number | null;
	expiresAt: number | null;
	/** sigw キーが無効になっている */
	revoked: boolean;
	/** Org ユーザーを識別する(代理専用)。個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べる */
	delegatedOnly: boolean;
}

interface Entry<T> {
	value: T;
	fetchedAt: number;
	refreshing: boolean;
}

const keyCache = new Map<string, Entry<KeyInfo | null>>();
const userCache = new Map<string, Entry<string | null>>();
const spendCache = new Map<string, Entry<number>>();

export function clearAuthCache(): void {
	keyCache.clear();
	userCache.clear();
	spendCache.clear();
}

function usable<T>(
	entry: Entry<T> | undefined,
	now: number,
): entry is Entry<T> {
	if (!entry) {
		return false;
	}
	const limit = entry.value === null ? NEGATIVE_MS : MAX_STALE_MS;
	return now - entry.fetchedAt < limit;
}

function stale<T>(entry: Entry<T>, now: number): boolean {
	return now - entry.fetchedAt >= FRESH_MS && !entry.refreshing;
}

export interface Resolved {
	key: KeyInfo | null;
	userId: string | null;
	/** sigw キーの今月の使用額(nano USD) */
	monthSpendNano: number;
	month: string;
}

interface LoadResult {
	key: KeyInfo | null;
	userId: string | null;
	spend: number;
}

interface KeyRow {
	id: string;
	purpose: string;
	allowed_models: string | null;
	monthly_limit_nano_usd: number | null;
	expires_at: number | null;
	revoked_at: number | null;
	delegated_only: number;
}

interface LinkRow {
	provider: ProviderId;
	provider_key_id: string;
	owner_id: string;
	encrypted_key: string;
	disabled_at: number | null;
}

const KEY_SQL =
	"SELECT id, purpose, allowed_models, monthly_limit_nano_usd, expires_at, revoked_at, delegated_only FROM sigw_keys WHERE token_hash = ? AND deleted_at IS NULL";

const LINKS_SQL = `SELECT l.provider, l.provider_key_id, p.owner_id, p.encrypted_key, p.disabled_at
	FROM sigw_key_providers l JOIN provider_keys p ON p.id = l.provider_key_id
	WHERE l.sigw_key_id = (SELECT id FROM sigw_keys WHERE token_hash = ?) AND p.deleted_at IS NULL
	ORDER BY l.created_at, l.rowid`;

/**
 * 利用者の引き方。個人トークンのハッシュか、GitHub のトークンのハッシュか、Discord ID か。
 * GitHub のトークンは、取り替えたときの sigw キーでだけ使える
 */
type UserLookup =
	| { hash: string }
	| { githubHash: string; sigwHash: string }
	| { id: string };

function userCacheKey(lookup: UserLookup): string {
	if ("hash" in lookup) return `hash:${lookup.hash}`;
	if ("githubHash" in lookup)
		return `github:${lookup.sigwHash}:${lookup.githubHash}`;
	return `id:${lookup.id}`;
}

function userStatement(
	db: D1DatabaseSession,
	lookup: UserLookup,
	now: number,
): D1PreparedStatement {
	if ("hash" in lookup) {
		return db
			.prepare("SELECT user_id AS id FROM personal_tokens WHERE token_hash = ?")
			.bind(lookup.hash);
	}
	if ("githubHash" in lookup) {
		return db
			.prepare(
				`SELECT user_id AS id FROM github_tokens
				 WHERE token_hash = ? AND expires_at > ?
					AND sigw_key_id = (SELECT id FROM sigw_keys WHERE token_hash = ?)`,
			)
			.bind(lookup.githubHash, now, lookup.sigwHash);
	}
	return db.prepare("SELECT id FROM users WHERE id = ?").bind(lookup.id);
}

/** D1 から、sigw キー・利用者・今月の使用額を1回の往復で読む */
async function load(
	env: Env,
	sigwHash: string,
	lookup: UserLookup,
	month: string,
	now: number,
): Promise<LoadResult> {
	// 読み取りだけなので、最寄りのレプリカから読んでよい
	const db = env.DB.withSession("first-unconstrained");
	const [keyResult, linkResult, userResult, spendResult] = await db.batch([
		db.prepare(KEY_SQL).bind(sigwHash),
		db.prepare(LINKS_SQL).bind(sigwHash),
		userStatement(db, lookup, now),
		db
			.prepare(
				`SELECT COALESCE(SUM(cost_nano_usd), 0) AS cost FROM usage_events
				 WHERE sigw_key_id = (SELECT id FROM sigw_keys WHERE token_hash = ?) AND month = ?`,
			)
			.bind(sigwHash, month),
	]);
	const row = (keyResult?.results[0] as KeyRow | undefined) ?? null;
	const links = (linkResult?.results ?? []) as LinkRow[];
	const user = (userResult?.results[0] as { id: string } | undefined) ?? null;
	const spend =
		(spendResult?.results[0] as { cost: number } | undefined)?.cost ?? 0;
	let key: KeyInfo | null = null;
	if (row) {
		const providers: Partial<Record<ProviderId, ProviderKeyInfo[]>> = {};
		for (const link of links) {
			const list = providers[link.provider] ?? [];
			providers[link.provider] = list;
			list.push({
				providerKeyId: link.provider_key_id,
				ownerId: link.owner_id,
				apiKey: await decryptText(
					env.KEY_ENCRYPTION_SECRET,
					link.encrypted_key,
				),
				disabled: link.disabled_at !== null,
			});
		}
		key = {
			sigwKeyId: row.id,
			purpose: row.purpose,
			providers,
			allowedModels: parseModels(row.allowed_models),
			monthlyLimitNano: row.monthly_limit_nano_usd,
			expiresAt: row.expires_at,
			revoked: row.revoked_at !== null,
			delegatedOnly: row.delegated_only === 1,
		};
	}
	return { key, userId: user?.id ?? null, spend };
}

function store(
	sigwHash: string,
	userKey: string,
	month: string,
	result: LoadResult,
	now: number,
): void {
	keyCache.set(sigwHash, {
		value: result.key,
		fetchedAt: now,
		refreshing: false,
	});
	userCache.set(userKey, {
		value: result.userId,
		fetchedAt: now,
		refreshing: false,
	});
	if (result.key) {
		spendCache.set(`${result.key.sigwKeyId}:${month}`, {
			value: result.spend,
			fetchedAt: now,
			refreshing: false,
		});
	}
}

/** 資格情報から、キーと利用者と今月の使用額を引く */
export async function resolveCredential(
	env: Env,
	ctx: ExecutionContext,
	credential: Credential,
	now = Date.now(),
): Promise<Resolved> {
	const sigwHash = await sha256Hex(credential.sigwToken);
	const user: UserLookup =
		"personalToken" in credential
			? { hash: await sha256Hex(credential.personalToken) }
			: "githubToken" in credential
				? { githubHash: await sha256Hex(credential.githubToken), sigwHash }
				: { id: credential.discordId };
	const userKey = userCacheKey(user);
	const month = monthOf(now);
	const keyEntry = keyCache.get(sigwHash);
	const userEntry = userCache.get(userKey);
	const spendEntry = keyEntry?.value
		? spendCache.get(`${keyEntry.value.sigwKeyId}:${month}`)
		: undefined;

	if (
		usable(keyEntry, now) &&
		usable(userEntry, now) &&
		(keyEntry.value === null || usable(spendEntry, now))
	) {
		if (
			stale(keyEntry, now) ||
			stale(userEntry, now) ||
			(spendEntry && stale(spendEntry, now))
		) {
			keyEntry.refreshing = true;
			userEntry.refreshing = true;
			if (spendEntry) spendEntry.refreshing = true;
			ctx.waitUntil(
				load(env, sigwHash, user, month, Date.now())
					.then((result) => store(sigwHash, userKey, month, result, Date.now()))
					.catch((error) => {
						keyEntry.refreshing = false;
						userEntry.refreshing = false;
						if (spendEntry) spendEntry.refreshing = false;
						console.error("認証の情報を読み直せませんでした", error);
					}),
			);
		}
		return {
			key: keyEntry.value,
			userId: userEntry.value,
			monthSpendNano: spendEntry?.value ?? 0,
			month,
		};
	}

	const result = await load(env, sigwHash, user, month, now);
	store(sigwHash, userKey, month, result, now);
	return {
		key: result.key,
		userId: result.userId,
		monthSpendNano: result.spend,
		month,
	};
}

/** 呼び出しの料金を、手元の今月の使用額に足す(上限額の判定を、次に読み直すまでのあいだも正しくするため) */
export function addSpend(
	sigwKeyId: string,
	month: string,
	costNano: number,
): void {
	const entry = spendCache.get(`${sigwKeyId}:${month}`);
	if (entry) {
		entry.value += costNano;
	}
}

/**
 * BobertGateway の GET /sigw/key。sigw キーで呼べるプロバイダの一覧を返す(docs/design.md 4.5)。
 * Bobert が登録するキーを確かめるのに使うので、キャッシュを使わずに D1 から読む。プロバイダキーは復号しない。
 * - invalid_key: sigw キーがない、無効にした、削除した、または有効期限が切れた
 * - not_member: discordId が users にいない(discordId を渡したときだけ)
 * 呼べるプロバイダは、結び付いたプロバイダキーが無効になっていないもの。並びは PROVIDER_IDS の順
 */
export async function lookupSigwKeyProviders(
	env: Env,
	sigwToken: string,
	discordId: string | null,
	now = Date.now(),
): Promise<"invalid_key" | "not_member" | ProviderId[]> {
	const sigwHash = await sha256Hex(sigwToken);
	const db = env.DB.withSession("first-unconstrained");
	const [keyResult, linkResult, userResult] = await db.batch([
		db.prepare(KEY_SQL).bind(sigwHash),
		db.prepare(LINKS_SQL).bind(sigwHash),
		db.prepare("SELECT id FROM users WHERE id = ?").bind(discordId ?? ""),
	]);
	const row = (keyResult?.results[0] as KeyRow | undefined) ?? null;
	if (
		!row ||
		row.revoked_at !== null ||
		(row.expires_at !== null && row.expires_at <= now)
	) {
		return "invalid_key";
	}
	if (discordId !== null && !userResult?.results[0]) {
		return "not_member";
	}
	const usable = new Set(
		((linkResult?.results ?? []) as LinkRow[])
			.filter((link) => link.disabled_at === null)
			.map((link) => link.provider),
	);
	return PROVIDER_IDS.filter((provider) => usable.has(provider));
}
