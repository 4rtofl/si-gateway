/*
 * GitHub Actions からの呼び出し。docs/design.md「4.6 GitHub Actions からの呼び出し」
 * ワークフローは、GitHub の OIDC トークン(audience は sigw)と sigw キーを POST /sigw/github/token に送り、
 * 短い期限の sigw のトークン(sgg_…)を受け取る。そのあとは API キーに sgk_….sgg_… を入れて、公開の入口から呼ぶ。
 *
 * OIDC トークンは GitHub の鍵で署名を確かめ、次のことを確かめる。
 * - 発行者が GitHub Actions(iss)で、audience が sigw(aud)で、期限内(exp、nbf)
 * - リポジトリの持ち主が、この Org(repository_owner_id が vars の GITHUB_OIDC_OWNER_ID)
 * - ワークフローを動かした人(actor_id)が、vars の GITHUB_MEMBERS で sigw のメンバーに結び付いている
 * 取り替えられるのは「Org ユーザーを識別する」(代理専用)の sigw キーだけ。
 */

import { newId, newToken, sha256Hex, TOKEN_PREFIX } from "../lib/crypto.ts";
import { parseDelegatedSigwToken } from "./auth.ts";

/** OIDC トークンを取り替えるパス。公開の入口のどのドメインでも受け付ける */
export const GITHUB_TOKEN_PATH = "/sigw/github/token";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_OIDC_JWKS = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
/** ワークフローが OIDC トークンを取るときの audience */
export const GITHUB_OIDC_AUDIENCE = "sigw";

/** 取り替えたトークンの期限。GitHub のホストのランナーで、ジョブが動ける最長の時間 */
export const GITHUB_TOKEN_TTL_MS = 6 * 3600_000;
/** 時計のずれとして見逃す時間 */
const CLOCK_SKEW_SEC = 60;
/** GitHub の鍵を覚えておく時間。知らない kid が来たら、1分に1回まで読み直す */
const JWKS_TTL_MS = 3600_000;
const JWKS_RETRY_MS = 60_000;

/** OIDC トークンのうち、sigw が使うクレーム */
export interface GithubClaims {
	actor: string;
	actorId: string;
	repository: string;
	repositoryOwnerId: string;
	runId: string | null;
	workflowRef: string | null;
}

interface Jwk {
	kty: string;
	kid?: string;
	n?: string;
	e?: string;
}

let jwksCache: {
	keys: Map<string, CryptoKey>;
	fetchedAt: number;
} | null = null;

export function clearJwksCache(): void {
	jwksCache = null;
}

