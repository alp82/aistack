import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useConvex, useConvexAuth, useMutation, useQuery } from "convex/react";
import { Check, Package, Plus, UserRound, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	draftSubscription,
	type ToolSubscriptionEntry,
} from "@/components/ToolPicker";
import { describePicks } from "@/features/stack-editor/firstStack";
import {
	handoff,
	pending,
	recent,
} from "@/features/stack-editor/firstStackIntent";
import {
	getDraftKey,
	getInitialEditorState,
} from "@/features/stack-editor/state/editorReducer";
import {
	selectGuestDraft,
	selectSavePayload,
} from "@/features/stack-editor/state/editorSelectors";
import { captureStackCreated } from "@/lib/analytics";
import { authClient } from "@/lib/auth-client";
import { seoMeta } from "@/lib/seo";
import { MAX_DRAFT_TOOLS, submissionError } from "@/lib/toolSubmission";
import { uploadStagedAvatar } from "@/lib/uploadStagedAvatar";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

export const Route = createFileRoute("/stacks/new")({
	ssr: false,
	component: NewStackPage,
	validateSearch: (search): { finish?: string } => ({
		finish: typeof search.finish === "string" ? search.finish : undefined,
	}),
	head: () => ({
		meta: seoMeta({
			title: "Create Your AI Stack - AI Stack",
			description: "Pick your AI tools.",
			noindex: true,
		}),
	}),
});

const featured = [
	"chatgpt",
	"claude",
	"claude-code",
	"cursor",
	"codex",
	"perplexity",
	"lovable",
	"opencode",
	"pi-mono",
];
function rank(slug: string) {
	const i = featured.indexOf(slug);
	return i < 0 ? featured.length : i;
}

function NewStackPage() {
	const { finish } = Route.useSearch();
	const { isLoading, isAuthenticated } = useConvexAuth();
	const session = authClient.useSession();
	const mine = useQuery(api.stacks.listMine, isAuthenticated ? {} : "skip");
	const getCreator = useMutation(api.creators.getOrCreateForUser);
	const [owner, setOwner] = useState<{ id: string; user: string }>();
	const userId = session.data?.user.id;
	const imageUrl = session.data?.user.image ?? undefined;
	const [error, setError] = useState("");
	useEffect(() => {
		if (!isAuthenticated || !userId) return;
		let current = true;
		getCreator({ imageUrl })
			.then((c) => {
				if (current) setOwner({ id: c._id, user: userId });
			})
			.catch(() => setError("Profile unavailable"));
		return () => {
			current = false;
		};
	}, [getCreator, isAuthenticated, userId, imageUrl]);
	if (error) return <main role="alert">{error}</main>;
	if (
		isLoading ||
		session.isPending ||
		(isAuthenticated && (!mine || !owner || owner.user !== userId)) ||
		(!isAuthenticated && userId)
	)
		return <main className="p-8 font-mono">Loading...</main>;
	const id = isAuthenticated ? owner?.id : undefined;
	const latest = mine?.[0];
	return (
		<Picker
			key={id ?? "guest"}
			creatorId={id}
			finish={finish}
			sessionId={session.data?.session.id}
			count={mine?.length ?? 0}
			existing={latest && `${latest.slug}-${latest.shortId}`}
		/>
	);
}

