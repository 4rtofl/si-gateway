/*
 * sigw キーと、sigw キーに登録する API キー(プロバイダキー、provider_keys)。docs/design.md 3.2、3.3
 * - sigw キーは誰でも発行できる。API キーは、sigw キーごとに登録する(sigw_key_providers)。
 *   同じプロバイダに何本でも登録でき、中継のときに選ぶ(src/proxy/pick-key.ts)
 * - API キーは、登録した sigw キーだけのもの。ほかの sigw キーとは共有しない。登録した人が所有者(精算で払った人)になる。
 *   キーそのものは暗号化して保存し、画面には末尾4文字だけ出す
 * - 「Org ユーザーを識別する」(代理専用)は sigw キーの設定。入れると、個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べる。
 *   発行したあとでも入れられるが、外せない(Bobert の Vault のあるワークスペースのキーを、個人トークンで使えるようにしないため)
 * - 「Daichoo の精算に含めない」も sigw キーの設定。入れると、この sigw キーの使用量は精算の合計に入れない(src/settle/run.ts)。
 *   いつでも入れたり外したりできる
 * - sigw キーの変更・無効化・削除と、トークンの表示は、発行した人だけができる(canEditSigwKey)
 * - API キーを足すのは誰でもできる。差し替え・外すのは、そのキーを登録した人と、sigw キーを発行した人ができる(canEditProviderKey)
 * - sigw キーのトークンは、ハッシュのほかに、暗号化したものも保存する。変えられる人は、発行したあとでもトークンを表示できる(revealSigwKeyToken)
 * - 外した・差し替えた API キーは削除する。削除しても行は残し、秘密の値(暗号化したキー、トークンのハッシュ)だけを消す。
 *   sigw キーは、暗号化したトークンも消す。過去の使用量に名前を出すため。削除したキーは、一覧にも出さない
 */

import {
	decryptText,
	encryptText,
	newId,
	newToken,
	sha256Hex,
	TOKEN_PREFIX,
	tokenHint,
} from "../lib/crypto.ts";
import { badRequest, forbidden, notFound } from "../lib/errors.ts";
import {
	isProviderId,
	PROVIDER_IDS,
	PROVIDERS,
	type ProviderId,
} from "../proxy/providers.ts";

/** sigw キーに登録する API キー(プロバイダキー)。登録した人が所有者になる */
export interface NewApiKey {
	provider: string;
	apiKey: string;
	/**
	 * 前の CLI・API が送る、API キーごとの代理専用。0011 から sigw キーの設定になったので、true なら断る
	 * (黙って無視すると、Bobert の Vault のあるワークスペースのキーを、個人トークンで使えるようにしてしまう)
	 */
	delegatedOnly?: boolean;
}

interface ValidApiKey {
	provider: ProviderId;
	apiKey: string;
}

/** API キーごとの代理専用を送ってきたときのエラー */
export const MOVED_DELEGATED_ONLY_MESSAGE =
	"代理専用は、API キーごとではなく、sigw キーの設定(Org ユーザーを識別する)になりました。CLI は sigw update で最新の版にしてください";

function validateApiKey(input: NewApiKey): ValidApiKey {
	if (input.delegatedOnly === true) {
		throw badRequest(MOVED_DELEGATED_ONLY_MESSAGE);
	}
	if (!isProviderId(input.provider)) {
		throw badRequest(`プロバイダ ${input.provider} には対応していません`);
	}
	const apiKey = input.apiKey.trim();
	if (apiKey.length < 8 || /\s/.test(apiKey)) {
		throw badRequest("API キーの形が正しくありません");
	}
	return { provider: input.provider, apiKey };
}

/**
 * プロバイダキーの行を足す文と、その ID。名前(label)は sigw キーの目的にする。画面には出さない
 */
async function insertProviderKey(
	db: D1Database,
	encryptionSecret: string,
	input: ValidApiKey & { ownerId: string; label: string },
	now: number,
): Promise<{ id: string; statement: D1PreparedStatement }> {
	const id = newId();
	const statement = db
		.prepare(
			"INSERT INTO provider_keys (id, owner_id, provider, label, encrypted_key, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			id,
			input.ownerId,
			input.provider,
			input.label.slice(0, 60),
			await encryptText(encryptionSecret, input.apiKey),
			`…${input.apiKey.slice(-4)}`,
			now,
		);
	return { id, statement };
}

