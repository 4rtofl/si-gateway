import type {
	SigwKeyApiKeyInput,
	SigwKeyInput,
	SigwKeyJson,
} from "@api/types.ts";
import { type FormEvent, useState } from "react";
import { toDateString } from "@/app/format";
import { useMe } from "@/app/me";
import { useToast } from "@/app/toast";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Checkbox, Form, Input, Switch, Textarea } from "@/components/ui/form";
import { Field } from "./field.tsx";

/** 「Org ユーザーを識別する」のチェックボックスの説明 */
export const DELEGATED_ONLY_DESCRIPTION =
	"個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べます。GitHub Actions では、ワークフローを動かした Org のメンバーが利用者になります。一度入れたら外せません。";

/** 「Daichoo の精算に含めない」のスイッチの説明 */
export const SETTLEMENT_EXCLUDED_DESCRIPTION =
	"この sigw キーの使用量を、月ごとの精算に入れず、Daichoo の台帳にも書きません。使用量の記録と上限額は変わりません。精算するときの設定で決まるので、月の途中で変えると、その月の分がまとめて変わります。";

/** API キーの入力欄(パスワードの形)。名前は、プロバイダの API キーを発行する画面へのリンクにする */
export function ApiKeyInput({
	label,
	keysUrl,
	hint,
	apiKey,
	onChange,
	required,
	placeholder,
}: {
	label: string;
	/** プロバイダの、API キーを発行する画面 */
	keysUrl?: string;
	hint: string;
	placeholder?: string;
	apiKey: string;
	onChange: (apiKey: string) => void;
	required?: boolean;
}) {
	return (
		<Field
			label={label}
			labelHref={keysUrl}
			labelTitle="API キーを発行する画面を開く"
			hint={hint}
		>
			{(id) => (
				<Input
					id={id}
					type="password"
					value={apiKey}
					onChange={(event) => onChange(event.target.value)}
					autoComplete="off"
					showPasswordToggle
					required={required}
					placeholder={placeholder}
				/>
			)}
		</Field>
	);
}

function initialDate(ms: number | null | undefined): Date | null {
	return ms ? new Date(ms) : null;
}

/**
 * sigw キーの発行と変更に使うフォーム。apiKeyMode を渡すと、プロバイダごとに API キーを入れられる。
 * - "issue": 発行のとき。1つ以上入れる
 * - "edit": 一覧の「編集」のとき。入れたプロバイダだけ登録・差し替えする。0個でもよい。外すのは、キーの詳細の画面でする
 *
 * 入れた API キーは input.apiKeys で渡す。apiKeyMode がなければ undefined
 */
