import { useConvex, useMutation, useQueries, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Check, Flag, X } from "lucide-react";
import { Component, type ReactNode, useEffect, useId, useState } from "react";
import { PriceDisplay } from "@/components/PriceDisplay";
import { categoryColor, StackIcon } from "@/features/stack-view/ui";
import { api } from "../../../convex/_generated/api";
import { Dialog } from "../ui/Dialog";
import { retain, useAdminActions } from "./AdminActions";
import {
	approveStack as approveHidden,
	dismissFlags,
	markLowQuality,
	unmarkLowQuality,
} from "./optimisticUpdates";

const PREVIEW_LENGTH = 180;
// useQueries requires a stable request map. Keep each queue's error local.
const lists = {
	hidden: { rows: { query: api.admin.getHiddenStacks, args: {} } },
	flagged: { rows: { query: api.admin.getFlaggedStacks, args: {} } },
	low: { rows: { query: api.admin.getLowQualityStacks, args: {} } },
};
type Summary = NonNullable<
	FunctionReturnType<typeof api.admin.getHiddenStacks>
>[number] & { creatorName?: string; flagCount?: number };
type Details = NonNullable<
	FunctionReturnType<typeof api.admin.getQualityDetails>
>;

function QualityList({
	queue,
	children,
	empty,
}: {
	queue: keyof typeof lists;
	empty: ReactNode;
	children: (stack: Summary) => ReactNode;
}) {
	const [limit, setLimit] = useState(20);
	const rows: Summary[] | Error | null | undefined = useQueries(
		lists[queue],
	).rows;
	const label = { hidden: "Hidden", flagged: "Flagged", low: "Low quality" }[
		queue
	];
	if (rows instanceof Error)
		return (
			<output className="font-mono text-sm text-fg-muted">
				{label} stacks are temporarily unavailable.
			</output>
		);
	if (!rows) return null;
	if (!rows.length) return empty;
	return (
		<>
			{rows.slice(0, limit).map(children)}
			{limit < rows.length && (
				<button
					type="button"
					className="cursor-pointer border-2 border-stroke-strong px-4 py-2 font-mono text-xs font-semibold text-fg-secondary hover:border-accent-lime hover:text-accent-lime"
					aria-label={`Show more ${label.toLowerCase()} stacks`}
					onClick={() => setLimit((n) => n + 20)}
				>
					Show more
				</button>
			)}
		</>
	);
}

// A missing function during rollout or one failed detail query must leave
// the list summary and moderation controls usable.
class CardBoundary extends Component<{
	fallback?: ReactNode;
	stack: Summary;
	children: ReactNode;
}> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	render() {
		return this.state.failed
			? (this.props.fallback ?? (
					<QualityStackDetails stack={this.props.stack} />
				))
			: this.props.children;
	}
}

function CardDetails({ stack }: { stack: Summary }) {
	const details = useQuery(api.admin.getQualityDetails, { stackId: stack._id });
	return <QualityStackDetails stack={{ ...stack, ...details }} />;
}