/**
 * どの(削除していない)sigw キーにも結び付いていないプロバイダキーを削除する文。ids のうち、当てはまるものだけを消す。
 * 外したり差し替えたりしたあとに、同じバッチの最後に流す。
 * - 無効にして deleted_at を入れる。一覧にも出さず、中継でも使わない
 * - 暗号化したキーは、Managed Agents のセッションが動いていなければ、すぐ消す(空の文字列にする)。
 *   動いていれば残し、セッションが終わってから Cron が消す(purgeDeletedProviderKeys)。
 *   Cron がこのキーで、セッションの使用量を読むため(docs/design.md 3.3、5.3)
 * - 0009 より前に作った、2つ以上の sigw キーに結び付いたキーは、ほかの sigw キーに結び付いているあいだは消さない
 */
function deleteUnlinkedProviderKeys(
	db: D1Database,
	ids: string[],
	now: number,
): D1PreparedStatement[] {
	if (ids.length === 0) {
		return [];
	}
	return [
		db
			.prepare(
				`UPDATE provider_keys SET deleted_at = ?, disabled_at = COALESCE(disabled_at, ?),
					encrypted_key = CASE
						WHEN EXISTS (SELECT 1 FROM agent_sessions a WHERE a.provider_key_id = provider_keys.id AND a.ended_at IS NULL)
						THEN encrypted_key ELSE '' END
				 WHERE id IN (${ids.map(() => "?").join(", ")}) AND deleted_at IS NULL
					AND NOT EXISTS (
						SELECT 1 FROM sigw_key_providers l JOIN sigw_keys s ON s.id = l.sigw_key_id
						WHERE l.provider_key_id = provider_keys.id AND s.deleted_at IS NULL
					)`,
			)
			.bind(now, now, ...ids),
	];
}

/**
 * 削除したプロバイダキーのうち、暗号化したキーが残っていて、動いているセッションがなくなったものから、キーを消す。
 * Managed Agents のセッションを読む Cron(5分ごと)が、読み終えたあとに呼ぶ。消した数を返す
 */
export async function purgeDeletedProviderKeys(
	db: D1Database,
): Promise<number> {
	const result = await db
		.prepare(
			`UPDATE provider_keys SET encrypted_key = ''
			 WHERE deleted_at IS NOT NULL AND encrypted_key <> ''
				AND NOT EXISTS (SELECT 1 FROM agent_sessions a WHERE a.provider_key_id = provider_keys.id AND a.ended_at IS NULL)`,
		)
		.run();
	return result.meta.changes ?? 0;
}

/**
 * sigw キーに登録した API キー(プロバイダキー)。同じプロバイダに何本でも登録できる。
 * API キーは、登録した sigw キーだけのもの(docs/design.md 3.2)
 */
export interface LinkedProviderKey {
	id: string;
	provider: ProviderId;
	/** 末尾4文字 */
	keyLast4: string;
	/** 登録した人。精算では、この人が払った人になる */
	ownerId: string;
	ownerName: string;
	/** プロバイダキーが無効。このプロバイダだけ呼べない(0009 より前に無効にしたキーだけ) */
	disabled: boolean;
	/** 登録した時刻 */
	linkedAt: number;
}

export interface SigwKey {
	id: string;
	/** プロバイダの並び(PROVIDER_IDS)の順。同じプロバイダの中では、登録した順 */
	providerKeys: LinkedProviderKey[];
	createdBy: string;
	createdByName: string;
	purpose: string;
	tokenHint: string;
	allowedModels: string[] | null;
	monthlyLimitNano: number | null;
	expiresAt: number | null;
	createdAt: number;
	revokedAt: number | null;
	/** 削除した時刻。削除したキーは、使用量に名前を出すときにだけ返す(listSigwKeys の includeDeleted) */
	deletedAt: number | null;
	/** Org ユーザーを識別する(代理専用)。個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べる */
	delegatedOnly: boolean;
	/** Daichoo の精算に含めない。この sigw キーの使用量は、精算の合計に入れず、台帳にも書かない */
	settlementExcluded: boolean;
	/** トークンを表示できるか。0012 より前に発行したキーは、ハッシュしか残っていないので false */
	tokenRevealable: boolean;
}

