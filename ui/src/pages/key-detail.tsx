import type {
	LinkedProviderKeyJson,
	ProviderJson,
	SigwKeyJson,
	SigwKeyTokenJson,
	UsageEventJson,
} from "@api/types.ts";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api } from "@/app/api";
import { formatDateTime } from "@/app/format";
import { useMe } from "@/app/me";
import { useToast } from "@/app/toast";
import { useData } from "@/app/use-data";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import {
	Sheet,
	SheetBody,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { SecretReveal } from "@/parts/copy";
import { EventsTable } from "@/parts/events";
import { PageHeader, Section } from "@/parts/layout";
import { ApiKeyInput, SigwKeyForm } from "@/parts/sigw-key-form";
import { LimitBar } from "@/parts/usage";
import { keyState } from "./keys.tsx";

/** API キーを登録するプロバイダ。replaces があれば、そのキーを差し替える */
interface ApiKeyTarget {
	provider: ProviderJson;
	replaces?: LinkedProviderKeyJson;
}

/** sigw キーに、1つのプロバイダの API キーを登録するか、選んだキーを差し替えるシート */
function ApiKeySheet({
	sigwKeyId,
	target,
	onOpenChange,
	onSaved,
}: {
	sigwKeyId: string;
	target: ApiKeyTarget | null;
	onOpenChange: (open: boolean) => void;
	onSaved: () => void;
}) {
	const provider = target?.provider;
	const replaces = target?.replaces;
	const toast = useToast();
	const [apiKey, setApiKey] = useState("");
	const [busy, setBusy] = useState(false);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!provider) return;
		setBusy(true);
		try {
			await api(
				replaces
					? `/sigw-keys/${sigwKeyId}/provider-keys/${replaces.id}`
					: `/sigw-keys/${sigwKeyId}/providers/${provider.id}`,
				{ method: replaces ? "PUT" : "POST", body: { apiKey } },
			);
			toast("登録しました。反映まで最大30秒かかります。");
			setApiKey("");
			onOpenChange(false);
			onSaved();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		} finally {
			setBusy(false);
		}
	};
	return (
		<Sheet
			open={target !== null}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) setApiKey("");
			}}
		>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>
						{provider?.label} の API キー
						{replaces ? `(末尾 ${replaces.keyLast4})を差し替え` : "を登録"}
					</SheetTitle>
				</SheetHeader>
				<SheetBody>
					<Form onSubmit={submit}>
						<ApiKeyInput
							label={`${provider?.label ?? ""} の API キー`}
							keysUrl={provider?.keysUrl}
							hint="登録したあとは、末尾4文字しか表示しません。"
							apiKey={apiKey}
							onChange={setApiKey}
							required
						/>
						<Button type="submit" isLoading={busy} fullWidth>
							{replaces ? "差し替える" : "登録"}
						</Button>
					</Form>
				</SheetBody>
			</SheetContent>
		</Sheet>
	);
}

/**
 * sigw キーのトークン。ふだんは末尾だけを出し、「表示」を押したときにだけ、サーバーからトークンを受け取って出す。
 * 表示できるのは、変えられる人(editable)で、トークンを保存してある(tokenRevealable)キーだけ
 */
function TokenField({ sigwKey }: { sigwKey: SigwKeyJson }) {
	const toast = useToast();
	const [token, setToken] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const reveal = async () => {
		setBusy(true);
		try {
			const result = await api<SigwKeyTokenJson>(
				`/sigw-keys/${sigwKey.id}/token`,
				{ method: "POST" },
			);
			setToken(result.token);
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		} finally {
			setBusy(false);
		}
	};
	if (token !== null) {
		return (
			<div className="space-y-2">
				<SecretReveal
					value={token}
					note="API キーには「このトークン.個人トークン」を入れます。"
				/>
				<Button variant="secondary" size="sm" onClick={() => setToken(null)}>
					隠す
				</Button>
			</div>
		);
	}
	return (
		<div className="flex flex-wrap items-center gap-2">
			<span className="font-mono text-xs">{sigwKey.tokenHint}</span>
			{sigwKey.editable &&
				(sigwKey.tokenRevealable ? (
					<Button
						variant="secondary"
						size="sm"
						isLoading={busy}
						onClick={reveal}
					>
						表示
					</Button>
				) : (
					<span className="text-xs text-[var(--text-muted)]">
						表示できません(トークンを保存するようになる前に発行したキー)
					</span>
				))}
		</div>
	);
}

