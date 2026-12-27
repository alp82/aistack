import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useConvexAuth, useQuery } from "convex/react";
import { ProfileEfficiencyPreview } from "@/features/efficiency/TokenEfficiency";
import { ProfilePage } from "@/features/profile/ProfilePage";
import { OwnerViewsPanel } from "@/features/view-analytics/OwnerViewsPanel";
import { seoMeta } from "@/lib/seo";
import { usePreviewResult } from "@/lib/usePreviewResult";
import { useRecordView } from "@/lib/useRecordView";
import { FollowUserLinks } from "@/lib/userLink";
import { api } from "../../convex/_generated/api";

/**
 * Public creator profile at `/@<handle>` (e.g. /@alper-ortac). The dynamic
 * `$creator` param must carry the leading `@` - any other single-segment
 * path 404s, so profile URLs can't shadow future root routes.
 */
export const Route = createFileRoute("/$creator")({
	beforeLoad: ({ params }) => {
		if (!params.creator.startsWith("@")) throw notFound();
	},
	loader: async ({ context, params }) => {
		const handle = params.creator.slice(1);
		const data = await context.queryClient.fetchQuery({
			...convexQuery(api.creators.getByHandle, { handle }),
			staleTime: 0,
		});
		return { data };
	},
	head: ({ loaderData }) => {
		const profile = loaderData?.data?.profile;
		if (!profile) {
			return {
				meta: seoMeta({
					title: "Profile - AI Stack",
					description: "Creator profile on AI Stack.",
					noindex: true,
				}),
			};
		}
		return {
			meta: seoMeta({
				title: `${profile.name} (@${profile.handle}) - AI Stack`,
				description:
					profile.bio ??
					`${profile.name}'s AI stacks - the tools, costs, and workflows they run.`,
				url: `/@${profile.handle}`,
				noindex: !loaderData?.data?.hasIndexableStack,
			}),
		};
	},
	headers: () => ({ "Cache-Control": "private, no-store" }),
	component: CreatorProfileRoute,
});

function CreatorProfileRoute() {
	const { creator } = Route.useParams();
	const handle = creator.slice(1);
	const { data: loaded } = Route.useLoaderData();
	const live = useQuery(api.creators.getByHandle, { handle });
	const data = usePreviewResult(loaded, live, useConvexAuth());
	// Client-only owner query - never part of the SSR payload, so the shared
	// cache can't seed with an owner view.
	const ownProfile = useQuery(api.creators.getOwnProfileView, { handle });
	// Deduped daily visitors (#78). Before the early returns below, because a
	// hook cannot be called conditionally.
	useRecordView("creator", data?.profile._id);

	if (data === undefined) {
		return (
			<div className="flex min-h-screen items-center justify-center bg-bg-canvas">
				<div className="font-mono text-sm text-fg-muted">
					Loading profile...
				</div>
			</div>
		);
	}

	if (data === null) {
		return (
			<div className="flex min-h-screen items-center justify-center bg-bg-canvas">
				<div className="text-center">
					<h1 className="mb-4 text-2xl font-bold text-fg-primary">
						Profile not found
					</h1>
					<Link
						to="/"
						className="font-mono text-sm text-accent-lime hover:text-accent-lime-strong"
					>
						← Back to home
					</Link>
				</div>
			</div>
		);
	}

	return (
		<FollowUserLinks value={data.followUserLinks}>
			<ProfilePage
				profile={data.profile}
				stacks={data.stacks}
				ownProfile={ownProfile ?? null}
				// ProfilePage renders this only for the owner, so a visitor never
				// mounts the panel and never fires its query (#112).
				ownerViewsSlot={
					<>
						<ProfileEfficiencyPreview />
						<OwnerViewsPanel />
					</>
				}
			/>
		</FollowUserLinks>
	);
}