export function SigwKeyForm({
	initial,
	apiKeyMode,
	submitLabel,
	onSubmit,
}: {
	initial?: SigwKeyJson;
	apiKeyMode?: "issue" | "edit";
	submitLabel: string;
	onSubmit: (input: SigwKeyInput) => Promise<void>;
}) {
	const { me } = useMe();
	const toast = useToast();
	// プロバイダごとの API キー。空のプロバイダは登録しない
	const [apiKeys, setApiKeys] = useState<Record<string, string>>({});
	// Org ユーザーを識別する。一度入れたら外せないので、入っていたらチェックボックスを変えられなくする
	const [delegatedOnly, setDelegatedOnly] = useState(
		initial?.delegatedOnly ?? false,
	);
	const [settlementExcluded, setSettlementExcluded] = useState(
		initial?.settlementExcluded ?? false,
	);
	const [purpose, setPurpose] = useState(initial?.purpose ?? "");
	const [models, setModels] = useState(
		initial?.allowedModels?.join("\n") ?? "",
	);
	const [limit, setLimit] = useState(
		initial?.monthlyLimitNano ? String(initial.monthlyLimitNano / 1e9) : "",
	);
	const [expires, setExpires] = useState<Date | null>(
		initialDate(initial?.expiresAt),
	);
	const [busy, setBusy] = useState(false);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const entered: SigwKeyApiKeyInput[] = Object.entries(apiKeys)
			.filter(([, apiKey]) => apiKey.trim() !== "")
			.map(([provider, apiKey]) => ({ provider, apiKey: apiKey.trim() }));
		if (apiKeyMode === "issue" && entered.length === 0) {
			toast("API キーを1つ以上入れてください。", "error");
			return;
		}
		setBusy(true);
		try {
			await onSubmit({
				apiKeys: apiKeyMode ? entered : undefined,
				purpose,
				allowedModels: models.split(/[\s,]+/).filter((value) => value !== ""),
				monthlyLimitUsd: limit.trim() === "" ? null : Number(limit),
				expiresOn: expires ? toDateString(expires) : null,
				delegatedOnly,
				settlementExcluded,
			});
		} finally {
			setBusy(false);
		}
	};

	return (
		<Form onSubmit={submit}>
			{apiKeyMode &&
				me.providers.map((provider) => {
					// 編集のときだけ、登録済みのキーを出す
					const registered =
						apiKeyMode === "edit"
							? initial?.providerKeys.find(
									(providerKey) => providerKey.provider === provider.id,
								)
							: undefined;
					return (
						<ApiKeyInput
							key={provider.id}
							label={`${provider.label} の API キー`}
							keysUrl={provider.keysUrl}
							hint={
								registered
									? "空のままなら、今のキーを使い続けます。入れると差し替え、今のキーは削除します。"
									: "空なら、このプロバイダは呼べません。登録したあとは、末尾4文字しか表示しません。"
							}
							placeholder={
								registered
									? `末尾 ${registered.keyLast4}(${registered.ownerName})`
									: undefined
							}
							apiKey={apiKeys[provider.id] ?? ""}
							onChange={(next) =>
								setApiKeys((current) => ({ ...current, [provider.id]: next }))
							}
						/>
					);
				})}
			<Field label="目的">
				{(id) => (
					<Input
						id={id}
						value={purpose}
						onChange={(event) => setPurpose(event.target.value)}
						placeholder="記事要約バッチ"
						maxLength={80}
						required
					/>
				)}
			</Field>
			<Field
				label="使えるモデル"
				hint="空なら制限なし。* は任意の文字列に一致します。"
			>
				{(id) => (
					<Textarea
						id={id}
						value={models}
						onChange={(event) => setModels(event.target.value)}
						placeholder={"claude-sonnet-*\ngpt-5-mini"}
						rows={3}
					/>
				)}
			</Field>
			<Field label="月の上限額(USD)" hint="3人の合計。空なら上限なし。">
				{(id) => (
					<Input
						id={id}
						type="number"
						min="0"
						step="0.01"
						inputMode="decimal"
						value={limit}
						onChange={(event) => setLimit(event.target.value)}
					/>
				)}
			</Field>
			<Field label="有効期限">
				{() => (
					<div className="flex items-center gap-2">
						<DatePicker
							value={expires}
							onChange={setExpires}
							placeholder="期限なし"
							locale="ja-JP"
							minDate={new Date()}
							className="flex-1"
						/>
						{expires && (
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setExpires(null)}
							>
								期限をなくす
							</Button>
						)}
					</div>
				)}
			</Field>
			<Checkbox
				checked={delegatedOnly}
				disabled={initial?.delegatedOnly === true}
				onChange={(event) => setDelegatedOnly(event.target.checked)}
				label="Org ユーザーを識別する"
				description={DELEGATED_ONLY_DESCRIPTION}
			/>
			<Switch
				checked={settlementExcluded}
				onChange={setSettlementExcluded}
				label="Daichoo の精算に含めない"
				description={SETTLEMENT_EXCLUDED_DESCRIPTION}
			/>
			<Button type="submit" isLoading={busy} fullWidth>
				{submitLabel}
			</Button>
		</Form>
	);
}
