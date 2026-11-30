import { convexQuery } from "@convex-dev/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";

export async function loadActivityBand(client: QueryClient) {
	const asOf = await client.fetchQuery({
		...convexQuery(api.activityFeed.bandClock, {}),
		staleTime: 0,
	});
	const band = await client.ensureQueryData(
		convexQuery(api.activityFeed.band, { asOf }),
	);
	return { asOf, band };
}

export function useActivityBand(
	loaded: Awaited<ReturnType<typeof loadActivityBand>>,
) {
	const asOf = useQuery(api.activityFeed.bandClock, {}) ?? loaded.asOf;
	return useQuery(api.activityFeed.band, { asOf }) ?? loaded.band;
}
