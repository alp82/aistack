import { useEffect, useState } from "react";
import { AUTH_TOKEN_TIMEOUT_MS } from "./convex-auth";

type Auth = { isLoading: boolean; isAuthenticated: boolean };

// Convex tries the initial token and a forced refresh. Retries after that
// must not keep an anonymous miss pending or revive an old preview.
export function usePreviewResult<T extends { previewAs?: "owner" | "admin" }>(
	loaded: T | null,
	live: T | null | undefined,
	auth: Auth,
) {
	const [initial, setInitial] = useState(auth.isLoading && !!loaded?.previewAs);
	const waiting = initial && auth.isLoading && !!loaded?.previewAs;
	useEffect(() => {
		if (!waiting) {
			setInitial(false);
			return;
		}
		const timer = setTimeout(
			() => setInitial(false),
			2 * AUTH_TOKEN_TIMEOUT_MS,
		);
		return () => clearTimeout(timer);
	}, [waiting]);

	// An approved stack or the public subset of a mixed profile can arrive
	// at any time, including on sign-out.
	if (live && !live.previewAs) return live;
	if (!loaded?.previewAs && !live?.previewAs) {
		return live === undefined ? loaded : live;
	}
	// Keep the initial server render until the socket responds. A miss may
	// be anonymous, but it never authorizes showing a cached private result.
	if (waiting) return live === undefined ? loaded : undefined;
	return auth.isAuthenticated ? live : null;
}
