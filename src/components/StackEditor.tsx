import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { ExternalLink, Save, Trash2, Wrench } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BundleSubscriptionEntry } from "@/components/BundlePicker";
import { GridBackground } from "@/components/GridBackground";
import { SignInDialog } from "@/components/SignInDialog";
import {
	draftSubscription,
	type ToolSubscriptionEntry,
} from "@/components/ToolPicker";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { canSync } from "@/features/measured/canSync";
import { SYNC_EDITOR_NOTE, SYNC_LABEL_SYNC } from "@/features/measured/copy";
import { SyncCommand, SyncHowLink } from "@/features/measured/SyncCommand";
import { DetailsStep } from "@/features/stack-editor/components/DetailsStep";
import { ProjectsStep } from "@/features/stack-editor/components/ProjectsStep";
import { ToolsSidebar } from "@/features/stack-editor/components/ToolsSidebar";
import { WorkflowStep } from "@/features/stack-editor/components/WorkflowStep";
import {
	type BundleLookupData,
	EditorProvider,
	type ModelLookupData,
	type ResourceLookupData,
	type ToolLookupData,
	useEditorContext,
} from "@/features/stack-editor/context/EditorContext";
import { getDraftKey } from "@/features/stack-editor/state/editorReducer";
import {
	selectSavePayload,
	selectSaveValidationError,
} from "@/features/stack-editor/state/editorSelectors";
import { useEditorState } from "@/features/stack-editor/state/useEditorState";
import type {
	CreatorProfile,
	ModelSubscriptionEntry,
	StackEditorInitialValue,
	StackEditorMode,
} from "@/features/stack-editor/types";
import { accentClassFor } from "@/features/stack-view/accentPresets";
import { captureStackCreated } from "@/lib/analytics";
import { resolveAvatarForSave } from "@/lib/resolveAvatarForSave";
import {
	buildManualStableKey,
	MANUAL_RESOURCE_GROUP,
} from "@/lib/resource-utils";
import {
	MAX_DRAFT_TOOLS,
	submissionError,
	TOOL_LIMIT_MESSAGE,
	websiteKey,
} from "@/lib/toolSubmission";
import { uploadStagedAvatar } from "@/lib/uploadStagedAvatar";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

function LookupDataSync({
	tools,
	models,
	bundles,
}: {
	tools: ToolSubscriptionEntry[];
	models: ModelSubscriptionEntry[];
	bundles: BundleSubscriptionEntry[];
}) {
	const { setToolLookup, setModelLookup, setBundleLookup } = useEditorContext();

	useEffect(() => {
		const toolMap = new Map<string, ToolLookupData>();
		for (const tool of tools) {
			toolMap.set(tool.toolName, {
				name: tool.toolName,
				shortId: tool.toolShortId,
				categories: tool.toolCategories,
				iconUrl: tool.toolIconUrl,
				price: tool.price.fixed
					? { amount: tool.price.fixed.amount, period: tool.price.fixed.period }
					: undefined,
				tierName: tool.primaryUsageLabel,
				description: tool.description,
			});
		}
		setToolLookup(toolMap);
	}, [tools, setToolLookup]);

	useEffect(() => {
		const modelMap = new Map<string, ModelLookupData>();
		for (const model of models) {
			modelMap.set(model.modelName, {
				name: model.modelName,
				shortId: model.modelShortId,
				provider: model.modelProvider,
				iconUrl: model.modelIconUrl,
				category: model.modelCategory,
				description: model.description,
			});
		}
		setModelLookup(modelMap);
	}, [models, setModelLookup]);

	useEffect(() => {
		const bundleMap = new Map<string, BundleLookupData>();
		for (const bundle of bundles) {
			bundleMap.set(bundle.bundleName, {
				name: bundle.bundleName,
				shortId: bundle.bundleShortId,
				iconUrl: bundle.bundleIconUrl ?? undefined,
				price: bundle.price?.fixed
					? {
							amount: bundle.price.fixed.amount,
							period: bundle.price.fixed.period,
						}
					: undefined,
				tierName: bundle.tierName,
				description: bundle.description,
			});
		}
		setBundleLookup(bundleMap);
	}, [bundles, setBundleLookup]);

	return null;
}