function QualityStackDetails({
	stack,
	checkbox,
}: {
	checkbox?: (tool: Details["tools"][number]) => ReactNode;
	stack: Summary & Partial<Details>;
}) {
	const [expanded, setExpanded] = useState(false);
	const descriptionId = useId();
	const text = [stack.oneLiner, stack.description].filter(Boolean).join("\n");
	const long = text.length > PREVIEW_LENGTH;
	const preview = text.slice(0, PREVIEW_LENGTH).replace(/\s+\S*$/, "");
	const color = categoryColor(undefined);
	return (
		<>
			<div className="flex flex-wrap items-center gap-3">
				<StackIcon
					name={stack.creatorName || stack.name}
					src={stack.avatarUrl}
					color={color}
					className="p-0"
				/>
				<div className="min-w-0 flex-1">
					<a
						href={`/stacks/${stack.slug}`}
						target={stack.flagCount != null ? "_blank" : undefined}
						rel="noopener noreferrer"
						className="font-mono font-semibold text-fg-primary underline hover:text-accent-lime"
					>
						{stack.name}
					</a>
					{stack.creatorName && (
						<p className="font-mono text-xs text-fg-muted">
							{stack.creatorName}
						</p>
					)}
				</div>
				{stack.flagCount != null && stack.flagCount > 0 && (
					<span className="border border-orange-400/50 bg-orange-400/10 px-2 py-1 font-mono text-xs font-bold text-orange-400">
						{stack.flagCount} {stack.flagCount === 1 ? "report" : "reports"}
					</span>
				)}

				{stack.projectCount != null && (
					<div className="flex w-full items-center gap-3 font-mono text-xs text-fg-secondary sm:w-auto">
						{stack.fixedTotal ? (
							<PriceDisplay
								size="sm"
								rounding="floor"
								className="text-fg-primary"
								amount={stack.fixedTotal.amount}
								hasUsageComponent={stack.hasUsageComponent}
							/>
						) : (
							"Cost unknown"
						)}
						{stack.costPartial && <span>Partial cost</span>}
						<span className="border-l border-stroke-subtle pl-3">
							{stack.projectCount}
							{stack.projectCountLimited ? "+" : ""}{" "}
							{!stack.projectCountLimited && stack.projectCount === 1
								? "project"
								: "projects"}
						</span>
					</div>
				)}
			</div>
			{text && (
				<p
					id={descriptionId}
					className="mt-3 whitespace-pre-line text-sm text-fg-secondary"
				>
					{long && !expanded ? `${preview}…` : text}
				</p>
			)}
			{long && (
				<button
					type="button"
					className="mt-1 cursor-pointer font-mono text-xs text-accent-lime hover:underline"
					aria-expanded={expanded}
					aria-controls={descriptionId}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Show less" : "Show more"}
				</button>
			)}
			{stack.toolsLimited && (
				<p className="mt-3 font-mono text-xs text-fg-muted">
					{stack.tools?.length}+ tools
				</p>
			)}
			{stack.tools?.length === 0 && (
				<p className="mt-3 font-mono text-xs text-fg-muted">No tools listed</p>
			)}
			{stack.tools && stack.tools.length > 0 && (
				<ul
					aria-label="Tools"
					className="mt-3 flex flex-wrap gap-2 font-mono text-xs"
				>
					{stack.tools.map((tool) => (
						<li
							key={tool.slug}
							className="inline-flex max-w-full flex-wrap items-center gap-2 border border-stroke-subtle py-1 pr-2 pl-1 text-fg-primary"
						>
							<StackIcon
								name={tool.name}
								src={tool.iconUrl}
								color={color}
								className="size-5 border-0 p-0 text-xs"
							/>
							<span className="min-w-0">{tool.name}</span>
							{checkbox?.(tool)}
							{tool.reviewStatus && tool.reviewStatus !== "approved" && (
								<span
									className={
										tool.reviewStatus === "pending"
											? "shrink-0 text-orange-400"
											: "shrink-0 text-destructive"
									}
								>
									{tool.reviewStatus}
								</span>
							)}
						</li>
					))}
				</ul>
			)}
		</>
	);
}

type Usage = Map<string, number>;
type MarkArgs = FunctionArgs<typeof api.admin.markStackLowQuality>;
type CardProps = {
	stack: Summary;
	usage: Usage;
	mark: (args: MarkArgs) => void;
	secondary: ReactNode;
	flagged?: boolean;
};

