import type { CliTokenJson, PersonalTokenJson } from "@api/types.ts";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "@/app/api";
import { formatDateTime } from "@/app/format";
import { useMe } from "@/app/me";
import { useToast } from "@/app/toast";
import { useData } from "@/app/use-data";
import { Button } from "@/components/ui/button";
import { Form, Input } from "@/components/ui/form";
import {
	Sheet,
	SheetBody,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { CodeBlock, SecretReveal } from "@/parts/copy";
import { Field } from "@/parts/field";
import { PageHeader, Section } from "@/parts/layout";

/**
 * 個人トークンを編集するシート。名前を変える、発行し直す、削除するの3つができる。
 * 発行し直したら、新しいトークンをこのシートの中に一度だけ出す
 */
function PersonalTokenSheet({
	target,
	open,
	onOpenChange,
	onChanged,
}: {
	target: PersonalTokenJson | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onChanged: () => Promise<void>;
}) {
	const toast = useToast();
	const [name, setName] = useState("");
	const [token, setToken] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// 開くたびに、今の名前から始め、前に出したトークンは消す
	useEffect(() => {
		if (open && target) {
			setName(target.name);
			setToken(null);
		}
	}, [open, target]);

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		try {
			await action();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		} finally {
			setBusy(false);
		}
	};
	const save = (event: FormEvent) => {
		event.preventDefault();
		if (!target) return;
		void run(async () => {
			await api(`/personal-tokens/${target.id}`, {
				method: "PATCH",
				body: { name },
			});
			toast("保存しました");
			onOpenChange(false);
			await onChanged();
		});
	};
	const rotate = () => {
		if (
			!target ||
			!window.confirm(
				`「${target.name}」を発行し直しますか？今のトークンは使えなくなります。`,
			)
		) {
			return;
		}
		void run(async () => {
			const result = await api<{ token: string }>(
				`/personal-tokens/${target.id}/rotate`,
				{ method: "POST" },
			);
			setToken(result.token);
			await onChanged();
		});
	};
	const remove = () => {
		if (
			!target ||
			!window.confirm(`「${target.name}」を削除しますか？元には戻せません。`)
		) {
			return;
		}
		void run(async () => {
			await api(`/personal-tokens/${target.id}`, { method: "DELETE" });
			toast("削除しました。反映まで最大30秒かかります。");
			onOpenChange(false);
			await onChanged();
		});
	};

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>「{target?.name}」を編集</SheetTitle>
				</SheetHeader>
				<SheetBody>
					{target && (
						<div className="space-y-6">
							<Form onSubmit={save}>
								<Field label="名前">
									{(id) => (
										<Input
											id={id}
											value={name}
											onChange={(event) => setName(event.target.value)}
											maxLength={60}
											required
										/>
									)}
								</Field>
								<Button
									type="submit"
									fullWidth
									disabled={busy || name.trim() === ""}
								>
									保存
								</Button>
							</Form>

							<div className="space-y-2">
								<h3 className="text-sm font-medium">トークン</h3>
								{token ? (
									<SecretReveal
										value={token}
										note="このトークンは今だけ表示します。今までのトークンは、最大30秒で使えなくなります。"
									/>
								) : (
									<p className="font-mono text-xs">{target.tokenHint}</p>
								)}
								<p className="text-xs text-[var(--text-muted)]">
									{formatDateTime(target.createdAt)} に発行
								</p>
								<Button
									variant="secondary"
									fullWidth
									disabled={busy}
									onClick={rotate}
								>
									発行し直す
								</Button>
							</div>

							<Button
								variant="destructive"
								fullWidth
								disabled={busy}
								onClick={remove}
							>
								削除
							</Button>
						</div>
					)}
				</SheetBody>
			</SheetContent>
		</Sheet>
	);
}