function Picker({
	creatorId,
	sessionId,
	finish,
	count,
	existing,
}: {
	creatorId?: string;
	sessionId?: string;
	finish?: string;
	count: number;
	existing?: string;
}) {
	const navigate = useNavigate();
	const convex = useConvex();
	const catalog = useQuery(api.tools.listAll, {});
	const create = useMutation(api.stacks.create);
	const generateUploadUrl = useMutation(api.files.generateUploadUrl);
	const avatar = useMutation(api.creators.landStagedAvatar);
	const [resume] = useState(() => {
		const saved = handoff();
		return Boolean(
			finish &&
				saved?.finish === finish &&
				!saved.slug &&
				(!saved.creatorId || creatorId === saved.creatorId),
		);
	});
	const draftOwner = resume ? undefined : creatorId;
	const key = getDraftKey(undefined, draftOwner);
	const [draft] = useState(() =>
		getInitialEditorState({
			mode: "create",
			actor: { name: "" },
			creatorId: draftOwner,
		}),
	);
	const [picks, setPicks] = useState(draft.toolSubscriptions);
	const [search, setSearch] = useState("");
	const [missing, setMissing] = useState(false);
	const [checking, setChecking] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const sending = useRef(false);
	const expected = useRef(count);
	const generated = describePicks(picks);
	const name = draft.name.trim() || generated.name;
	const oneLiner = draft.oneLiner.trim() || generated.oneLiner;
	const staged = picks.filter((t) => t.draftTool);
	const query = search.trim().toLowerCase();
	const matches = (catalog ?? [])
		.filter((t) =>
			[t.name, t.slug, ...(t.aliases ?? [])].some((n) =>
				n.toLowerCase().includes(query),
			),
		)
		.sort(
			(a, b) => rank(a.slug) - rank(b.slug) || a.name.localeCompare(b.name),
		);
	const selected = new Set(picks.map((t) => t.toolSlug));
	function update(next: ToolSubscriptionEntry[]) {
		setError("");
		setPicks(next);
		if (!creatorId) localStorage.removeItem(pending);
		localStorage.setItem(
			key,
			JSON.stringify(selectGuestDraft({ ...draft, toolSubscriptions: next })),
		);
	}
	async function addMissing() {
		const text = search.trim();
		if (!text || staged.length >= MAX_DRAFT_TOOLS) return;
		if (picks.some((p) => p.toolName.toLowerCase() === query)) {
			setError("Already selected");
			return;
		}
		const match = catalog?.find((t) => t.name.toLowerCase() === query);
		if (match) toggle(match);
		else {
			const tool = { name: text, tiers: [], categories: [] };
			setChecking(true);
			try {
				const problem = await convex.query(api.tools.checkDraft, tool);
				if (problem) {
					setError(problem);
					return;
				}
				update([...picks, draftSubscription(tool)]);
			} catch {
				setError("Name check failed");
				return;
			} finally {
				setChecking(false);
			}
		}
		setSearch("");
		setMissing(false);
	}
	function toggle(t: NonNullable<typeof catalog>[number]) {
		update(
			selected.has(t.slug)
				? picks.filter((p) => p.toolSlug !== t.slug)
				: [
						...picks,
						{
							toolName: t.name,
							toolSlug: t.slug,
							toolIconUrl: t.iconUrl,
							toolShortId: t.shortId,
							toolCategories: t.categories,
							primaryUsageLabel: "",
							kind: "main",
							price: { pricingType: "fixed" },
							priceKind: "regular",
						},
					],
		);
	}
	const save = useCallback(async () => {
		if (sending.current || !picks.length) return;
		sending.current = true;
		setBusy(true);
		try {
			if (!creatorId) {
				const intent = crypto.randomUUID();
				localStorage.setItem(
					pending,
					JSON.stringify({ attempt: intent, startedAt: Date.now() }),
				);
				await navigate({ to: "/signin-create", search: { finish: intent } });
				return;
			}
			// Keep the same precondition if verification opens two tabs, or the
			// response is lost after the server commits.
			const saved = resume ? handoff() : null;
			if (resume) {
				if (
					!saved ||
					saved.finish !== finish ||
					(saved.creatorId && saved.creatorId !== creatorId)
				)
					throw new Error("Draft changed");
				if (saved.slug) {
					await navigate({
						to: "/stacks/$slug",
						params: { slug: saved.slug },
						replace: true,
					});
					return;
				}
				expected.current = saved.count ?? expected.current;
				localStorage.setItem(
					pending,
					JSON.stringify({ ...saved, creatorId, count: expected.current }),
				);
			}
			const payload = selectSavePayload({
				...draft,
				name,
				oneLiner,
				toolSubscriptions: picks,
			});
			if (draft.pendingAvatar.kind === "dataUrl") {
				const storageId = await uploadStagedAvatar(draft.pendingAvatar.url, {
					generateUploadUrl,
				});
				await avatar({ storageId: storageId as Id<"_storage"> });
			}
			const result = await create({
				...payload,
				expectedStackCount: expected.current,
			});
			captureStackCreated({ toolCount: picks.length });
			localStorage.removeItem(key);
			if (saved && handoff()?.finish === finish) {
				localStorage.setItem(
					pending,
					JSON.stringify({ ...saved, creatorId, slug: result.slug }),
				);
			}
			await navigate({
				to: "/stacks/$slug",
				params: { slug: result.slug },
				replace: true,
			});
		} catch (e) {
			setError(submissionError(e, "Save failed"));
			sending.current = false;
			setBusy(false);
		}
	}, [
		avatar,
		create,
		creatorId,
		draft,
		finish,
		generateUploadUrl,
		key,
		name,
		navigate,
		oneLiner,
		picks,
		resume,
	]);
	const started = useRef(false);
	useEffect(() => {
		if (started.current || !finish) return;
		started.current = true;
		const receipt = handoff();
		if (!creatorId) {
			if (receipt?.finish === finish && !receipt.creatorId)
				localStorage.removeItem(pending);
			return;
		}
		if (resume && receipt?.finish === finish && !receipt.creatorId) {
			// Claim the return even if this account must confirm a second stack.
			localStorage.setItem(pending, JSON.stringify({ ...receipt, creatorId }));
			if (
				!count &&
				recent(receipt) &&
				sessionId &&
				receipt.previousSessionId !== undefined &&
				sessionId !== receipt.previousSessionId
			)
				void save();
			return;
		}
		if (
			receipt?.finish === finish &&
			receipt.creatorId === creatorId &&
			receipt.slug
		)
			void navigate({
				to: "/stacks/$slug",
				params: { slug: receipt.slug },
				replace: true,
			});
	}, [count, creatorId, finish, navigate, resume, save, sessionId]);
	return (
		<main className="mx-auto max-w-6xl px-4 pt-4 pb-24 md:px-8 md:py-12">
			<div className="mb-3 md:mb-5 flex flex-wrap items-center justify-between gap-3">
				<h1 className="text-3xl font-black uppercase tracking-tighter md:text-5xl">
					Your tools
				</h1>
				{existing && (
					<Link
						className="font-mono text-sm text-accent-lime"
						to="/stacks/$slug"
						params={{ slug: existing }}
					>
						My stack →
					</Link>
				)}
			</div>
			<div className="grid gap-4 md:grid-cols-[1.3fr_1fr] md:gap-10">
				<fieldset disabled={busy || checking} className="min-w-0">
					<div className="mb-3 flex gap-2 font-mono text-sm">
						<input
							aria-label={missing ? "Tool name" : "Find a tool"}
							className="min-w-0 flex-1 border border-stroke-strong bg-bg-panel px-3 py-3 focus:border-accent-lime"
							maxLength={80}
							placeholder={missing ? "Tool name" : "Find a tool"}
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && missing) addMissing();
							}}
						/>
						{missing ? (
							<>
								<button
									type="button"
									className="bg-accent-lime px-3 text-accent-lime-contrast"
									disabled={!query}
									onClick={addMissing}
								>
									Add
								</button>
								<button
									type="button"
									aria-label="Cancel"
									onClick={() => {
										setMissing(false);
										setSearch("");
									}}
								>
									<X />
								</button>
							</>
						) : (
							<button
								type="button"
								className="flex items-center gap-1 border border-stroke-strong px-2 disabled:opacity-50"
								disabled={staged.length >= MAX_DRAFT_TOOLS}
								onClick={() => setMissing(true)}
							>
								<Plus size={16} />
								Missing tool
							</button>
						)}
					</div>
					<div className="grid max-h-[min(36dvh,16rem)] grid-cols-3 gap-2 overflow-y-auto md:max-h-[65dvh]">
						{matches.map((t) => (
							<button
								type="button"
								key={t.slug}
								aria-pressed={selected.has(t.slug)}
								onClick={() => toggle(t)}
								className="flex min-h-20 md:min-h-24 flex-col items-center justify-center gap-2 border border-stroke-strong bg-bg-panel p-2 font-mono text-xs hover:border-accent-lime aria-pressed:border-accent-lime aria-pressed:bg-bg-panel-muted aria-pressed:text-accent-lime aria-pressed:shadow-[inset_0_-3px_var(--accent-lime)]"
							>
								<Logo url={t.iconUrl} />
								<span className="break-all">
									{selected.has(t.slug) && (
										<Check size={14} className="inline" />
									)}{" "}
									{t.name}
								</span>
							</button>
						))}
					</div>
					{!catalog && <span>Loading...</span>}
					{!matches.length && catalog && !missing && (
						<span className="font-mono text-fg-muted">No matches</span>
					)}
				</fieldset>
				<div className="min-w-0">
					<div className="border border-t-8 border-stroke-strong border-t-accent-lime bg-bg-canvas p-4 shadow-[4px_4px_0_var(--stroke-strong)] md:p-6">
						<div className="flex items-center gap-3 border-b border-stroke-strong pb-3">
							<UserRound size={32} className="shrink-0 text-fg-muted" />
							<h2 className="break-words text-xl font-bold tracking-tight">
								{name}
							</h2>
						</div>
						{oneLiner && (
							<p className="mt-3 break-words text-sm text-fg-secondary">
								{oneLiner}
							</p>
						)}
						<div className="my-3 font-mono text-xs uppercase tracking-widest text-fg-muted">
							Tools / {picks.length}
						</div>
						<div className="flex flex-wrap gap-2">
							{picks.map((t) => (
								<button
									type="button"
									key={t.toolSlug}
									disabled={busy || checking}
									aria-label={`Remove ${t.toolName}`}
									onClick={() => update(picks.filter((p) => p !== t))}
									className="flex max-w-full items-center gap-1 border border-stroke-strong p-1 font-mono text-xs hover:border-accent-lime"
								>
									<Logo url={t.toolIconUrl} />
									{t.draftTool && (
										<span className="break-all">{t.toolName} · Pending</span>
									)}
									<X size={14} />
								</button>
							))}
							{!picks.length &&
								[1, 2, 3, 4].map((i) => (
									<span
										key={i}
										className="grid size-10 place-items-center border border-dashed border-stroke-strong text-fg-muted"
									>
										<Plus size={14} />
									</span>
								))}
						</div>
					</div>
					{error && (
						<p role="alert" className="mt-4 text-destructive">
							{error}
						</p>
					)}
					<button
						type="button"
						disabled={busy || checking || !picks.length}
						onClick={save}
						className="mt-4 md:mt-5 w-full bg-accent-lime px-4 py-4 font-mono font-bold text-accent-lime-contrast hover:bg-accent-lime-strong disabled:opacity-50"
					>
						{busy
							? "Saving..."
							: picks.length && staged.length === picks.length
								? "Save draft"
								: existing
									? "Create another stack"
									: "Create stack"}{" "}
						→
					</button>
				</div>
			</div>
		</main>
	);
}
function Logo({ url }: { url?: string }) {
	return url ? (
		<img className="size-8 object-contain" src={url} alt="" />
	) : (
		<Package className="size-8 text-fg-muted" />
	);
}
