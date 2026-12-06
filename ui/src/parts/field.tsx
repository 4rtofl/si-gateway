import { ExternalLink } from "lucide-react";
import { type ReactNode, useId } from "react";
import { FormDescription, FormItem, FormLabel } from "@/components/ui/form";

/**
 * ラベル付きの入力欄。children に id を渡す。
 * labelHref を渡すと、ラベルを、その画面を新しいタブで開くリンクにする(API キーを発行する画面など)
 */
export function Field({
	label,
	labelHref,
	labelTitle,
	hint,
	children,
}: {
	label: string;
	labelHref?: string;
	/** リンクにしたときの、マウスを載せたときの説明 */
	labelTitle?: string;
	hint?: string;
	children: (id: string) => ReactNode;
}) {
	const id = useId();
	return (
		<FormItem>
			<FormLabel htmlFor={id}>
				{labelHref ? (
					<a
						href={labelHref}
						target="_blank"
						rel="noopener noreferrer"
						title={labelTitle}
						className="inline-flex items-center gap-1 underline decoration-[var(--text-muted)] underline-offset-2 hover:decoration-current"
					>
						{label}
						<ExternalLink className="size-3" aria-hidden="true" />
					</a>
				) : (
					label
				)}
			</FormLabel>
			{children(id)}
			{hint && <FormDescription>{hint}</FormDescription>}
		</FormItem>
	);
}