type StackEditorProps = {
	mode: StackEditorMode;
	actor: CreatorProfile;
	guestSession?: boolean;
	initialValue?: StackEditorInitialValue;
	onDeleting?: (busy: boolean) => void;
};

export function StackEditor({
	mode,
	actor,
	onDeleting,
	initialValue,
	guestSession = false,
}: StackEditorProps) {
	const navigate = useNavigate();
	const remove = useMutation(api.stackDeletion.remove);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState("");
	const createStack = useMutation(api.stacks.create);
	const updateStack = useMutation(api.stacks.update);
	const landStagedAvatar = useMutation(api.creators.landStagedAvatar);
	const generateUploadUrl = useMutation(api.files.generateUploadUrl);

	const creatorId = guestSession ? undefined : actor._id;

	const {
		state,
		setBundleSubscriptions,
		setDescription,
		setError,
		setResources,
		setIsTeam,
		setModelSubscriptions,
		setName,
		setOneLiner,
		setProjects,
		setSaving,
		setShowSignInDialog,
		setTeamSize,
		setToolSubscriptions,
		setAccentPreset,
		setAvatar,
		revertDraft,
		dismissDraft,
		disableDraftSaving,
	} = useEditorState({
		mode,
		guestSession,
		actor,
		initialValue,
		creatorId,
	});

	async function deleteStack() {
		if (!initialValue || deleting || state.saving) return;
		setDeleteError("");
		setDeleting(true);
		onDeleting?.(true);
		try {
			await remove({ stackId: initialValue._id });
		} catch {
			setConfirmDelete(false);
			setDeleteError("Could not delete this stack. Please try again.");
			setDeleting(false);
			onDeleting?.(false);
			return;
		}
		disableDraftSaving();
		localStorage.removeItem(getDraftKey(initialValue.slug));
		await navigate({ to: "/stacks/new", replace: true });
	}
	const allTools = useQuery(api.tools.listForEditor) ?? [];
	const allModels = useQuery(api.models.listForEditor) ?? [];

	// Use refs to avoid stale closures in the callback passed to the editor
	const stateRef = useRef(state);
	const allToolsRef = useRef(allTools);
	const allModelsRef = useRef(allModels);
	stateRef.current = state;
	allToolsRef.current = allTools;
	allModelsRef.current = allModels;

	const handleToolAdded = useCallback(
		(tool: { _id: string; name: string; iconUrl?: string | null }) => {
			const currentState = stateRef.current;
			const currentAllTools = allToolsRef.current;

			// Find the full tool data
			const fullTool = currentAllTools.find((t) => t._id === tool._id);
			if (!fullTool) return;

			// Check if tool is already in the list
			if (
				currentState.toolSubscriptions.some((t) => t.toolSlug === fullTool.slug)
			) {
				return;
			}

			const defaultTier =
				fullTool.tiers.find((t) => t.isDefault) ?? fullTool.tiers[0];
			if (!defaultTier) return;

			setToolSubscriptions([
				...currentState.toolSubscriptions,
				{
					toolSlug: fullTool.slug,
					toolName: fullTool.name,
					toolShortId: fullTool.shortId,
					toolCategories: fullTool.categories,
					toolIconUrl: fullTool.iconUrl ?? undefined,
					tierId: defaultTier.tierId,
					kind: "main",
					primaryUsageLabel: defaultTier.name,
					price: {
						pricingType: defaultTier.pricing.pricingType,
						fixed:
							defaultTier.pricing.pricingType === "fixed" &&
							defaultTier.pricing.fixed
								? {
										currency: defaultTier.pricing.fixed.currency,
										amount: defaultTier.pricing.fixed.amount,
										period: defaultTier.pricing.fixed.period,
									}
								: undefined,
					},
					priceKind: "regular",
				},
			]);
		},
		[setToolSubscriptions],
	);

	const handleModelAdded = useCallback(
		(model: {
			_id: string;
			name: string;
			provider: string;
			iconUrl?: string | null;
		}) => {
			const currentState = stateRef.current;
			const currentAllModels = allModelsRef.current;

			// Find the full model data
			const fullModel = currentAllModels.find((m) => m._id === model._id);
			if (!fullModel) return;

			// Check if model is already in the list
			if (
				currentState.modelSubscriptions.some(
					(m) => m.modelSlug === fullModel.slug,
				)
			) {
				return;
			}

			const entry: ModelSubscriptionEntry = {
				modelSlug: fullModel.slug,
				modelName: fullModel.name,
				modelShortId: fullModel.shortId,
				modelProvider: fullModel.provider,
				modelCategory: fullModel.category,
				modelIconUrl: fullModel.iconUrl,
			};

			setModelSubscriptions([...currentState.modelSubscriptions, entry]);
		},
		[setModelSubscriptions],
	);

	const handleSave = async () => {
		if (
			state.toolSubscriptions.filter((entry) => entry.draftTool).length >
			MAX_DRAFT_TOOLS
		) {
			setError(TOOL_LIMIT_MESSAGE);
			return;
		}
		const validationError = selectSaveValidationError(state);

		if (validationError) {
			setError(validationError);
			return;
		}

		if (guestSession) {
			navigate({ to: "/signin-create", search: { finish: undefined } });
			return;
		}

		setError("");
		setSaving(true);

		try {
			const payload = selectSavePayload(state);

			// A staged guest avatar (adopted from the guest draft after sign-in)
			// arrives as a data URL - upload it to Convex storage now (so the DB
			// never persists the data URL) and land it on the creator profile.
			// landStagedAvatar is skip-if-set on the server, so an existing profile
			// avatar is never overwritten; `kind: 'none'` means "nothing staged"
			// (it never clears the creator avatar). A thrown upload lands in the
			// catch below, so disableDraftSaving() is not reached and the draft
			// survives for retry.
			if (mode === "create" && state.pendingAvatar.kind === "dataUrl") {
				const resolved = await resolveAvatarForSave(state.pendingAvatar, {
					uploadStagedAvatar: (dataUrl) =>
						uploadStagedAvatar(dataUrl, { generateUploadUrl }),
				});
				if (resolved) {
					await landStagedAvatar({
						storageId: resolved.id as Id<"_storage">,
					});
				}
			}

			if (mode === "create") {
				const result = await createStack(payload);
				// After the mutation resolves, never before: an event fired on intent
				// counts attempts, not stacks.
				captureStackCreated({
					toolCount: payload.toolSubscriptions.length,
				});
				disableDraftSaving();
				localStorage.removeItem(getDraftKey(undefined, creatorId));
				navigate({ to: "/stacks/$slug", params: { slug: result.slug } });
				return;
			}

			if (initialValue) {
				await updateStack({
					stackId: initialValue._id,
					...payload,
				});
				disableDraftSaving();
				localStorage.removeItem(getDraftKey(initialValue.slug));
			}
		} catch (cause) {
			setError(submissionError(cause, "Failed to save stack"));
		} finally {
			setSaving(false);
		}
	};

	const handleResourceUpdate = useCallback(
		(oldName: string, updates: Partial<ResourceLookupData>) => {
			const currentResources = stateRef.current.resources;
			const found = currentResources.some((inst) => inst.name === oldName);
			if (found) {
				const updatedResources = currentResources.map((inst) =>
					inst.name === oldName
						? {
								...inst,
								name: updates.name ?? inst.name,
								description: updates.description ?? inst.description,
							}
						: inst,
				);
				setResources(updatedResources);
			} else {
				const nextName = updates.name ?? oldName;
				const nextType = updates.type ?? "prompt";
				setResources([
					...currentResources,
					{
						name: nextName,
						type: nextType,
						description: updates.description,
						group: MANUAL_RESOURCE_GROUP,
						stableKey: buildManualStableKey(nextType, nextName),
						files: [],
					},
				]);
			}
		},
		[setResources],
	);

	const handleToolDescriptionUpdate = useCallback(
		(idOrName: string, description: string) => {
			const updatedTools = stateRef.current.toolSubscriptions.map((t) =>
				t.toolShortId === idOrName || t.toolName === idOrName
					? { ...t, description }
					: t,
			);
			setToolSubscriptions(updatedTools);
		},
		[setToolSubscriptions],
	);

	const handleBundleDescriptionUpdate = useCallback(
		(idOrName: string, description: string) => {
			const updatedBundles = stateRef.current.bundleSubscriptions.map((b) =>
				b.bundleShortId === idOrName || b.bundleName === idOrName
					? { ...b, description }
					: b,
			);
			setBundleSubscriptions(updatedBundles);
		},
		[setBundleSubscriptions],
	);

	const handleModelDescriptionUpdate = useCallback(
		(idOrName: string, description: string) => {
			const updatedModels = stateRef.current.modelSubscriptions.map((m) =>
				m.modelShortId === idOrName || m.modelName === idOrName
					? { ...m, description }
					: m,
			);
			setModelSubscriptions(updatedModels);
		},
		[setModelSubscriptions],
	);

	const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
	// Lock body scroll when mobile sidebar is open
	useEffect(() => {
		if (mobileSidebarOpen) {
			document.body.style.overflow = "hidden";
		} else {
			document.body.style.overflow = "";
		}
		return () => {
			document.body.style.overflow = "";
		};
	}, [mobileSidebarOpen]);

	const toolCount =
		state.toolSubscriptions.length +
		state.bundleSubscriptions.length +
		state.modelSubscriptions.length +
		state.resources.length;

	return (
		<EditorProvider
			stageTool={
				mode === "create"
					? (tool) => {
							const entries = stateRef.current.toolSubscriptions;
							if (
								entries.filter((entry) => entry.draftTool).length >=
								MAX_DRAFT_TOOLS
							)
								throw new Error(TOOL_LIMIT_MESSAGE);
							const url = tool.websiteUrl && websiteKey(tool.websiteUrl);
							if (
								entries.some(
									(entry) =>
										entry.toolName.trim().toLowerCase() ===
											tool.name.toLowerCase() ||
										(url &&
											entry.draftTool?.websiteUrl &&
											websiteKey(entry.draftTool.websiteUrl) === url),
								)
							) {
								throw new Error("This tool is already in your stack.");
							}
							setToolSubscriptions([...entries, draftSubscription(tool)]);
						}
					: undefined
			}
			onResourceUpdate={handleResourceUpdate}
			onToolDescriptionUpdate={handleToolDescriptionUpdate}
			onBundleDescriptionUpdate={handleBundleDescriptionUpdate}
			onModelDescriptionUpdate={handleModelDescriptionUpdate}
		>
			<LookupDataSync
				tools={state.toolSubscriptions}
				models={state.modelSubscriptions}
				bundles={state.bundleSubscriptions}
			/>
			<div className="bg-bg-canvas">
				<GridBackground />
				<SignInDialog
					isOpen={state.showSignInDialog}
					onClose={() => setShowSignInDialog(false)}
					message="Please sign in to create your stack. Your work is saved locally and will be available when you return."
				/>
				<div className="relative z-10 mx-auto max-w-content flex flex-col">
					<div className="flex">
						<main className="flex-1 px-3 py-4 sm:px-6 sm:py-8 min-w-0">
							{/* Sticky Header with Title and Actions */}
							<header
								className={`sticky top-16 mb-6 sm:mb-12 py-3 sm:py-4 z-20 bg-bg-canvas border-b-2 border-stroke-subtle ${accentClassFor(state.accentPreset)}`}
							>
								<div className="flex items-center justify-between gap-2 sm:gap-4">
									<h1 className="text-xl sm:text-2xl md:text-3xl font-black tracking-tighter uppercase text-fg-primary">
										{mode === "create" ? "Create Stack" : "Update Stack"}
									</h1>

									<div className="flex items-center gap-2 sm:gap-3 flex-shrink-0">
										{mode === "edit" && initialValue?.slug && (
											<Link
												to="/stacks/$slug"
												params={{ slug: `${initialValue.slug}` }}
												target="_blank"
												className="hidden sm:inline-flex items-center gap-2 px-4 py-2 border-2 border-stroke-subtle font-mono text-xs uppercase tracking-wider text-fg-muted hover:border-fg-muted hover:text-fg-primary transition-colors cursor-pointer"
											>
												<ExternalLink className="size-4" />
												View Stack
											</Link>
										)}
										<button
											type="button"
											onClick={handleSave}
											disabled={state.saving || deleting}
											className="inline-flex items-center gap-2 px-3 py-2 sm:px-4 border-2 border-accent-lime bg-accent-lime font-mono text-xs font-bold uppercase tracking-wider text-accent-lime-contrast hover:bg-accent-lime-strong transition-colors disabled:opacity-50 cursor-pointer"
										>
											<Save className="size-4" />
											<span className="hidden sm:inline">
												{state.saving
													? "Saving..."
													: mode === "create"
														? guestSession
															? "Sign up & Create"
															: "Create Stack"
														: "Save"}
											</span>
										</button>
									</div>
								</div>

								{state.error && (
									<div className="mt-3 border-2 border-destructive/30 bg-destructive/10 p-3 font-mono text-sm text-destructive">
										{state.error}
									</div>
								)}
							</header>

							{state.restoredFromDraft && (
								<div className="mb-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 sm:gap-4 border-2 border-amber-500/30 bg-amber-500/10 p-3 font-mono text-sm text-amber-400">
									<span>Unsaved changes restored from your last session.</span>
									<div className="flex items-center gap-2 flex-shrink-0">
										<button
											type="button"
											onClick={revertDraft}
											className="px-3 py-1 border border-amber-500/40 text-xs font-bold uppercase tracking-wider hover:bg-amber-500/20 transition-colors cursor-pointer"
										>
											Revert
										</button>
										<button
											type="button"
											onClick={dismissDraft}
											className="px-3 py-1 text-xs font-bold uppercase tracking-wider text-fg-muted hover:text-fg-secondary transition-colors cursor-pointer"
										>
											Dismiss
										</button>
									</div>
								</div>
							)}

							{/* Sync comes before step 1: it fills in what the steps cannot. */}
							{mode === "edit" &&
								state.toolSubscriptions.some((t) => canSync(t.toolSlug)) && (
									<div className="mb-8 flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-stroke-subtle pb-8 sm:mb-12">
										<SyncCommand label={SYNC_LABEL_SYNC} />
										<span className="text-sm text-fg-muted">
											{SYNC_EDITOR_NOTE}
										</span>
										<span className="ml-auto">
											<SyncHowLink />
										</span>
									</div>
								)}

							{/* Stack Details Section */}
							<DetailsStep
								creator={actor}
								name={state.name}
								onNameChange={setName}
								oneLiner={state.oneLiner}
								onOneLinerChange={setOneLiner}
								accentPreset={state.accentPreset}
								onAccentPresetChange={setAccentPreset}
								pendingAvatar={state.pendingAvatar}
								onAvatarChange={setAvatar}
								isTeam={state.isTeam}
								onIsTeamChange={setIsTeam}
								teamSize={state.teamSize}
								onTeamSizeChange={setTeamSize}
								guestSession={guestSession}
							/>

							{/* HR between steps */}
							<hr className="my-8 sm:my-12 border-stroke-subtle" />

							{/* Projects Section */}
							<ProjectsStep
								mode={mode}
								stackId={initialValue?._id}
								projects={state.projects}
								onProjectsChange={setProjects}
							/>

							{/* HR between steps */}
							<hr className="my-8 sm:my-12 border-stroke-subtle" />

							{/* Workflow Section */}
							<div>
								<WorkflowStep
									description={state.description}
									onDescriptionChange={setDescription}
									onToolAdded={handleToolAdded}
									onModelAdded={handleModelAdded}
									stackResources={
										initialValue?._id
											? {
													stackId: String(initialValue._id),
													resources: state.resources,
												}
											: undefined
									}
								/>
							</div>
							{mode === "edit" && initialValue && (
								<section className="mt-10 mb-20 flex flex-wrap items-center justify-between gap-5 border-t border-stroke-subtle pt-6 sm:mt-12 lg:mb-0">
									<div>
										<h2 className="font-mono text-sm font-bold text-fg-primary">
											Delete this stack
										</h2>
										<p className="mt-1 text-sm text-fg-secondary">
											Permanently remove this stack and its synced usage.
										</p>
										{deleteError && (
											<p role="alert" className="mt-2 text-sm text-destructive">
												{deleteError}
											</p>
										)}
									</div>
									<Button
										type="button"
										variant="destructive"
										className="font-mono text-xs font-bold uppercase tracking-wider"
										disabled={state.saving || deleting}
										onClick={() => setConfirmDelete(true)}
									>
										<Trash2 className="size-4" />
										Delete stack
									</Button>
									<ConfirmDialog
										open={confirmDelete}
										closeOnEscape
										title="Delete stack?"
										description={`This permanently deletes “${initialValue.name}”, its synced usage, projects and unshared resources. Linked machines will stop syncing to this stack. You’ll keep your account. This can’t be undone.`}
										variant="danger"
										confirmLabel="Delete stack"
										loading={deleting}
										onConfirm={deleteStack}
										onClose={() => {
											if (!deleting) setConfirmDelete(false);
										}}
									/>
								</section>
							)}
						</main>
						<ToolsSidebar
							stackId={initialValue?._id}
							tools={state.toolSubscriptions}
							onToolsChange={setToolSubscriptions}
							bundles={state.bundleSubscriptions}
							onBundlesChange={setBundleSubscriptions}
							models={state.modelSubscriptions}
							onModelsChange={setModelSubscriptions}
							resources={state.resources}
							onResourcesChange={setResources}
							guestSession={guestSession}
							onSignInRequired={() => setShowSignInDialog(true)}
						/>
					</div>
				</div>
			</div>

			{/* Mobile sidebar overlay */}
			{mobileSidebarOpen && (
				<div
					style={{ position: "fixed", inset: 0, zIndex: 9999 }}
					className="lg:hidden"
				>
					<button
						type="button"
						style={{
							position: "absolute",
							inset: 0,
							background: "rgba(0,0,0,0.6)",
						}}
						onClick={() => setMobileSidebarOpen(false)}
						aria-label="Close sidebar"
					/>
					<div
						style={{
							position: "absolute",
							right: 0,
							top: 0,
							bottom: 0,
							width: "85vw",
							maxWidth: "384px",
						}}
						className="bg-bg-panel border-l-2 border-stroke-strong overflow-y-auto"
					>
						<div className="sticky top-0 z-10 flex items-center justify-between border-b border-stroke-subtle bg-bg-panel p-4">
							<span className="font-mono text-xs font-semibold uppercase tracking-wider text-fg-primary">
								Stack Items
							</span>
							<button
								type="button"
								onClick={() => setMobileSidebarOpen(false)}
								className="flex size-8 items-center justify-center text-fg-muted hover:text-fg-primary"
								aria-label="Close"
							>
								✕
							</button>
						</div>
						<ToolsSidebar
							stackId={initialValue?._id}
							tools={state.toolSubscriptions}
							onToolsChange={setToolSubscriptions}
							bundles={state.bundleSubscriptions}
							onBundlesChange={setBundleSubscriptions}
							models={state.modelSubscriptions}
							onModelsChange={setModelSubscriptions}
							resources={state.resources}
							onResourcesChange={setResources}
							guestSession={guestSession}
							onSignInRequired={() => setShowSignInDialog(true)}
							mobile
						/>
					</div>
				</div>
			)}

			{/* Mobile FAB to open sidebar */}
			<button
				type="button"
				onClick={() => setMobileSidebarOpen(true)}
				style={{
					position: "fixed",
					bottom: "5rem",
					right: "1rem",
					zIndex: 40,
				}}
				className="flex items-center gap-2 border-2 border-accent-lime bg-accent-lime px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-accent-lime-contrast shadow-[4px_4px_0_var(--stroke-strong)] transition-colors hover:bg-accent-lime-strong lg:hidden"
			>
				<Wrench className="size-4" />
				Tools
				{toolCount > 0 && (
					<span className="flex size-5 items-center justify-center bg-accent-lime-contrast text-accent-lime text-[10px] font-bold">
						{toolCount}
					</span>
				)}
			</button>
		</EditorProvider>
	);
}

export type { StackEditorProps };
