import type { ConvexQueryClient } from "@convex-dev/react-query";
import { ConvexProviderWithAuth } from "convex/react";
import { TanStackDevtools } from "@tanstack/react-devtools";
import type { QueryClient } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	type ErrorComponentProps,
	HeadContent,
	Link,
	Outlet,
	Scripts,
	useRouteContext,
} from "@tanstack/react-router";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { createServerFn } from "@tanstack/react-start";
import { AlertCircle, Home } from "lucide-react";
import { Footer } from "../components/Footer";
import Header from "../components/Header";
import { RouteError } from "../components/RouteError";
import PosthogProvider from "../integrations/posthog/provider";
import TanStackQueryDevtools from "../integrations/tanstack-query/devtools";
import { getToken } from "../lib/auth-server";
import { useRecordView } from "../lib/useRecordView";
import {
	AUTH_TOKEN_TIMEOUT_MS,
	useConvexAuthFromBetterAuth,
	withTimeoutToNull,
} from "../lib/convex-auth";
import { ThemeProvider } from "../lib/theme";
import appCss from "../styles.css?url";

const getAuth = createServerFn({ method: "GET" }).handler(async () => {
	return await getToken();
});

interface MyRouterContext {
	queryClient: QueryClient;
	convexQueryClient: ConvexQueryClient;
}

export const Route = createRootRouteWithContext<MyRouterContext>()({
	head: () => ({
		meta: [
			{
				charSet: "utf-8",
			},
			{
				name: "viewport",
				content: "width=device-width, initial-scale=1",
			},
			{
				title: "AI Stack - See What Real Builders Use to Ship",
			},
		],
		links: [
			{
				rel: "preconnect",
				href: "https://convex.aistack.to",
			},
			{
				rel: "preconnect",
				href: "https://fonts.gstatic.com",
				crossOrigin: "anonymous",
			},
			{
				rel: "preconnect",
				href: "https://a.aistack.to",
			},
			{
				rel: "stylesheet",
				href: appCss,
			},
			{
				rel: "icon",
				type: "image/x-icon",
				href: "/favicon.ico?v=2",
			},
			{
				rel: "icon",
				type: "image/png",
				sizes: "16x16",
				href: "/favicon-16x16.png?v=2",
			},
			{
				rel: "icon",
				type: "image/png",
				sizes: "32x32",
				href: "/favicon-32x32.png?v=2",
			},
			{
				rel: "apple-touch-icon",
				sizes: "180x180",
				href: "/apple-touch-icon.png?v=2",
			},
			{
				rel: "manifest",
				href: "/site.webmanifest?v=2",
			},
		],
	}),
	beforeLoad: async (ctx) => {
		const token = await ctx.context.queryClient.ensureQueryData({
			queryKey: ["auth-token"],
			// Bounded so a hung token endpoint can never stall the SSR HTML
			// response; a rejected server-fn call also degrades to null.
			queryFn: async () =>
				(await withTimeoutToNull(getAuth(), AUTH_TOKEN_TIMEOUT_MS)) ?? null,
			staleTime: Number.POSITIVE_INFINITY,
		});
		if (token) {
			ctx.context.convexQueryClient.serverHttpClient?.setAuth(token);
		}
		return {
			isAuthenticated: !!token,
			token,
		};
	},
	component: RootComponent,
	errorComponent: RootError,
	notFoundComponent: NotFound,
});

function RootComponent() {
	const context = useRouteContext({ from: Route.id });
	const useAuth = useConvexAuthFromBetterAuth(context.token);
	// The site-wide counter (#132). One visitor counts once per UTC day across
	// the whole site, under the sentinel target `global` - the number the
	// admin-only Views tab reads. Fired from the root so EVERY page counts;
	// until this call existed the sentinel had a writer capability and no
	// caller, and the counter stayed empty.
	useRecordView("aggregate", "global");
	return (
		<ConvexProviderWithAuth
			client={context.convexQueryClient.convexClient}
			useAuth={useAuth}
		>
			<PosthogProvider>
				<RootDocument>
					<Outlet />
				</RootDocument>
			</PosthogProvider>
		</ConvexProviderWithAuth>
	);
}

function AppShell({ children }: { children: React.ReactNode }) {
	return (
		<>
			<Header />
			<div className="pb-14 md:pb-0">{children}</div>
			<Footer />
		</>
	);
}

function RootDocument({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en" className="dark" suppressHydrationWarning>
			<head>
				<HeadContent />
				<script
					dangerouslySetInnerHTML={{
						__html: `(function(){try{var t=localStorage.getItem('aistack-theme');if(t==='light'||t==='dark'){document.documentElement.className=t}}catch(e){}})()`,
					}}
				/>
				<script
					src="https://a.alperortac.com/api/script.js"
					data-site-id="e0da2b31889a"
					defer
				/>
			</head>
			<body
				className="bg-bg-canvas min-h-screen flex flex-col"
				suppressHydrationWarning
			>
				<ThemeProvider>
					<AppShell>{children}</AppShell>
				</ThemeProvider>
				<TanStackDevtools
					config={{
						position: "bottom-right",
					}}
					plugins={[
						{
							name: "Tanstack Router",
							render: <TanStackRouterDevtoolsPanel />,
						},
						TanStackQueryDevtools,
					]}
				/>
				<Scripts />
			</body>
		</html>
	);
}

// The root's own error replaces RootComponent, so it has to bring the
// document along. Child routes use the router's defaultErrorComponent and
// keep the header and footer.
function RootError(props: ErrorComponentProps) {
	return (
		<RootDocument>
			<RouteError {...props} />
		</RootDocument>
	);
}

function NotFound() {
	return (
		<RootDocument>
			<div className="min-h-screen bg-bg-canvas">
				<div className="flex items-center justify-center px-4 py-32">
					<div className="max-w-2xl border-[3px] border-stroke-strong bg-bg-panel p-8 text-center shadow-[6px_6px_0_var(--stroke-strong)]">
						<AlertCircle className="mx-auto mb-4 size-12 text-destructive" />
						<h1 className="mb-2 text-2xl font-bold text-fg-primary">
							Page Not Found
						</h1>
						<p className="mb-8 text-sm text-fg-secondary">
							The page you're looking for doesn't exist.
						</p>
						<Link
							to="/"
							className="inline-flex items-center gap-2 border-2 border-accent-lime bg-accent-lime px-5 py-3 font-mono text-sm font-semibold uppercase tracking-[0.1em] text-accent-lime-contrast transition-colors hover:bg-accent-lime-strong"
						>
							<Home className="size-4" />
							Go Home
						</Link>
					</div>
				</div>
			</div>
		</RootDocument>
	);
}
