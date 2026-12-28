import type { SigwKeyJson } from "@api/types.ts";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "@/app/api";
import { useMe } from "@/app/me";
import { useToast } from "@/app/toast";
import { useData } from "@/app/use-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Sheet,
	SheetBody,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { SecretReveal } from "@/parts/copy";
import { PageHeader, Section } from "@/parts/layout";
import { SigwKeyForm } from "@/parts/sigw-key-form";
import { LimitBar } from "@/parts/usage";

/** sigw キーに登録した API キーを、1行で書く。「Anthropic · 末尾 abcd(あま)、OpenRouter · 末尾 wxyz(…)」 */
export function linkedProviderKeysText(
	key: SigwKeyJson,
	providerLabel: (id: string) => string,
): string {
	return key.providerKeys
		.map(
			(providerKey) =>
				`${providerLabel(providerKey.provider)} · 末尾 ${providerKey.keyLast4}(${providerKey.ownerName})${providerKey.disabled ? "・無効" : ""}`,
		)
		.join("、");
}

export function keyState(key: SigwKeyJson): {
	label: string;
	tone: "success" | "neutral" | "danger";
} {
	if (key.revokedAt !== null) return { label: "無効", tone: "neutral" };
	// 使える API キーが1つもないとき。一部だけが無効なら、ほかのプロバイダは呼べるので「有効」のままにする
	if (key.providerKeys.every((providerKey) => providerKey.disabled))
		return { label: "API キーが未登録", tone: "danger" };
	if (key.expiresAt !== null && key.expiresAt < Date.now())
		return { label: "期限切れ", tone: "danger" };
	return { label: "有効", tone: "success" };
}

function SigwKeySheet({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: () => void;
}) {
	const toast = useToast();
	const [token, setToken] = useState<string | null>(null);
	return (
		<Sheet
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) setToken(null);
			}}
		>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>sigw キーを発行</SheetTitle>
				</SheetHeader>
				<SheetBody>
					{token ? (
						<div className="space-y-4">
							<SecretReveal
								value={token}
								note="このトークンは、キーの詳細で、あとからも表示できます。"
							/>
							<p className="text-sm text-[var(--text-secondary)]">
								API
								キーには「このトークン.個人トークン」を入れます。個人トークンは
								<Link to="/settings" className="underline">
									設定
								</Link>
								にあります。
							</p>
							<Button
								variant="secondary"
								fullWidth
								onClick={() => onOpenChange(false)}
							>
								閉じる
							</Button>
						</div>
					) : (
						<SigwKeyForm
							apiKeyMode="issue"
							submitLabel="発行"
							onSubmit={async (input) => {
								try {
									const result = await api<{ id: string; token: string }>(
										"/sigw-keys",
										{
											method: "POST",
											body: input,
										},
									);
									setToken(result.token);
									onCreated();
								} catch (error) {
									toast(
										error instanceof Error ? error.message : String(error),
										"error",
									);
								}
							}}
						/>
					)}
				</SheetBody>
			</SheetContent>
		</Sheet>
	);
}

/**
 * 一覧から sigw キーを編集するシート。発行のシートと同じ形で、今の値を入れておく。
 * 設定を保存してから、API キーを入れたプロバイダごとに登録・差し替えする。外すのは、キーの詳細の画面でする
 */
function SigwKeyEditSheet({
	target,
	open,
	onOpenChange,
	onSaved,
}: {
	target: SigwKeyJson | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSaved: () => Promise<void>;
}) {
	const toast = useToast();
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>「{target?.purpose}」を編集</SheetTitle>
				</SheetHeader>
				<SheetBody>
					{target && (
						<SigwKeyForm
							// 開くたびに、今の値から始める
							key={`${target.id}:${open}`}
							initial={target}
							apiKeyMode="edit"
							submitLabel="保存"
							onSubmit={async ({ apiKeys, ...settings }) => {
								// 設定を保存できたあとに失敗したら、一覧を読み直して今の状態を出す
								let changed = false;
								try {
									await api(`/sigw-keys/${target.id}`, {
										method: "PATCH",
										body: settings,
									});
									changed = true;
									for (const { provider, ...value } of apiKeys ?? []) {
										await api(`/sigw-keys/${target.id}/providers/${provider}`, {
											method: "PUT",
											body: value,
										});
									}
								} catch (error) {
									toast(
										error instanceof Error ? error.message : String(error),
										"error",
									);
									if (changed) await onSaved();
									return;
								}
								toast("保存しました。反映まで最大30秒かかります。");
								onOpenChange(false);
								await onSaved();
							}}
						/>
					)}
				</SheetBody>
			</SheetContent>
		</Sheet>
	);
}

