import {
	createFileRoute,
	useNavigate,
	useSearch,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { AuthForm } from "@/components/AuthForm";
import {
	handoff,
	pending,
	signInReturn,
} from "@/features/stack-editor/firstStackIntent";

export const Route = createFileRoute("/signin-create")({
	component: SignInCreatePage,
	validateSearch: (search) => ({
		finish: typeof search.finish === "string" ? search.finish : undefined,
	}),
	head: () => ({
		meta: [
			{ title: "Sign in | AI Stack" },
			{ name: "robots", content: "noindex" },
		],
	}),
});

function SignInCreatePage() {
	const { finish } = useSearch({ from: "/signin-create" });
	const navigate = useNavigate();
	useEffect(() => {
		// Verification can finish in another tab. Follow its receipt only.
		function onSaved(event: StorageEvent) {
			if (event.key !== pending || !finish) return;
			const saved = handoff();
			if (saved?.attempt === finish && saved.slug)
				void navigate({
					to: "/stacks/$slug",
					params: { slug: saved.slug },
					replace: true,
				});
		}
		window.addEventListener("storage", onSaved);
		return () => window.removeEventListener("storage", onSaved);
	}, [navigate, finish]);
	return (
		<main className="mx-auto max-w-md px-6 py-10">
			<h1 className="mb-6 text-3xl font-black uppercase tracking-tight">
				Save my stack
			</h1>
			<AuthForm defaultIsSignUp callbackURL={() => signInReturn(finish)} />
		</main>
	);
}
