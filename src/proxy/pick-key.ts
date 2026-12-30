/*
 * 同じプロバイダに2本以上の API キーがあるとき、呼び出しに使うキーを選ぶ。docs/design.md「4.7 API キーの選び方」
 * 1. 前の応答の続き(previous_response_id など)は、その応答を作ったキーを使う(db/key-refs.ts に記録してある)
 * 2. ほかの呼び出しとつながりのない推論は、呼び出しごとに無作為に選ぶ
 * 3. それ以外は、いつも先頭のキー(いちばん先に登録したもの)を使う。ファイル、コンテナー、Managed Agents のセッションなどは、
 *    作ったキーのアカウント(ワークスペース)にしかなく、別のキーでは見つからないため
 */

import { findKeyByRefs } from "../db/key-refs.ts";
import { sha256Hex } from "../lib/crypto.ts";
import type { ProviderKeyInfo } from "./auth.ts";
import type { ProviderId } from "./providers.ts";

type Json = Record<string, unknown>;

/** 結果をアカウントに残さない推論のパス。ここにないパスは、先頭のキーを使う */
const INFERENCE_PATHS: Readonly<Record<ProviderId, ReadonlySet<string>>> = {
	openai: new Set([
		"/v1/chat/completions",
		"/v1/completions",
		"/v1/responses",
		"/v1/responses/compact",
		"/v1/responses/input_tokens",
		"/v1/embeddings",
		"/v1/moderations",
		"/v1/images/generations",
		"/v1/images/edits",
		"/v1/images/variations",
		"/v1/audio/speech",
		"/v1/audio/transcriptions",
		"/v1/audio/translations",
	]),
	anthropic: new Set(["/v1/messages", "/v1/messages/count_tokens"]),
	xai: new Set([
		"/v1/chat/completions",
		"/v1/completions",
		"/v1/responses",
		"/v1/messages",
		"/v1/embeddings",
		"/v1/images/generations",
		"/v1/images/edits",
		"/v1/tokenize-text",
	]),
	openrouter: new Set([
		"/api/v1/chat/completions",
		"/api/v1/completions",
		"/api/v1/responses",
		"/api/v1/messages",
		"/api/v1/embeddings",
	]),
	typesafe: new Set(["/v1/systemone"]),
};

/** 応答の続きを、作ったキーでしか呼べない Responses API(OpenAI と xAI) */
function isResponsesPath(provider: ProviderId, path: string): boolean {
	return (
		(provider === "openai" || provider === "xai") &&
		(path === "/v1/responses" || path === "/v1/responses/compact")
	);
}

/** コードの実行を内側で使い、コンテナーを作るようになった、Anthropic の Web 検索・取得の最初の版 */
const DYNAMIC_WEB_TOOL_SINCE = 20260209;

/** 続きを探すときに見る手がかりの数。新しいものから見る */
const MAX_REFS = 20;

/** 続きの手がかりが見つからないとき、もう一度探すまでの時間。前の応答の記録が、まだ終わっていないことがあるため */
const RETRY_MS = 300;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** コンテナーを作るサーバー側のツールか */
function createsContainer(tool: unknown): boolean {
	if (!isObject(tool) || typeof tool.type !== "string") {
		return false;
	}
	if (/^(code_execution|code_interpreter|shell)(_|$)/.test(tool.type)) {
		return true;
	}
	const web = tool.type.match(/^web_(?:search|fetch)_(\d{8})$/);
	return web !== null && Number(web[1]) >= DYNAMIC_WEB_TOOL_SINCE;
}

/** 本文が、アカウントにあるもの(ファイル、コンテナー、会話など)を使うか、作るか */
function usesAccountState(path: string, body: Json, bodyText: string): boolean {
	const chat = path.endsWith("/chat/completions");
	return (
		(body.container ?? body.conversation ?? null) !== null ||
		// OpenAI の保存したプロンプト(Completions の prompt は文字列か配列)
		(isObject(body.prompt) && typeof body.prompt.id === "string") ||
		(Array.isArray(body.tools) && body.tools.some(createsContainer)) ||
		// 微調整したモデル
		(typeof body.model === "string" && body.model.startsWith("ft:")) ||
		// あとから ID で読む Chat Completions(OpenAI の store、xAI の deferred)と、前の音声を ID で指す音声の応答
		(chat &&
			(body.store === true ||
				body.deferred === true ||
				(Array.isArray(body.modalities) &&
					body.modalities.includes("audio")))) ||
		// 文章の中に出てきた "file_id" は、引用符がエスケープされるので一致しない
		/"(?:file_id|file_ids|vector_store_ids|collection_ids)"\s*:/.test(bodyText)
	);
}

/** 暗号化した推論などは長いので、ハッシュにして手がかりにする */
async function encryptedRef(value: string): Promise<string> {
	return `enc:${await sha256Hex(value)}`;
}

