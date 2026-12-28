import { type ConvexReactClient, useConvex } from "convex/react";
import type { FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import {
	type ComponentPropsWithoutRef,
	createContext,
	type ReactNode,
	useContext,
	useState,
} from "react";

type Keep = (client: ConvexReactClient) => () => void;
export function retain(
	...queries: FunctionReference<"query", "public", Record<string, never>>[]
): Keep {
	return (client) => {
		const releases = queries.map((query) =>
			client.watchQuery(query, {}).onUpdate(() => {}),
		);
		return () => {
			for (const release of releases) release();
		};
	};
}
export function failureMessage(error: unknown) {
	if (error instanceof ConvexError && typeof error.data === "string")
		return error.data;
	return error instanceof Error ? error.message : "Could not save changes.";
}
type Choices = Record<string, Record<string, boolean>>;
type Draft = {
	headline: string;
	summary: string;
	saving?: boolean;
	error?: string;
	topicError?: string;
};

function useActions(client?: ConvexReactClient) {
	const [usageRevision, refreshUsage] = useState(0);
	const [choices, setChoices] = useState<Choices>({});
	const [drafts, setDrafts] = useState<Record<string, Draft>>({});
	const [error, setError] = useState("");
	const [savingId, setSavingId] = useState<string>();
	const report = (name: string, err: unknown) =>
		setError(`${name}: ${failureMessage(err)}`);
	// Replay needs the original query even after the tab unmounts. Retain
	// its existing subscription only for the lifetime of this mutation.
	async function run(
		name: string,
		action: () => Promise<unknown>,
		keep?: Keep,
	) {
		const release = client && keep?.(client);
		setError("");
		try {
			await action();
			return true;
		} catch (err) {
			report(name, err);
			return false;
		} finally {
			release?.();
		}
	}
	return {
		usageRevision,
		refreshUsage,
		clearError: () => setError(""),
		choices,
		setChoices,
		drafts,
		setDrafts,
		error,
		report,
		run,
		savingId,
		setSavingId,
	};
}
const Actions = createContext<ReturnType<typeof useActions> | null>(null);
export function useAdminActions() {
	const actions = useContext(Actions);
	if (!actions) throw new Error("Missing admin action provider");
	return actions;
}
export function AdminTabButton(props: ComponentPropsWithoutRef<"button">) {
	const { savingId, drafts } = useAdminActions();
	const saving =
		!!savingId || Object.values(drafts).some((draft) => draft.saving);
	return (
		<button type="button" {...props} disabled={saving || props.disabled} />
	);
}
export function AdminActions({
	children,
	navigation,
}: {
	children: ReactNode;
	navigation?: ReactNode;
}) {
	const actions = useActions(useConvex());
	return (
		<Actions.Provider value={actions}>
			{navigation}
			{actions.error && (
				<p
					role="alert"
					className="mx-auto max-w-6xl px-4 py-4 font-mono text-sm text-destructive"
				>
					{actions.error}
				</p>
			)}
			{children}
		</Actions.Provider>
	);
}
export const ReviewSave = createContext<{
	saving: (busy: boolean) => void;
	failed: (err: unknown) => void;
} | null>(null);
