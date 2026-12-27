import { useMutation, useQueries, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check, Flag, X } from "lucide-react";
import { useState } from "react";
import { api } from "../../../convex/_generated/api";
import {
	dismissFlags,
	markLowQuality,
	unmarkLowQuality,
} from "./optimisticUpdates";

// The web app can deploy before this query exists. useQueries returns a
// subscription error as a value so the other moderation queues stay usable.
const hiddenQuery = { hidden: { query: api.admin.getHiddenStacks, args: {} } };

export function AdminQualityTab() {
	const hidden:
		| FunctionReturnType<typeof api.admin.getHiddenStacks>
		| undefined
		| Error = useQueries(hiddenQuery).hidden;
	const hiddenStacks = hidden instanceof Error ? undefined : hidden;
	const approveStack = useMutation(api.admin.approveStack);
	const flaggedStacks = useQuery(api.admin.getFlaggedStacks);
	const lowQualityStacks = useQuery(api.admin.getLowQualityStacks);
	const markStackLowQuality = useMutation(
		api.admin.markStackLowQuality,
	).withOptimisticUpdate(markLowQuality);
	const dismissStackFlags = useMutation(
		api.admin.dismissStackFlags,
	).withOptimisticUpdate(dismissFlags);
	const unmarkStackLowQuality = useMutation(
		api.admin.unmarkStackLowQuality,
	).withOptimisticUpdate(unmarkLowQuality);

	const [error, setError] = useState<string | null>(null);
	const runAction = async (action: () => Promise<unknown>) => {
		setError(null);
		try {
			await action();
		} catch (error) {
			setError(
				error instanceof Error ? error.message : "Could not update stack.",
			);
		}
	};
	return (
		<>
			{error && (
				<p
					role="alert"
					className="mx-auto max-w-6xl px-4 py-4 font-mono text-sm text-destructive"
				>
					{error}
				</p>
			)}
			<section className="mx-auto max-w-6xl px-4 pt-12 sm:px-6">
				<h2 className="mb-6 text-2xl font-bold text-fg-primary">
					Hidden stacks
				</h2>
				{hidden instanceof Error && (
					<output className="font-mono text-sm text-fg-muted">
						Hidden stacks are temporarily unavailable.
					</output>
				)}
				{hiddenStacks?.length === 0 && (
					<p className="font-mono text-sm text-fg-muted">
						No hidden stacks awaiting review
					</p>
				)}
				{hiddenStacks?.map((stack) => (
					<div
						key={stack._id}
						className="mb-4 flex flex-wrap items-center justify-between gap-4 border-2 border-stroke-subtle bg-bg-panel p-6"
					>
						<div className="min-w-0 break-words">
							<a
								href={`/stacks/${stack.slug}`}
								className="font-mono font-semibold text-fg-primary underline hover:text-accent-lime"
							>
								{stack.name}
							</a>
							<p className="mt-1 text-sm text-fg-secondary">{stack.oneLiner}</p>
						</div>
						<div className="flex flex-wrap gap-3 font-mono text-xs font-semibold">
							<button
								type="button"
								className="bg-accent-lime px-4 py-2 text-accent-lime-contrast hover:bg-accent-lime-strong"
								onClick={() =>
									runAction(() => approveStack({ stackId: stack._id }))
								}
							>
								Approve
							</button>
							<button
								type="button"
								className="border-2 border-orange-400 px-4 py-2 text-orange-400 hover:bg-orange-400/10"
								onClick={() =>
									runAction(() => markStackLowQuality({ stackId: stack._id }))
								}
							>
								Mark Low Quality
							</button>
						</div>
					</div>
				))}
			</section>
			{/* Flagged Stacks Section */}
			<section className="py-12 sm:py-16">
				<div className="mx-auto max-w-6xl px-4 sm:px-6">
					<div className="mb-8 flex items-center gap-3">
						<Flag className="size-8 text-orange-400" />
						<h1 className="text-2xl font-bold tracking-tight text-fg-primary sm:text-3xl">
							Flagged Stacks
						</h1>
					</div>

					{!flaggedStacks || flaggedStacks.length === 0 ? (
						<div className="border-2 border-dashed border-stroke-subtle px-4 py-12 text-center">
							<p className="font-mono text-sm text-fg-muted">
								No flagged stacks to review
							</p>
						</div>
					) : (
						<div className="space-y-5">
							{flaggedStacks.map((stack) => (
								<div
									key={stack._id}
									className="border-2 border-orange-400/40 bg-bg-panel p-6"
								>
									<div className="flex items-start justify-between gap-4">
										<div>
											<h3 className="font-mono text-lg font-semibold text-fg-primary">
												{stack.name}
											</h3>
											<p className="font-mono text-xs text-fg-muted mt-1">
												{stack.oneLiner}
											</p>
											<p className="font-mono text-xs text-fg-muted mt-1">
												By {stack.creatorName}
											</p>
										</div>
										<div className="flex items-center gap-2 shrink-0">
											<span className="border border-orange-400/50 bg-orange-400/10 px-2 py-1 font-mono text-xs font-bold text-orange-400">
												{stack.flagCount}{" "}
												{stack.flagCount === 1 ? "report" : "reports"}
											</span>
											<a
												href={`/stacks/${stack.slug}`}
												target="_blank"
												rel="noopener noreferrer"
												className="border border-stroke-subtle px-3 py-1.5 font-mono text-xs text-fg-muted hover:border-accent-lime hover:text-accent-lime transition-colors"
											>
												View
											</a>
										</div>
									</div>

									<div className="flex gap-3 mt-4 pt-4 border-t border-stroke-subtle">
										<button
											type="button"
											onClick={() =>
												runAction(() =>
													markStackLowQuality({ stackId: stack._id }),
												)
											}
											className="cursor-pointer inline-flex items-center gap-2 border-2 border-orange-500 bg-orange-500 px-4 py-2 font-mono text-xs font-semibold uppercase tracking-wide text-white transition-colors hover:bg-orange-600"
										>
											<Flag className="size-3.5" />
											Mark Low Quality
										</button>
										<button
											type="button"
											onClick={() =>
												runAction(() =>
													dismissStackFlags({ stackId: stack._id }),
												)
											}
											className="cursor-pointer inline-flex items-center gap-2 border-2 border-stroke-strong px-4 py-2 font-mono text-xs font-semibold uppercase tracking-wide text-fg-secondary transition-colors hover:border-accent-lime hover:text-accent-lime"
										>
											<X className="size-3.5" />
											Dismiss Flags
										</button>
									</div>
								</div>
							))}
						</div>
					)}
				</div>
			</section>

			{/* Low Quality Stacks Section */}
			<section className="pb-12 sm:pb-16">
				<div className="mx-auto max-w-6xl px-4 sm:px-6">
					<div className="mb-8 flex items-center gap-3">
						<Flag className="size-8 text-fg-muted" />
						<h2 className="text-2xl font-bold tracking-tight text-fg-primary sm:text-3xl">
							Low Quality Stacks
						</h2>
					</div>

					{!lowQualityStacks || lowQualityStacks.length === 0 ? (
						<div className="border-2 border-dashed border-stroke-subtle px-4 py-12 text-center">
							<p className="font-mono text-sm text-fg-muted">
								No stacks currently marked as low quality
							</p>
						</div>
					) : (
						<div className="space-y-5">
							{lowQualityStacks.map((stack) => (
								<div
									key={stack._id}
									className="border-2 border-stroke-strong bg-bg-panel p-6"
								>
									<div className="flex items-start justify-between gap-4">
										<div>
											<h3 className="font-mono text-lg font-semibold text-fg-primary">
												{stack.name}
											</h3>
											<p className="font-mono text-xs text-fg-muted mt-1">
												{stack.oneLiner}
											</p>
											<p className="font-mono text-xs text-fg-muted mt-1">
												By {stack.creatorName}
											</p>
										</div>
										<div className="flex items-center gap-2 shrink-0">
											{stack.flagCount > 0 && (
												<span className="border border-orange-400/50 bg-orange-400/10 px-2 py-1 font-mono text-xs font-bold text-orange-400">
													{stack.flagCount}{" "}
													{stack.flagCount === 1 ? "report" : "reports"}
												</span>
											)}
											<a
												href={`/stacks/${stack.slug}`}
												target="_blank"
												rel="noopener noreferrer"
												className="border border-stroke-subtle px-3 py-1.5 font-mono text-xs text-fg-muted hover:border-accent-lime hover:text-accent-lime transition-colors"
											>
												View
											</a>
										</div>
									</div>

									<div className="flex gap-3 mt-4 pt-4 border-t border-stroke-subtle">
										<button
											type="button"
											onClick={() =>
												runAction(() =>
													unmarkStackLowQuality({ stackId: stack._id }),
												)
											}
											className="cursor-pointer inline-flex items-center gap-2 border-2 border-green-500 bg-green-500 px-4 py-2 font-mono text-xs font-semibold uppercase tracking-wide text-white transition-colors hover:bg-green-600"
										>
											<Check className="size-3.5" />
											Remove Low Quality Flag
										</button>
									</div>
								</div>
							))}
						</div>
					)}
				</div>
			</section>
		</>
	);
}