/** Responses API の入力か出力の項目から、手がかり(ID と、暗号化した中身)を取り出す */
async function itemRefs(item: unknown): Promise<string[]> {
	if (!isObject(item)) {
		return [];
	}
	const refs: string[] = [];
	if (typeof item.id === "string") {
		refs.push(item.id);
	}
	if (typeof item.encrypted_content === "string") {
		refs.push(await encryptedRef(item.encrypted_content));
	}
	return refs;
}

/** キーを選ぶのに使う、リクエストの性質 */
export interface KeyHints {
	/** どのキーで呼んでもよい */
	independent: boolean;
	/** 前の応答の手がかり。新しい順 */
	refs: string[];
}

export async function keyHints(
	provider: ProviderId,
	method: string,
	path: string,
	search: string,
	/** JSON として読んだ本文。読めないか、本文がなければ null */
	body: Json | null,
	/** 本文の文字列。JSON でない本文(音声や画像のファイルなど)なら null */
	bodyText: string | null,
): Promise<KeyHints> {
	// 作った応答を、あとから ID で読む・止める・消す
	const stored =
		provider === "openai" || provider === "xai"
			? path.match(/^\/v1\/responses\/([^/]+)/)?.[1]
			: provider === "openrouter" && path.startsWith("/api/v1/generation")
				? new URLSearchParams(search).get("id")
				: null;
	const inference = INFERENCE_PATHS[provider].has(path);
	if (stored && !(method === "POST" && inference)) {
		return { independent: false, refs: [stored] };
	}
	if (method !== "POST" || !inference) {
		return { independent: false, refs: [] };
	}
	if (body === null) {
		return { independent: bodyText === null, refs: [] };
	}
	const refs: string[] = [];
	if (provider === "openai" || provider === "xai") {
		if (typeof body.previous_response_id === "string") {
			refs.push(body.previous_response_id);
		}
		if (path.startsWith("/v1/responses") && Array.isArray(body.input)) {
			for (const item of body.input.toReversed()) {
				if (refs.length >= MAX_REFS) break;
				refs.push(...(await itemRefs(item)));
			}
		}
	}
	return {
		independent:
			refs.length === 0 && !usesAccountState(path, body, bodyText ?? ""),
		refs,
	};
}

/** keys は、使えるキーを登録した順に並べたもの */
export async function pickProviderKey(
	db: D1Database,
	provider: ProviderId,
	keys: readonly [ProviderKeyInfo, ...ProviderKeyInfo[]],
	hints: KeyHints,
): Promise<ProviderKeyInfo> {
	const first = keys[0];
	if (keys.length === 1) {
		return first;
	}
	if (hints.independent) {
		return keys[Math.floor(Math.random() * keys.length)] ?? first;
	}
	if (hints.refs.length === 0) {
		return first;
	}
	const ids = keys.map((key) => key.providerKeyId);
	let found: string | null = null;
	try {
		found = await findKeyByRefs(db, provider, hints.refs, ids);
		if (found === null) {
			await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
			found = await findKeyByRefs(db, provider, hints.refs, ids);
		}
	} catch (error) {
		console.error("応答の続きの手がかりを探せませんでした", error);
	}
	return keys.find((key) => key.providerKeyId === found) ?? first;
}

/** 応答から、続きの手がかりを集める */
export class RefCollector {
	private id: string | null = null;
	private readonly items: unknown[] = [];
	private readonly withItems: boolean;

	private constructor(withItems: boolean) {
		this.withItems = withItems;
	}

	/** 手がかりを残す呼び出しなら、集めるもの。残さなくてよければ null */
	static for(
		provider: ProviderId,
		method: string,
		path: string,
	): RefCollector | null {
		if (method !== "POST") {
			return null;
		}
		if (isResponsesPath(provider, path)) {
			return new RefCollector(true);
		}
		// OpenRouter は、どの推論も GET /api/v1/generation?id=… で読める
		return provider === "openrouter" && INFERENCE_PATHS.openrouter.has(path)
			? new RefCollector(false)
			: null;
	}

	/** SSE のイベントを JSON として読む必要があるか */
	wants(data: string): boolean {
		return (
			(this.id === null && data.includes('"id"')) ||
			(this.withItems &&
				(data.includes("response.output_item.done") ||
					data.includes("response.completed") ||
					data.includes("response.incomplete")))
		);
	}

	/** SSE のイベントか、JSON の応答の全体 */
	onEvent(event: unknown): void {
		if (!isObject(event)) {
			return;
		}
		// Responses API は response、Anthropic の形(OpenRouter の Messages)は message の中に ID がある
		const target = [event.response, event.message].find(isObject) ?? event;
		if (this.id === null && typeof target.id === "string") {
			this.id = target.id;
		}
		if (this.withItems) {
			if (event.type === "response.output_item.done") {
				this.items.push(event.item);
			}
			if (Array.isArray(target.output)) {
				this.items.push(...target.output);
			}
		}
	}

	async refs(): Promise<string[]> {
		const refs = new Set<string>(this.id === null ? [] : [this.id]);
		for (const item of this.items) {
			for (const ref of await itemRefs(item)) refs.add(ref);
		}
		return [...refs];
	}
}