interface SigwKeyRow {
	id: string;
	created_by: string;
	created_by_name: string;
	purpose: string;
	token_hint: string;
	allowed_models: string | null;
	monthly_limit_nano_usd: number | null;
	expires_at: number | null;
	created_at: number;
	revoked_at: number | null;
	deleted_at: number | null;
	delegated_only: number;
	settlement_excluded: number;
	has_token: number;
}

interface LinkRow {
	sigw_key_id: string;
	provider_key_id: string;
	provider: ProviderId;
	key_hint: string;
	owner_id: string;
	owner_name: string;
	disabled_at: number | null;
	linked_at: number;
}

const SIGW_KEY_SELECT = `SELECT s.id, s.created_by, c.name AS created_by_name, s.purpose, s.token_hint, s.allowed_models,
	s.monthly_limit_nano_usd, s.expires_at, s.created_at, s.revoked_at, s.deleted_at, s.delegated_only,
	s.settlement_excluded, s.encrypted_token IS NOT NULL AS has_token
	FROM sigw_keys s
	JOIN users c ON c.id = s.created_by`;

const LINK_SELECT = `SELECT l.sigw_key_id, l.provider_key_id, l.provider, p.key_hint, p.owner_id, o.name AS owner_name,
	p.disabled_at, p.created_at AS linked_at
	FROM sigw_key_providers l
	JOIN provider_keys p ON p.id = l.provider_key_id
	JOIN users o ON o.id = p.owner_id
	WHERE p.deleted_at IS NULL`;

/** 登録した順。同じ時刻なら、行を足した順 */
const LINK_ORDER = "ORDER BY l.created_at, l.rowid";

function toLinked(row: LinkRow): LinkedProviderKey {
	return {
		id: row.provider_key_id,
		provider: row.provider,
		keyLast4: row.key_hint.replace(/^…/, ""),
		ownerId: row.owner_id,
		ownerName: row.owner_name,
		disabled: row.disabled_at !== null,
		linkedAt: row.linked_at,
	};
}

function toSigwKeys(rows: SigwKeyRow[], links: LinkRow[]): SigwKey[] {
	const byKey = new Map<string, LinkedProviderKey[]>();
	for (const link of links) {
		const list = byKey.get(link.sigw_key_id) ?? [];
		list.push(toLinked(link));
		byKey.set(link.sigw_key_id, list);
	}
	const order = (provider: ProviderId) => PROVIDER_IDS.indexOf(provider);
	return rows.map((row) => ({
		id: row.id,
		providerKeys: (byKey.get(row.id) ?? []).sort(
			(a, b) => order(a.provider) - order(b.provider),
		),
		createdBy: row.created_by,
		createdByName: row.created_by_name,
		purpose: row.purpose,
		tokenHint: row.token_hint,
		allowedModels: parseModels(row.allowed_models),
		monthlyLimitNano: row.monthly_limit_nano_usd,
		expiresAt: row.expires_at,
		createdAt: row.created_at,
		revokedAt: row.revoked_at,
		deletedAt: row.deleted_at,
		delegatedOnly: row.delegated_only === 1,
		settlementExcluded: row.settlement_excluded === 1,
		tokenRevealable: row.has_token === 1,
	}));
}

export function parseModels(json: string | null): string[] | null {
	if (json === null) {
		return null;
	}
	try {
		const value = JSON.parse(json) as unknown;
		return Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string")
			: null;
	} catch {
		return null;
	}
}

/** sigw キーの一覧。includeDeleted なら、削除したキーも返す(使用量に名前を出すため) */
export async function listSigwKeys(
	db: D1Database,
	options: { includeDeleted?: boolean } = {},
): Promise<SigwKey[]> {
	const [keys, links] = await db.batch([
		db.prepare(
			`${SIGW_KEY_SELECT} ${options.includeDeleted ? "" : "WHERE s.deleted_at IS NULL"}
			 ORDER BY s.deleted_at IS NOT NULL, s.revoked_at IS NOT NULL, s.created_at DESC`,
		),
		db.prepare(`${LINK_SELECT} ${LINK_ORDER}`),
	]);
	return toSigwKeys(
		(keys?.results ?? []) as SigwKeyRow[],
		(links?.results ?? []) as LinkRow[],
	);
}