function PersonalTokens() {
	const toast = useToast();
	const tokens = useData<PersonalTokenJson[]>("/personal-tokens");
	const [name, setName] = useState("");
	const [token, setToken] = useState<string | null>(null);
	// 編集するトークン。閉じるあいだも中身を出しておくため、開いているかとは分けて持つ
	const [editTarget, setEditTarget] = useState<PersonalTokenJson | null>(null);
	const [editOpen, setEditOpen] = useState(false);
	const create = async (event: FormEvent) => {
		event.preventDefault();
		try {
			const result = await api<{ id: string; token: string }>(
				"/personal-tokens",
				{ method: "POST", body: { name } },
			);
			setToken(result.token);
			setName("");
			await tokens.reload();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};
	return (
		<Section title="個人トークン">
			<p className="mb-3 text-sm text-[var(--text-secondary)]">
				API キーには「sigw
				キー.個人トークン」を入れます。使う場所ごとに発行できます。
			</p>
			<Form
				onSubmit={create}
				className="mb-4 flex flex-wrap items-end gap-3 space-y-0"
			>
				<div className="min-w-48 flex-1">
					<Field label="名前">
						{(id) => (
							<Input
								id={id}
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder="ノート PC の Claude Code"
								maxLength={60}
								required
							/>
						)}
					</Field>
				</div>
				<Button type="submit" size="md" disabled={name.trim() === ""}>
					発行
				</Button>
			</Form>
			{token && (
				<div className="mb-4">
					<SecretReveal value={token} note="このトークンは今だけ表示します。" />
				</div>
			)}
			{!tokens.data ? (
				<Skeleton className="h-12 w-full" />
			) : tokens.data.length === 0 ? (
				<p className="text-sm text-[var(--text-muted)]">
					まだ発行していません。
				</p>
			) : (
				<ul className="divide-y divide-[var(--border)]">
					{tokens.data.map((item) => (
						<li
							key={item.id}
							className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
						>
							<div className="min-w-0">
								<p>{item.name}</p>
								<p className="text-xs text-[var(--text-muted)]">
									<span className="font-mono">{item.tokenHint}</span>
									{"・"}
									{formatDateTime(item.createdAt)} に発行
								</p>
							</div>
							<Button
								variant="secondary"
								size="sm"
								onClick={() => {
									setEditTarget(item);
									setEditOpen(true);
								}}
							>
								編集
							</Button>
						</li>
					))}
				</ul>
			)}
			<PersonalTokenSheet
				target={editTarget}
				open={editOpen}
				onOpenChange={setEditOpen}
				onChanged={tokens.reload}
			/>
		</Section>
	);
}

function CliTokens() {
	const { me } = useMe();
	const toast = useToast();
	const tokens = useData<CliTokenJson[]>("/cli-tokens");
	const [label, setLabel] = useState("");
	const [token, setToken] = useState<string | null>(null);
	const create = async (event: FormEvent) => {
		event.preventDefault();
		try {
			const result = await api<{ token: string }>("/cli-tokens", {
				method: "POST",
				body: { label },
			});
			setToken(result.token);
			setLabel("");
			await tokens.reload();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};
	const remove = async (item: CliTokenJson) => {
		if (!window.confirm(`${item.label ?? "この CLI トークン"} を消しますか？`))
			return;
		try {
			await api(`/cli-tokens/${item.id}`, { method: "DELETE" });
			await tokens.reload();
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		}
	};
	return (
		<Section title="CLI トークン">
			{me.cliOrigin && (
				<div className="mb-4">
					<CodeBlock
						code={`curl -fsSL ${me.cliOrigin}/install.sh | sh\nsigw auth login`}
					/>
				</div>
			)}
			<Form
				onSubmit={create}
				className="mb-4 flex flex-wrap items-end gap-3 space-y-0"
			>
				<div className="min-w-48 flex-1">
					<Field label="名前">
						{(id) => (
							<Input
								id={id}
								value={label}
								onChange={(event) => setLabel(event.target.value)}
								placeholder="ノート PC"
							/>
						)}
					</Field>
				</div>
				<Button type="submit" size="md">
					発行
				</Button>
			</Form>
			{token && (
				<div className="mb-4">
					<SecretReveal
						value={token}
						note="このトークンは今だけ表示します。「sigw auth login --with-token」で入れてください。"
					/>
				</div>
			)}
			{!tokens.data ? (
				<Skeleton className="h-12 w-full" />
			) : tokens.data.length === 0 ? (
				<p className="text-sm text-[var(--text-muted)]">
					CLI トークンはありません。
				</p>
			) : (
				<ul className="divide-y divide-[var(--border)]">
					{tokens.data.map((item) => (
						<li
							key={item.id}
							className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
						>
							<div>
								<p>{item.label ?? "(名前なし)"}</p>
								<p className="text-xs text-[var(--text-muted)]">
									{formatDateTime(item.createdAt)} に発行
									{item.lastUsedAt !== null &&
										`、最後に使ったのは ${formatDateTime(item.lastUsedAt)}`}
								</p>
							</div>
							<Button
								variant="destructive"
								size="sm"
								onClick={() => void remove(item)}
							>
								消す
							</Button>
						</li>
					))}
				</ul>
			)}
		</Section>
	);
}

function ClientSetup() {
	const { me } = useMe();
	const key = "sgk_….sgu_…";
	const base = (id: string) =>
		`${me.proxyOrigin}${me.providers.find((provider) => provider.id === id)?.clientBasePath ?? ""}`;
	return (
		<Section title="クライアントの設定">
			<div className="space-y-5 text-sm">
				<div>
					<h3 className="mb-2 font-medium">base URL</h3>
					<ul className="space-y-1">
						{me.providers.map((provider) => (
							<li key={provider.id} className="flex flex-wrap gap-x-3">
								<span className="w-24 text-[var(--text-secondary)]">
									{provider.label}
								</span>
								<code className="text-xs">{base(provider.id)}</code>
							</li>
						))}
					</ul>
				</div>
				<div>
					<h3 className="mb-2 font-medium">Claude Code</h3>
					<CodeBlock
						code={`export ANTHROPIC_BASE_URL=${base("anthropic")}\nexport ANTHROPIC_API_KEY=${key}`}
					/>
				</div>
				<div>
					<h3 className="mb-2 font-medium">OpenAI の SDK</h3>
					<CodeBlock
						code={`export OPENAI_BASE_URL=${base("openai")}\nexport OPENAI_API_KEY=${key}`}
					/>
				</div>
				<div>
					<h3 className="mb-2 font-medium">curl</h3>
					<CodeBlock
						code={`curl ${base("openai")}/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"gpt-5-mini","messages":[{"role":"user","content":"hi"}]}'`}
					/>
				</div>
			</div>
		</Section>
	);
}

export function SettingsPage() {
	return (
		<>
			<PageHeader title="設定" />
			<PersonalTokens />
			<CliTokens />
			<ClientSetup />
		</>
	);
}