export function KeysPage() {
	const { me } = useMe();
	const toast = useToast();
	const sigwKeys = useData<SigwKeyJson[]>("/sigw-keys");
	const [sigwOpen, setSigwOpen] = useState(false);
	// 編集するキー。閉じるあいだも中身を出しておくため、開いているかとは分けて持つ
	const [editTarget, setEditTarget] = useState<SigwKeyJson | null>(null);
	const [editOpen, setEditOpen] = useState(false);
	const providerLabel = (id: string) =>
		me.providers.find((provider) => provider.id === id)?.label ?? id;

	// 削除は、無効にしたキーでもできる
	const deleteSigwKey = async (key: SigwKeyJson) => {
		if (
			!window.confirm(`「${key.purpose}」を削除しますか？元には戻せません。`)
		) {
			return;
		}
		try {
			await api(`/sigw-keys/${key.id}/delete`, { method: "POST" });
			toast("削除しました");
			await sigwKeys.reload();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};

	return (
		<>
			<PageHeader title="キー" />
			<Section
				title="sigw キー"
				actions={
					<Button size="sm" onClick={() => setSigwOpen(true)}>
						発行
					</Button>
				}
			>
				{!sigwKeys.data ? (
					<Skeleton className="h-32 w-full" />
				) : sigwKeys.data.length === 0 ? (
					<p className="text-sm text-[var(--text-muted)]">
						sigw キーはまだありません。目的ごとに発行してください。
					</p>
				) : (
					<ul className="divide-y divide-[var(--border)]">
						{sigwKeys.data.map((key) => {
							const state = keyState(key);
							return (
								<li
									key={key.id}
									className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3"
								>
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-2 text-sm">
											<Link
												to={`/keys/${key.id}`}
												className="font-medium hover:underline"
											>
												{key.purpose}
											</Link>
											<Badge tone={state.tone}>{state.label}</Badge>
											{key.delegatedOnly && (
												<Badge title="個人トークンでは呼べず、Bobert と GitHub Actions からだけ呼べます">
													Org ユーザーを識別
												</Badge>
											)}
											{key.settlementExcluded && (
												<Badge title="この sigw キーの使用量は、精算に入れず、Daichoo の台帳にも書きません">
													精算に含めない
												</Badge>
											)}
										</div>
										<p className="text-xs text-[var(--text-muted)]">
											{linkedProviderKeysText(key, providerLabel)}
										</p>
									</div>
									<LimitBar
										spent={key.monthSpendNano}
										limit={key.monthlyLimitNano}
									/>
									{key.editable && (
										<div className="flex items-center gap-2">
											{key.revokedAt === null && (
												<Button
													variant="secondary"
													size="sm"
													onClick={() => {
														setEditTarget(key);
														setEditOpen(true);
													}}
												>
													編集
												</Button>
											)}
											<Button
												variant="destructive"
												size="sm"
												onClick={() => deleteSigwKey(key)}
											>
												削除
											</Button>
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</Section>

			<SigwKeySheet
				open={sigwOpen}
				onOpenChange={setSigwOpen}
				onCreated={() => void sigwKeys.reload()}
			/>
			<SigwKeyEditSheet
				target={editTarget}
				open={editOpen}
				onOpenChange={setEditOpen}
				onSaved={sigwKeys.reload}
			/>
		</>
	);
}