/** 削除していない sigw キーを引く */
export async function getSigwKey(
	db: D1Database,
	id: string,
): Promise<SigwKey | null> {
	const [keys, links] = await db.batch([
		db
			.prepare(`${SIGW_KEY_SELECT} WHERE s.id = ? AND s.deleted_at IS NULL`)
			.bind(id),
		db.prepare(`${LINK_SELECT} AND l.sigw_key_id = ? ${LINK_ORDER}`).bind(id),
	]);
	return (
		toSigwKeys(
			(keys?.results ?? []) as SigwKeyRow[],
			(links?.results ?? []) as LinkRow[],
		)[0] ?? null
	);
}

export interface SigwKeySettings {
	purpose: string;
	allowedModels: string[] | null;
	monthlyLimitNano: number | null;
	expiresAt: number | null;
	/** Org ユーザーを識別する。undefined なら変えない(発行では入れない)。一度入れたら false にはできない */
	delegatedOnly?: boolean;
	/** Daichoo の精算に含めない。undefined なら変えない(発行では入れない) */
	settlementExcluded?: boolean;
}

function validateSettings(settings: SigwKeySettings): SigwKeySettings {
	const purpose = settings.purpose.trim();
	if (purpose === "") {
		throw badRequest("目的を入れてください");
	}
	if (purpose.length > 80) {
		throw badRequest("目的は80文字までにしてください");
	}
	if (
		settings.monthlyLimitNano !== null &&
		(!Number.isSafeInteger(settings.monthlyLimitNano) ||
			settings.monthlyLimitNano <= 0)
	) {
		throw badRequest("月の上限額は0より大きい金額にしてください");
	}
	if (settings.allowedModels && settings.allowedModels.length > 50) {
		throw badRequest("モデルの制限は50個までにしてください");
	}
	return { ...settings, purpose };
}

function providerLabel(provider: ProviderId): string {
	return PROVIDERS[provider]?.label ?? provider;
}

/** sigw_key_providers に結び付きを足す文 */
function linkStatement(
	db: D1Database,
	sigwKeyId: string,
	provider: ProviderId,
	providerKeyId: string,
	now: number,
): D1PreparedStatement {
	return db
		.prepare(
			"INSERT INTO sigw_key_providers (sigw_key_id, provider, provider_key_id, created_at) VALUES (?, ?, ?, ?)",
		)
		.bind(sigwKeyId, provider, providerKeyId, now);
}

/**
 * sigw キーを発行する。発行したトークン(平文)を返す。
 * トークンは、ハッシュ(中継の認証に使う)と、暗号化したもの(あとで表示するため。revealSigwKeyToken)を保存する。
 * apiKeys は、一緒に登録する API キー。同じプロバイダに2つ以上でもよい。発行した人が、どのキーの所有者にもなる。
 * API では0個でも発行できる(CLI は発行したあとで set-provider で登録する)。Web UI では1つ以上を求める
 */