async function loadJwks(): Promise<Map<string, CryptoKey>> {
	const response = await fetch(GITHUB_OIDC_JWKS, {
		headers: { accept: "application/json" },
	});
	if (!response.ok) {
		throw new Error(`GitHub の鍵を読めませんでした(${response.status})`);
	}
	const body = (await response.json()) as { keys?: Jwk[] };
	const keys = new Map<string, CryptoKey>();
	for (const jwk of body.keys ?? []) {
		if (jwk.kty !== "RSA" || !jwk.kid || !jwk.n || !jwk.e) continue;
		keys.set(
			jwk.kid,
			await crypto.subtle.importKey(
				"jwk",
				{ kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
				{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
				false,
				["verify"],
			),
		);
	}
	return keys;
}

/** kid の鍵を引く。知らない kid なら、GitHub が鍵を替えたかもしれないので読み直す */
async function jwkFor(kid: string, now: number): Promise<CryptoKey | null> {
	const cached = jwksCache;
	if (cached && now - cached.fetchedAt < JWKS_TTL_MS) {
		const key = cached.keys.get(kid);
		if (key || now - cached.fetchedAt < JWKS_RETRY_MS) {
			return key ?? null;
		}
	}
	const keys = await loadJwks();
	jwksCache = { keys, fetchedAt: now };
	return keys.get(kid) ?? null;
}

function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
	const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function base64UrlJson(text: string): Record<string, unknown> | null {
	try {
		const value = JSON.parse(
			new TextDecoder().decode(base64UrlBytes(text)),
		) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function claimString(value: unknown): string | null {
	if (typeof value === "string" && value !== "") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}

/**
 * GitHub Actions の OIDC トークンの署名と、発行者・audience・期限を確かめる。
 * 正しければクレームを、だめなら理由(画面に出す文)を返す
 */
export async function verifyGithubOidcToken(
	token: string,
	now = Date.now(),
): Promise<GithubClaims | string> {
	const parts = token.split(".");
	if (parts.length !== 3) {
		return "OIDC トークンの形が正しくありません";
	}
	const [headerPart = "", payloadPart = "", signaturePart = ""] = parts;
	const header = base64UrlJson(headerPart);
	const payload = base64UrlJson(payloadPart);
	if (!header || !payload) {
		return "OIDC トークンの形が正しくありません";
	}
	if (header.alg !== "RS256" || typeof header.kid !== "string") {
		return "OIDC トークンの署名の方式に対応していません";
	}
	const key = await jwkFor(header.kid, now);
	if (!key) {
		return "OIDC トークンの署名の鍵が、GitHub の鍵にありません";
	}
	let valid = false;
	try {
		valid = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			key,
			base64UrlBytes(signaturePart),
			new TextEncoder().encode(`${headerPart}.${payloadPart}`),
		);
	} catch {
		valid = false;
	}
	if (!valid) {
		return "OIDC トークンの署名が正しくありません";
	}
	if (payload.iss !== GITHUB_OIDC_ISSUER) {
		return "GitHub Actions の OIDC トークンではありません";
	}
	const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (!audiences.includes(GITHUB_OIDC_AUDIENCE)) {
		return `OIDC トークンの audience を ${GITHUB_OIDC_AUDIENCE} にしてください`;
	}
	const nowSec = now / 1000;
	if (
		typeof payload.exp !== "number" ||
		payload.exp + CLOCK_SKEW_SEC <= nowSec
	) {
		return "OIDC トークンの期限が切れています";
	}
	if (
		typeof payload.nbf === "number" &&
		payload.nbf - CLOCK_SKEW_SEC > nowSec
	) {
		return "OIDC トークンがまだ使えません";
	}
	const actor = claimString(payload.actor);
	const actorId = claimString(payload.actor_id);
	const repository = claimString(payload.repository);
	const repositoryOwnerId = claimString(payload.repository_owner_id);
	if (!actor || !actorId || !repository || !repositoryOwnerId) {
		return "OIDC トークンに actor_id や repository がありません";
	}
	return {
		actor,
		actorId,
		repository,
		repositoryOwnerId,
		runId: claimString(payload.run_id),
		workflowRef: claimString(payload.workflow_ref),
	};
}

/**
 * vars の GITHUB_MEMBERS を読む。「GitHub のユーザー ID=Discord の ID」をカンマで区切って並べる。
 * GitHub のユーザー ID は数字(gh api users/<ユーザー名> --jq .id で分かる)
 */
export function parseGithubMembers(
	value: string | undefined,
): Map<string, string> {
	const members = new Map<string, string>();
	for (const item of (value ?? "").split(",")) {
		const [githubId, discordId] = item.split("=").map((part) => part.trim());
		if (
			githubId &&
			discordId &&
			/^\d+$/.test(githubId) &&
			/^\d+$/.test(discordId)
		) {
			members.set(githubId, discordId);
		}
	}
	return members;
}

function sigwError(status: number, type: string, message: string): Response {
	return Response.json(
		{ error: { type, message: `[sigw] ${message}` } },
		{ status, headers: { "Cache-Control": "no-store" } },
	);
}

interface SigwKeyRow {
	id: string;
	expires_at: number | null;
	revoked_at: number | null;
	delegated_only: number;
}

/**
 * POST /sigw/github/token。sigw キーは x-api-key か Authorization: Bearer で、OIDC トークンは本文の idToken で受け取る。
 * 200 で {"token": "sgg_…", "expiresAt": UNIX ミリ秒, "userId": Discord の ID, "userName": 表示名} を返す
 */
export async function handleGithubToken(
	request: Request,
	env: Env,
	now = Date.now(),
): Promise<Response> {
	if (request.method !== "POST") {
		return sigwError(
			405,
			"invalid_request_error",
			`${GITHUB_TOKEN_PATH} は POST で呼んでください`,
		);
	}
	const sigwToken = parseDelegatedSigwToken(request.headers);
	if (!sigwToken) {
		return sigwError(
			401,
			"authentication_error",
			"x-api-key か Authorization に sigw キー(sgk_…)を入れてください",
		);
	}
	let idToken: string | null = null;
	try {
		const body = (await request.json()) as { idToken?: unknown };
		idToken = typeof body.idToken === "string" ? body.idToken.trim() : null;
	} catch {
		idToken = null;
	}
	if (!idToken || idToken.length > 16_384) {
		return sigwError(
			400,
			"invalid_request_error",
			'本文に {"idToken": GitHub Actions の OIDC トークン} を入れてください',
		);
	}

	const key = await env.DB.prepare(
		"SELECT id, expires_at, revoked_at, delegated_only FROM sigw_keys WHERE token_hash = ? AND deleted_at IS NULL",
	)
		.bind(await sha256Hex(sigwToken))
		.first<SigwKeyRow>();
	if (
		!key ||
		key.revoked_at !== null ||
		(key.expires_at !== null && key.expires_at <= now)
	) {
		return sigwError(401, "authentication_error", "sigw キーが無効です");
	}
	if (key.delegated_only !== 1) {
		return sigwError(
			403,
			"permission_error",
			"この sigw キーは「Org ユーザーを識別する」になっていないので、GitHub Actions からは使えません",
		);
	}

	let claims: GithubClaims | string;
	try {
		claims = await verifyGithubOidcToken(idToken, now);
	} catch (error) {
		console.error("GitHub の OIDC トークンを確かめられませんでした", error);
		return sigwError(
			502,
			"api_error",
			"GitHub の鍵を読めなかったので、OIDC トークンを確かめられませんでした",
		);
	}
	if (typeof claims === "string") {
		return sigwError(401, "authentication_error", claims);
	}
	if (
		!env.GITHUB_OIDC_OWNER_ID ||
		claims.repositoryOwnerId !== env.GITHUB_OIDC_OWNER_ID
	) {
		return sigwError(
			403,
			"permission_error",
			`${claims.repository} は、sigw を使える Org のリポジトリではありません`,
		);
	}
	const userId = parseGithubMembers(env.GITHUB_MEMBERS).get(claims.actorId);
	const user = userId
		? await env.DB.prepare("SELECT id, name FROM users WHERE id = ?")
				.bind(userId)
				.first<{ id: string; name: string }>()
		: null;
	if (!user) {
		return sigwError(
			403,
			"permission_error",
			`GitHub のユーザー ${claims.actor}(ID ${claims.actorId})は、sigw のメンバーに結び付いていません`,
		);
	}

	const token = newToken(TOKEN_PREFIX.github);
	const expiresAt = Math.min(
		now + GITHUB_TOKEN_TTL_MS,
		key.expires_at ?? Number.POSITIVE_INFINITY,
	);
	await env.DB.prepare(
		`INSERT INTO github_tokens (id, token_hash, sigw_key_id, user_id, github_actor, github_actor_id, repository, run_id, workflow_ref, created_at, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			newId(),
			await sha256Hex(token),
			key.id,
			user.id,
			claims.actor,
			claims.actorId,
			claims.repository,
			claims.runId,
			claims.workflowRef,
			now,
			expiresAt,
		)
		.run();
	return Response.json(
		{ token, expiresAt, userId: user.id, userName: user.name },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

/** 期限が切れてから30日たった、取り替えたトークンを消す(毎日の Cron)。消した数を返す */
export async function purgeExpiredGithubTokens(
	db: D1Database,
	now: number,
): Promise<number> {
	const result = await db
		.prepare("DELETE FROM github_tokens WHERE expires_at < ?")
		.bind(now - 30 * 24 * 3600_000)
		.run();
	return result.meta.changes ?? 0;
}
