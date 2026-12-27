import { authClient } from "@/lib/auth-client";

export const pending = "first-stack-intent";
type Intent = {
	attempt: string;
	startedAt: number;
	previousSessionId?: string | null;
	finish?: string;
	creatorId?: string;
	count?: number;
	slug?: string;
};

export function handoff(): Intent | null {
	try {
		return JSON.parse(localStorage.getItem(pending) ?? "null");
	} catch {
		return null;
	}
}

export function recent(intent: Intent) {
	const age = Date.now() - intent.startedAt;
	return age >= 0 && age < 15 * 60_000;
}

// Only the auth callback gets the return nonce. Opening the sign-in page
// or signing in elsewhere cannot complete the draft.
export async function signInReturn(attempt?: string) {
	if (!attempt) return "/stacks/new";
	// Snapshot at submit, including session changes in other tabs. Null means
	// signed out. A failed read leaves the snapshot absent and requires a tap.
	const before = await authClient.getSession().catch(() => undefined);
	const previousSessionId =
		before && !before.error ? (before.data?.session.id ?? null) : undefined;
	const intent = handoff();
	if (intent?.attempt !== attempt || intent.creatorId || !recent(intent))
		return "/stacks/new";
	const finish = crypto.randomUUID();
	localStorage.setItem(
		pending,
		JSON.stringify({ ...intent, finish, previousSessionId }),
	);
	return `/stacks/new?finish=${finish}`;
}
