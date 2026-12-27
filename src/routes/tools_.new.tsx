import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { ArrowLeft } from "lucide-react";
import { MARKED_STACK_MESSAGE } from "@/lib/toolSubmission";
import { api } from "../../convex/_generated/api";
import { AddToolForm } from "../components/AddToolModal";
import { GridBackground } from "../components/GridBackground";
import { PageHeader } from "../components/PageHeader";
import { seoMeta } from "../lib/seo";

export const Route = createFileRoute("/tools_/new")({
	ssr: false,
	component: NewToolPage,
	head: () => ({
		meta: seoMeta({
			title: "Add New Tool - AI Stack",
			description: "Submit a new AI tool to the AI Stack directory.",
			noindex: true,
		}),
	}),
});

function NewToolPage() {
	const navigate = useNavigate();
	const canSubmit = useQuery(api.tools.canSubmit);
	const stacks = useQuery(
		api.stacks.listMine,
		canSubmit === false ? {} : "skip",
	);

	return (
		<div className="mx-6 min-h-screen bg-bg-canvas">
			<GridBackground />

			<div className="relative z-10 max-w-content mx-auto py-24">
				<PageHeader
					label="TOOLS"
					title="Add a tool"
					action={{
						label: "Back to Tools",
						icon: <ArrowLeft size={18} />,
						onClick: () => navigate({ to: "/tools" }),
					}}
				/>

				<div className="mt-12 border-2 border-stroke-strong bg-bg-panel p-8 shadow-[6px_6px_0_var(--stroke-strong)]">
					{canSubmit === undefined ||
					(canSubmit === false && stacks === undefined) ? (
						<p>Checking your stacks...</p>
					) : canSubmit === null ? (
						<div className="space-y-4">
							<h2 className="text-2xl font-bold text-fg-primary">
								Sign in to submit a tool
							</h2>
							<Link
								to="/signin"
								search={{ redirect: "/tools/new" }}
								className="inline-flex bg-accent-lime px-5 py-3 font-mono text-sm font-bold uppercase text-accent-lime-contrast hover:bg-accent-lime-strong"
							>
								Sign in
							</Link>
						</div>
					) : canSubmit ? (
						<AddToolForm
							onCancel={() => navigate({ to: "/tools" })}
							onToolCreated={() => navigate({ to: "/tools" })}
						/>
					) : stacks?.length ? (
						<div className="space-y-4">
							<p className="max-w-xl text-fg-secondary">
								{MARKED_STACK_MESSAGE}
							</p>
							<a
								className="font-mono text-accent-lime underline"
								href="https://discord.gg/5y4fpyahaF"
							>
								Open AI Stack Discord
							</a>
						</div>
					) : (
						<div className="space-y-4">
							<h2 className="text-2xl font-bold text-fg-primary">
								Create a stack first
							</h2>
							<p className="max-w-xl text-fg-secondary">
								You need a saved stack to submit a new tool. If your tool is
								missing from the catalog, add it while building your stack.
								We’ll submit it for review when you save.
							</p>
							<Link
								to="/stacks/new"
								className="inline-flex bg-accent-lime px-5 py-3 font-mono text-sm font-bold uppercase text-accent-lime-contrast hover:bg-accent-lime-strong"
							>
								Create a stack
							</Link>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