export async function createSigwKey(
	db: D1Database,
	encryptionSecret: string,
	input: SigwKeySettings & { apiKeys: NewApiKey[]; createdBy: string },
): Promise<{ id: string; token: string }> {
	const settings = validateSettings(input);
	const apiKeys = input.apiKeys.map(validateApiKey);
	const id = newId();
	const token = newToken(TOKEN_PREFIX.sigwKey);
	const now = Date.now();
	const statements: D1PreparedStatement[] = [
		db
			.prepare(
				`INSERT INTO sigw_keys (id, created_by, purpose, token_hash, token_hint, allowed_models,
					monthly_limit_nano_usd, expires_at, created_at, updated_at, delegated_only, encrypted_token,
					settlement_excluded)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				id,
				input.createdBy,
				settings.purpose,
				await sha256Hex(token),
				tokenHint(token),
				settings.allowedModels ? JSON.stringify(settings.allowedModels) : null,
				settings.monthlyLimitNano,
				settings.expiresAt,
				now,
				now,
				settings.delegatedOnly === true ? 1 : 0,
				await encryptText(encryptionSecret, token),
				settings.settlementExcluded === true ? 1 : 0,
			),
	];
	for (const apiKey of apiKeys) {
		const inserted = await insertProviderKey(
			db,
			encryptionSecret,
			{ ...apiKey, ownerId: input.createdBy, label: settings.purpose },
			now,
		);
		statements.push(
			inserted.statement,
			linkStatement(db, id, apiKey.provider, inserted.id, now),
		);
	}
	await db.batch(statements);
	return { id, token };
}

/** sigw キーの設定の変更、無効化、削除、トークンの表示ができる人か。発行した人だけ */
export function canEditSigwKey(
	key: Pick<SigwKey, "createdBy">,
	actorId: string,
): boolean {
	return key.createdBy === actorId;
}

/**
 * sigw キーに登録した API キーを、差し替え・外すことができる人か。そのキーを登録した人と、sigw キーを発行した人。
 * API キーを足すのは誰でもできるので、足しただけで sigw キーやほかの人のキーを変えられないように、canEditSigwKey と分ける
 */
export function canEditProviderKey(
	key: Pick<SigwKey, "createdBy">,
	providerKey: Pick<LinkedProviderKey, "ownerId">,
	actorId: string,
): boolean {
	return key.createdBy === actorId || providerKey.ownerId === actorId;
}

async function requireSigwKey(db: D1Database, id: string): Promise<SigwKey> {
	const key = await getSigwKey(db, id);
	if (!key) {
		throw notFound("sigw キーが見つかりません");
	}
	return key;
}

async function requireEditable(
	db: D1Database,
	id: string,
	actorId: string,
): Promise<SigwKey> {
	const key = await requireSigwKey(db, id);
	if (!canEditSigwKey(key, actorId)) {
		throw forbidden("sigw キーを変えられるのは、発行した人だけです");
	}
	return key;
}

export async function updateSigwKey(
	db: D1Database,
	id: string,
	actorId: string,
	input: SigwKeySettings,
): Promise<void> {
	const key = await requireEditable(db, id, actorId);
	const settings = validateSettings(input);
	// Org ユーザーを識別するは、入れられるが外せない
	if (settings.delegatedOnly === false && key.delegatedOnly) {
		throw badRequest(
			"「Org ユーザーを識別する」は、一度入れたら外せません。個人トークンで使うときは、別の sigw キーを発行してください",
		);
	}
	await db
		.prepare(
			"UPDATE sigw_keys SET purpose = ?, allowed_models = ?, monthly_limit_nano_usd = ?, expires_at = ?, delegated_only = ?, settlement_excluded = ?, updated_at = ? WHERE id = ?",
		)
		.bind(
			settings.purpose,
			settings.allowedModels ? JSON.stringify(settings.allowedModels) : null,
			settings.monthlyLimitNano,
			settings.expiresAt,
			key.delegatedOnly || settings.delegatedOnly === true ? 1 : 0,
			// 送らなかったら(前の CLI など)変えない
			(settings.settlementExcluded ?? key.settlementExcluded) ? 1 : 0,
			Date.now(),
			id,
		)
		.run();
}

/** API キーを足したり変えたりする sigw キーを引く。無効にした sigw キーの API キーは変えられない */
async function requireActive(db: D1Database, id: string): Promise<SigwKey> {
	const key = await requireSigwKey(db, id);
	if (key.revokedAt !== null) {
		throw badRequest("無効にした sigw キーは変えられません");
	}
	return key;
}

function requireProviderKeyEditable(
	key: SigwKey,
	providerKey: LinkedProviderKey,
	actorId: string,
): void {
	if (!canEditProviderKey(key, providerKey, actorId)) {
		throw forbidden(
			"API キーを差し替えたり外したりできるのは、そのキーを登録した人と、sigw キーを発行した人だけです",
		);
	}
}

function touchStatement(
	db: D1Database,
	id: string,
	now: number,
): D1PreparedStatement {
	return db
		.prepare("UPDATE sigw_keys SET updated_at = ? WHERE id = ?")
		.bind(now, id);
}

/** API キーを足す。登録した人が、新しいキーの所有者になる */
async function linkNewKey(
	db: D1Database,
	encryptionSecret: string,
	key: SigwKey,
	actorId: string,
	apiKey: ValidApiKey,
): Promise<void> {
	const now = Date.now();
	const inserted = await insertProviderKey(
		db,
		encryptionSecret,
		{ ...apiKey, ownerId: actorId, label: key.purpose },
		now,
	);
	await db.batch([
		inserted.statement,
		linkStatement(db, key.id, apiKey.provider, inserted.id, now),
		touchStatement(db, key.id, now),
	]);
}

/**
 * previous を新しい API キーに差し替え、前のキーは削除する。結び付きの行はそのまま使うので、登録した順は変わらない
 * (先頭のキーを差し替えても、新しいキーが先頭のままになる)
 */
async function replaceKey(
	db: D1Database,
	encryptionSecret: string,
	key: SigwKey,
	actorId: string,
	previous: LinkedProviderKey,
	apiKey: ValidApiKey,
): Promise<void> {
	const now = Date.now();
	const inserted = await insertProviderKey(
		db,
		encryptionSecret,
		{ ...apiKey, ownerId: actorId, label: key.purpose },
		now,
	);
	await db.batch([
		inserted.statement,
		db
			.prepare(
				"UPDATE sigw_key_providers SET provider_key_id = ? WHERE sigw_key_id = ? AND provider_key_id = ?",
			)
			.bind(inserted.id, key.id, previous.id),
		touchStatement(db, key.id, now),
		...deleteUnlinkedProviderKeys(db, [previous.id], now),
	]);
}

async function unlinkKey(
	db: D1Database,
	id: string,
	providerKeyId: string,
): Promise<void> {
	const now = Date.now();
	await db.batch([
		db
			.prepare(
				"DELETE FROM sigw_key_providers WHERE sigw_key_id = ? AND provider_key_id = ?",
			)
			.bind(id, providerKeyId),
		touchStatement(db, id, now),
		...deleteUnlinkedProviderKeys(db, [providerKeyId], now),
	]);
}

/** プロバイダだけで API キーを指すとき、そのプロバイダのキーを引く。2本以上あれば、どれか決められないので断る */
function onlyKeyOf(
	key: SigwKey,
	provider: ProviderId,
): LinkedProviderKey | undefined {
	const [first, ...rest] = key.providerKeys.filter(
		(item) => item.provider === provider,
	);
	if (rest.length > 0) {
		throw badRequest(
			`${providerLabel(provider)} の API キーが${rest.length + 1}本あります。どのキーかを指定してください(CLI では --api-key <末尾4文字>。古い CLI は sigw update で最新の版にしてください)`,
		);
	}
	return first;
}

function requireLinkedKey(
	key: SigwKey,
	providerKeyId: string,
): LinkedProviderKey {
	const linked = key.providerKeys.find((item) => item.id === providerKeyId);
	if (!linked) {
		throw notFound("API キーが見つかりません");
	}
	return linked;
}

/** sigw キーに API キーを足す。発行した人でなくてもできる。同じプロバイダに何本でも登録できる */
export async function addSigwKeyProviderKey(
	db: D1Database,
	encryptionSecret: string,
	id: string,
	actorId: string,
	input: NewApiKey,
): Promise<void> {
	const key = await requireActive(db, id);
	const apiKey = validateApiKey(input);
	await linkNewKey(db, encryptionSecret, key, actorId, apiKey);
}

/** API キーを1本選んで差し替える。プロバイダは変えられない */
export async function replaceSigwKeyProviderKey(
	db: D1Database,
	encryptionSecret: string,
	id: string,
	actorId: string,
	providerKeyId: string,
	input: Omit<NewApiKey, "provider">,
): Promise<void> {
	const key = await requireActive(db, id);
	const previous = requireLinkedKey(key, providerKeyId);
	requireProviderKeyEditable(key, previous, actorId);
	const apiKey = validateApiKey({ ...input, provider: previous.provider });
	await replaceKey(db, encryptionSecret, key, actorId, previous, apiKey);
}

/** API キーを1本選んで外し、削除する */
export async function removeSigwKeyProviderKey(
	db: D1Database,
	id: string,
	actorId: string,
	providerKeyId: string,
): Promise<void> {
	const key = await requireActive(db, id);
	const current = requireLinkedKey(key, providerKeyId);
	requireProviderKeyEditable(key, current, actorId);
	await unlinkKey(db, id, providerKeyId);
}

/**
 * sigw キーに、そのプロバイダの API キーを登録する。登録済みなら差し替え、前のキーは削除する。
 * 2本以上あれば 400。登録した人が、新しいキーの所有者になる。無効にした sigw キーには登録できない
 */
export async function setSigwKeyProvider(
	db: D1Database,
	encryptionSecret: string,
	id: string,
	actorId: string,
	input: NewApiKey,
): Promise<void> {
	const key = await requireActive(db, id);
	const apiKey = validateApiKey(input);
	const previous = onlyKeyOf(key, apiKey.provider);
	if (previous) {
		requireProviderKeyEditable(key, previous, actorId);
		await replaceKey(db, encryptionSecret, key, actorId, previous, apiKey);
	} else {
		await linkNewKey(db, encryptionSecret, key, actorId, apiKey);
	}
}

/**
 * sigw キーから、そのプロバイダの API キーを外して削除する。登録していなければ何もしない。2本以上あれば 400。
 * 最後の1つも外せる(sigw キーは「API キーが未登録」になる)
 */
export async function removeSigwKeyProvider(
	db: D1Database,
	id: string,
	actorId: string,
	provider: string,
): Promise<void> {
	if (!isProviderId(provider)) {
		throw badRequest(`プロバイダ ${provider} には対応していません`);
	}
	const key = await requireActive(db, id);
	const current = onlyKeyOf(key, provider);
	if (current) {
		requireProviderKeyEditable(key, current, actorId);
		await unlinkKey(db, id, current.id);
	}
}

/**
 * sigw キーのトークン(平文)を返す。見られるのは、sigw キーを変えられる人(canEditSigwKey)だけ。
 * 無効にしたキーでも見られる。削除したキーは、暗号化したトークンも消しているので見られない(404)。
 * 0012 より前に発行したキーは、ハッシュしか残っていないので 400
 */
export async function revealSigwKeyToken(
	db: D1Database,
	encryptionSecret: string,
	id: string,
	actorId: string,
): Promise<string> {
	await requireEditable(db, id, actorId);
	const row = await db
		.prepare(
			"SELECT encrypted_token FROM sigw_keys WHERE id = ? AND deleted_at IS NULL",
		)
		.bind(id)
		.first<{ encrypted_token: string | null }>();
	if (!row) {
		throw notFound("sigw キーが見つかりません");
	}
	if (row.encrypted_token === null) {
		throw badRequest(
			"この sigw キーは、トークンを保存するようになる前に発行したので、表示できません。トークンが分からなくなったときは、新しい sigw キーを発行してください",
		);
	}
	return decryptText(encryptionSecret, row.encrypted_token);
}

export async function revokeSigwKey(
	db: D1Database,
	id: string,
	actorId: string,
): Promise<void> {
	const key = await requireEditable(db, id, actorId);
	if (key.revokedAt !== null) {
		return;
	}
	await db
		.prepare("UPDATE sigw_keys SET revoked_at = ?, updated_at = ? WHERE id = ?")
		.bind(Date.now(), Date.now(), id)
		.run();
}

/**
 * sigw キーを削除する。無効化と同じ人ができる。
 * トークンのハッシュを、どのトークンとも一致しない値(deleted: と ID)にして、無効にする。暗号化したトークンも消す。目的などは残す。
 * 登録した API キーも、外して削除する(動いているセッションがあれば、暗号化したキーは Cron があとで消す)
 */
export async function deleteSigwKey(
	db: D1Database,
	id: string,
	actorId: string,
): Promise<void> {
	const key = await requireEditable(db, id, actorId);
	const now = Date.now();
	await db.batch([
		db
			.prepare(
				`UPDATE sigw_keys SET token_hash = 'deleted:' || id, encrypted_token = NULL, deleted_at = ?, revoked_at = COALESCE(revoked_at, ?), updated_at = ?
				 WHERE id = ? AND deleted_at IS NULL`,
			)
			.bind(now, now, now, id),
		db.prepare("DELETE FROM sigw_key_providers WHERE sigw_key_id = ?").bind(id),
		...deleteUnlinkedProviderKeys(
			db,
			key.providerKeys.map((providerKey) => providerKey.id),
			now,
		),
	]);
}