function ModerationCard({
	stack,
	details,
	usage,
	mark,
	secondary,
	flagged,
}: CardProps & { details?: Details | null }) {
	const { choices: byStack, setChoices, savingId } = useAdminActions();
	const choices = byStack[stack._id] ?? {};
	const [confirmation, setConfirmation] = useState<string | null>(null);
	const candidates = (details?.tools ?? []).flatMap((tool) => {
		const { toolId } = tool;
		if (!toolId || toolId === savingId || tool.reviewStatus === "rejected")
			return [];
		const count = usage.get(tool.slug);
		const others = count ? count - 1 : null;
		const pending = tool.reviewStatus === "pending";
		const checked = choices[toolId] ?? (pending && others === 0);
		return [{ toolId, others, pending, checked, name: tool.name }];
	});
	const selected = candidates.filter((t) => t.checked);
	const risky = selected.filter((t) => !t.pending || t.others !== 0);
	const snapshot = JSON.stringify(selected);
	const label = selected.length
		? `Mark Low Quality + reject ${selected.length} tool${selected.length === 1 ? "" : "s"}`
		: "Mark Low Quality";
	function submit() {
		setConfirmation(null);
		const reject = selected.map(({ toolId, pending, others }) => ({
			toolId,
			pending,
			others,
		}));
		mark({ stackId: stack._id, ...(reject.length ? { reject } : {}) });
	}
	const button = (
		<button
			type="button"
			className={
				flagged
					? "cursor-pointer inline-flex items-center gap-1 sm:gap-2 border-2 border-orange-500 bg-orange-500 px-2 sm:px-4 py-2 font-mono text-xs font-semibold sm:uppercase sm:tracking-wide text-white transition-colors hover:bg-orange-600"
					: "border-2 border-orange-400 px-4 py-2 text-orange-400 hover:bg-orange-400/10"
			}
			onClick={(event) => {
				if (event.detail > 1) return;
				if (risky.length) setConfirmation(snapshot);
				else submit();
			}}
		>
			{flagged && <Flag className="hidden size-3.5 sm:block" />}
			{label}
		</button>
	);
	return (
		<>
			<QualityStackDetails
				stack={{ ...stack, ...details }}
				checkbox={(tool) => {
					const candidate = candidates.find((t) => t.toolId === tool.toolId);
					const count = usage.get(tool.slug);
					return (
						<>
							{candidate && (
								<input
									className="accent-orange-400"
									type="checkbox"
									aria-label={`Reject ${tool.name}`}
									checked={candidate.checked}
									onChange={() =>
										setChoices((prev) => ({
											...prev,
											[stack._id]: {
												...prev[stack._id],
												[candidate.toolId]: !candidate.checked,
											},
										}))
									}
								/>
							)}
							<span className="text-fg-muted">
								{count
									? `${count - 1} other stack${count === 2 ? "" : "s"}`
									: "Usage unknown"}
							</span>
						</>
					);
				}}
			/>
			<div className="mt-4 flex flex-wrap gap-3 border-t border-stroke-subtle pt-4 font-mono text-xs font-semibold">
				{flagged ? button : secondary}
				{flagged ? secondary : button}
			</div>
			{confirmation === snapshot && (
				<Dialog
					open
					size="sm"
					scrollable
					title="Reject these tools?"
					onClose={() => setConfirmation(null)}
				>
					<p className="text-sm text-fg-secondary">
						Rejecting these tools can affect other stacks.
					</p>
					<ul className="my-4 list-inside list-disc font-mono text-sm">
						{risky.map((t) => (
							<li key={t.toolId}>
								{t.name}
								{!t.pending ? " (approved)" : ""}
								{t.others === null
									? " (usage unknown)"
									: t.others
										? ` (${t.others} other stack${t.others === 1 ? "" : "s"})`
										: ""}
							</li>
						))}
					</ul>
					<div className="flex flex-wrap gap-3 font-mono text-xs">
						<button
							type="button"
							className="border border-stroke-strong p-2"
							onClick={() => setConfirmation(null)}
						>
							Cancel
						</button>
						<button
							type="button"
							className="bg-orange-500 p-2 text-white"
							onClick={(e) => e.detail < 2 && submit()}
						>
							{label}
						</button>
					</div>
				</Dialog>
			)}
		</>
	);
}
function LoadedCard(props: CardProps) {
	const details = useQuery(api.admin.getQualityDetails, {
		stackId: props.stack._id,
	});
	return <ModerationCard {...props} details={details} />;
}
function ReviewCard(props: CardProps) {
	return (
		<CardBoundary stack={props.stack} fallback={<ModerationCard {...props} />}>
			<LoadedCard {...props} />
		</CardBoundary>
	);
}
export function AdminQualityTab() {
	const client = useConvex();
	const { run, choices, setChoices, usageRevision, refreshUsage } =
		useAdminActions();
	const [snapshot, setSnapshot] = useState<{
		revision: number;
		usage: Usage;
	}>();
	const usage =
		snapshot?.revision === usageRevision
			? snapshot.usage
			: new Map<string, number>();
	useEffect(() => {
		let current = true;
		void client
			.query(api.admin.getQualityUsage, {})
			.then((rows) => {
				if (current && rows)
					setSnapshot({
						revision: usageRevision,
						usage: new Map(rows.map((row) => [row.slug, row.count])),
					});
			})
			.catch(() => {
				/* Unknown usage stays unchecked. */
			});
		return () => {
			current = false;
		};
	}, [client, usageRevision]);
	const approveStack = useMutation(api.admin.approveStack).withOptimisticUpdate(
		approveHidden,
	);
	const markStackLowQuality = useMutation(
		api.admin.markStackLowQuality,
	).withOptimisticUpdate(markLowQuality);
	const dismissStackFlags = useMutation(
		api.admin.dismissStackFlags,
	).withOptimisticUpdate(dismissFlags);
	const unmarkStackLowQuality = useMutation(
		api.admin.unmarkStackLowQuality,
	).withOptimisticUpdate(unmarkLowQuality);

	async function runAction(
		stack: Summary,
		action: () => Promise<unknown>,
		rejected = false,
	) {
		const submittedChoices = choices[stack._id];
		const ok = await run(
			stack.name,
			action,
			retain(
				api.admin.getHiddenStacks,
				api.admin.getFlaggedStacks,
				api.admin.getLowQualityStacks,
			),
		);
		if (ok)
			setChoices((prev) => {
				if (prev[stack._id] !== submittedChoices) return prev;
				const next = { ...prev };
				delete next[stack._id];
				return next;
			});
		if (!ok || rejected) refreshUsage((n) => n + 1);
	}
	return (
		<>
			<section className="mx-auto max-w-6xl px-4 pt-12 sm:px-6">
				<h2 className="mb-6 text-2xl font-bold text-fg-primary">
					Hidden stacks
				</h2>
				<QualityList
					queue="hidden"
					empty={
						<p className="font-mono text-sm text-fg-muted">
							No hidden stacks awaiting review
						</p>
					}
				>
					{(stack) => (
						<div
							key={stack._id}
							className="mb-4 border-2 border-stroke-subtle bg-bg-panel p-4 [overflow-wrap:anywhere] sm:p-6"
						>
							<ReviewCard
								stack={stack}
								usage={usage}
								mark={(args) =>
									runAction(
										stack,
										() => markStackLowQuality(args),
										!!args.reject?.length,
									)
								}
								secondary={
									<button
										type="button"
										className="bg-accent-lime px-4 py-2 text-accent-lime-contrast hover:bg-accent-lime-strong"
										onClick={(event) =>
											event.detail < 2 &&
											runAction(stack, () =>
												approveStack({ stackId: stack._id }),
											)
										}
									>
										Approve
									</button>
								}
							/>
						</div>
					)}
				</QualityList>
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

					<div className="space-y-5">
						<QualityList
							queue="flagged"
							empty={
								<div className="border-2 border-dashed border-stroke-subtle px-4 py-12 text-center">
									<p className="font-mono text-sm text-fg-muted">
										No flagged stacks to review
									</p>
								</div>
							}
						>
							{(stack) => (
								<div
									key={stack._id}
									className="border-2 border-orange-400/40 bg-bg-panel p-4 [overflow-wrap:anywhere] sm:p-6"
								>
									<ReviewCard
										stack={stack}
										usage={usage}
										mark={(args) =>
											runAction(
												stack,
												() => markStackLowQuality(args),
												!!args.reject?.length,
											)
										}
										flagged
										secondary={
											<button
												type="button"
												onClick={(event) =>
													event.detail < 2 &&
													runAction(stack, () =>
														dismissStackFlags({ stackId: stack._id }),
													)
												}
												className="cursor-pointer inline-flex items-center gap-1 sm:gap-2 border-2 border-stroke-strong px-2 sm:px-4 py-2 font-mono text-xs font-semibold sm:uppercase sm:tracking-wide text-fg-secondary transition-colors hover:border-accent-lime hover:text-accent-lime"
											>
												<X className="hidden size-3.5 sm:block" />
												Dismiss Flags
											</button>
										}
									/>
								</div>
							)}
						</QualityList>
					</div>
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

					<div className="space-y-5">
						<QualityList
							queue="low"
							empty={
								<div className="border-2 border-dashed border-stroke-subtle px-4 py-12 text-center">
									<p className="font-mono text-sm text-fg-muted">
										No stacks currently marked as low quality
									</p>
								</div>
							}
						>
							{(stack) => (
								<div
									key={stack._id}
									className="border-2 border-stroke-strong bg-bg-panel p-4 [overflow-wrap:anywhere] sm:p-6"
								>
									<CardBoundary stack={stack}>
										<CardDetails stack={stack} />
									</CardBoundary>
									<div className="mt-4 flex flex-wrap gap-3 border-t border-stroke-subtle pt-4">
										<button
											type="button"
											onClick={(event) =>
												event.detail < 2 &&
												runAction(stack, () =>
													unmarkStackLowQuality({ stackId: stack._id }),
												)
											}
											className="cursor-pointer inline-flex items-center gap-2 border-2 border-green-500 bg-green-500 px-4 py-2 font-mono text-xs font-semibold sm:uppercase sm:tracking-wide text-white transition-colors hover:bg-green-600"
										>
											<Check className="hidden size-3.5 sm:block" />
											Remove Low Quality Flag
										</button>
									</div>
								</div>
							)}
						</QualityList>
					</div>
				</div>
			</section>
		</>
	);
}