export function KeyDetailPage() {
	const { id = "" } = useParams();
	const { me } = useMe();
	const toast = useToast();
	const navigate = useNavigate();
	const key = useData<SigwKeyJson>(`/sigw-keys/${id}`);
	// API キーを登録するプロバイダか、差し替えるキー。null ならシートを閉じている
	const [registering, setRegistering] = useState<ApiKeyTarget | null>(null);
	const events = useData<UsageEventJson[]>(
		`/usage/events?key=${id}&month=${me.month}&limit=200`,
	);

	if (key.error) {
		return (
			<Alert tone="danger">
				<AlertDescription>{key.error}</AlertDescription>
			</Alert>
		);
	}
	if (!key.data) {
		return <Skeleton className="h-64 w-full" />;
	}
	const data = key.data;
	const state = keyState(data);
	// 設定を変えられるか(発行した人)は、API が決める。API キーを足すのは誰でもできる
	const editable = data.editable;
	const active = data.revokedAt === null;

	const removeProviderKey = async (
		provider: ProviderJson,
		providerKey: LinkedProviderKeyJson,
		last: boolean,
	) => {
		if (
			!window.confirm(
				`${provider.label} の API キー(末尾 ${providerKey.keyLast4})を外しますか？外したキーは削除され、元には戻せません。${last ? `この sigw キーでは ${provider.label} を呼べなくなります。` : ""}`,
			)
		)
			return;
		try {
			await api(`/sigw-keys/${data.id}/provider-keys/${providerKey.id}`, {
				method: "DELETE",
			});
			toast("外しました。反映まで最大30秒かかります。");
			await key.reload();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};

	const revoke = async () => {
		if (
			!window.confirm(`「${data.purpose}」を無効にしますか？元には戻せません。`)
		)
			return;
		try {
			await api(`/sigw-keys/${data.id}`, { method: "DELETE" });
			toast("無効にしました");
			navigate("/keys");
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};

	// 削除は、無効にしたキーでもできる
	const remove = async () => {
		if (
			!window.confirm(`「${data.purpose}」を削除しますか？元には戻せません。`)
		)
			return;
		try {
			await api(`/sigw-keys/${data.id}/delete`, { method: "POST" });
			toast("削除しました");
			navigate("/keys");
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};

	return (
		<>
			<PageHeader
				title={data.purpose}
				actions={
					editable && (
						<div className="flex items-center gap-2">
							{active && (
								<Button variant="destructive" size="sm" onClick={revoke}>
									無効にする
								</Button>
							)}
							<Button variant="destructive" size="sm" onClick={remove}>
								削除
							</Button>
						</div>
					)
				}
			/>
			<Section>
				<dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
					<div>
						<dt className="text-xs text-[var(--text-muted)]">状態</dt>
						<dd className="mt-1">
							<Badge tone={state.tone}>{state.label}</Badge>
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">トークン</dt>
						<dd className="mt-1">
							<TokenField sigwKey={data} />
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">今月の使用額</dt>
						<dd className="mt-1">
							<LimitBar
								spent={data.monthSpendNano}
								limit={data.monthlyLimitNano}
							/>
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">発行</dt>
						<dd className="mt-1">
							{data.createdByName}、{formatDateTime(data.createdAt)}
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">使えるモデル</dt>
						<dd className="mt-1 font-mono text-xs">
							{data.allowedModels?.join(", ") ?? "制限なし"}
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">呼び出し元</dt>
						<dd className="mt-1">
							{data.delegatedOnly
								? "Bobert と GitHub Actions(Org ユーザーを識別する)"
								: "個人トークンと Bobert"}
						</dd>
					</div>
					<div>
						<dt className="text-xs text-[var(--text-muted)]">Daichoo の精算</dt>
						<dd className="mt-1">
							{data.settlementExcluded ? "含めない" : "含める"}
						</dd>
					</div>
				</dl>
			</Section>
			<Section title="API キー">
				<ul className="divide-y divide-[var(--border)]">
					{me.providers.map((provider) => {
						const providerKeys = data.providerKeys.filter(
							(item) => item.provider === provider.id,
						);
						return (
							<li key={provider.id} className="space-y-2 py-3">
								<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
									<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm">
										<span className="font-medium">{provider.label}</span>
										{providerKeys.length === 0 && (
											<span className="text-xs text-[var(--text-muted)]">
												未登録
											</span>
										)}
										{providerKeys.length > 1 && (
											<span className="text-xs text-[var(--text-muted)]">
												呼び出しごとに無作為に選びます。ファイルなどは、先頭のキーを使います。
											</span>
										)}
									</div>
									{active && (
										<Button
											size="sm"
											onClick={() => setRegistering({ provider })}
										>
											{providerKeys.length === 0 ? "登録" : "追加"}
										</Button>
									)}
								</div>
								{providerKeys.map((providerKey) => (
									<div
										key={providerKey.id}
										className="flex flex-wrap items-center gap-x-4 gap-y-2"
									>
										<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
											<span className="text-xs text-[var(--text-muted)]">
												末尾 {providerKey.keyLast4}({providerKey.ownerName})
											</span>
											{providerKey.disabled && (
												<Badge tone="danger">無効</Badge>
											)}
										</div>
										{providerKey.editable && active && (
											<div className="flex items-center gap-2">
												<Button
													variant="secondary"
													size="sm"
													onClick={() =>
														setRegistering({ provider, replaces: providerKey })
													}
												>
													差し替える
												</Button>
												<Button
													variant="secondary"
													size="sm"
													onClick={() =>
														removeProviderKey(
															provider,
															providerKey,
															providerKeys.length === 1,
														)
													}
												>
													外す
												</Button>
											</div>
										)}
									</div>
								))}
							</li>
						);
					})}
				</ul>
			</Section>
			<ApiKeySheet
				sigwKeyId={data.id}
				target={registering}
				onOpenChange={(open) => {
					if (!open) setRegistering(null);
				}}
				onSaved={() => void key.reload()}
			/>
			{editable && active && (
				<Section title="設定を変える">
					<div className="max-w-md">
						<SigwKeyForm
							initial={data}
							submitLabel="保存"
							onSubmit={async (input) => {
								try {
									await api(`/sigw-keys/${data.id}`, {
										method: "PATCH",
										body: input,
									});
									toast("保存しました。反映まで最大30秒かかります。");
									await key.reload();
								} catch (error) {
									toast(
										error instanceof Error ? error.message : String(error),
										"error",
									);
								}
							}}
						/>
					</div>
				</Section>
			)}
			<Section
				title="今月の呼び出し"
				actions={
					<Link
						to="/keys"
						className="text-sm text-[var(--text-secondary)] hover:underline"
					>
						キーの一覧
					</Link>
				}
			>
				{events.data ? (
					<EventsTable events={events.data} keys={[data]} />
				) : (
					<Skeleton className="h-32 w-full" />
				)}
			</Section>
		</>
	);
}
