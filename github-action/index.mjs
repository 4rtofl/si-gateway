// GitHub Actions の OIDC トークンを、sigw のトークン(sgg_…)に取り替える(action.yml)。
// 依存するパッケージを持たないよう、Node.js の fetch と、ランナーの環境変数とワークフローのコマンドだけを使う。

import { appendFileSync } from "node:fs";

const AUDIENCE = "sigw";

/** 入力を読む。名前の - はそのまま、英字は大文字になる(INPUT_SIGW-KEY) */
function input(name) {
	return (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}

function mask(value) {
	console.log(`::add-mask::${value}`);
}

function fail(message) {
	console.log(`::error::${message}`);
	process.exit(1);
}

function setOutput(name, value) {
	const file = process.env.GITHUB_OUTPUT;
	if (!file) {
		fail("GITHUB_OUTPUT がありません。GitHub Actions の中で動かしてください");
	}
	appendFileSync(file, `${name}=${value}\n`);
}

async function main() {
	const sigwKey = input("sigw-key");
	const url = (input("url") || "https://si.sigw.4rtofl.org").replace(
		/\/+$/,
		"",
	);
	if (!/^sgk_[0-9A-Za-z]+$/.test(sigwKey)) {
		fail("sigw-key に sigw キー(sgk_…)を入れてください");
	}
	mask(sigwKey);

	const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (!requestUrl || !requestToken) {
		fail(
			"OIDC トークンを取れません。ジョブ(かワークフロー)に permissions: id-token: write を入れてください",
		);
	}
	const oidc = await fetch(
		`${requestUrl}&audience=${encodeURIComponent(AUDIENCE)}`,
		{ headers: { authorization: `Bearer ${requestToken}` } },
	);
	if (!oidc.ok) {
		fail(`OIDC トークンを取れませんでした(${oidc.status})`);
	}
	const idToken = (await oidc.json()).value;
	if (typeof idToken !== "string" || idToken === "") {
		fail("OIDC トークンを取れませんでした");
	}
	mask(idToken);

	const response = await fetch(`${url}/sigw/github/token`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${sigwKey}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ idToken }),
	});
	const body = await response.json().catch(() => ({}));
	if (!response.ok) {
		fail(
			body?.error?.message ??
				`sigw のトークンに取り替えられませんでした(${response.status})`,
		);
	}
	const apiKey = `${sigwKey}.${body.token}`;
	mask(body.token);
	mask(apiKey);
	const expiresAt = new Date(body.expiresAt).toISOString();
	setOutput("api-key", apiKey);
	setOutput("expires-at", expiresAt);
	console.log(
		`sigw の利用者は ${body.userName} です。API キーは ${expiresAt} まで使えます`,
	);
}

main().catch((error) =>
	fail(error instanceof Error ? error.message : String(error)),
);
