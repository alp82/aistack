/**
 * The pulse must be in the FIRST HTML, not painted in after hydration.
 *
 * The hero is what a first-time visitor reads above the featured stacks, and a
 * crawler reads nothing else. The visible count animates in (#147), so the
 * canonical reading rides an sr-only sentence - these assertions pin that the
 * figures, the latest line and real SVG marks all arrive server-rendered.
 */

import { act } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { ActivityPage } from "../ActivityPage";
import { PulseBand } from "../PulseBand";
import { PulseHero } from "../PulseHero";
import { band, NOW, stream, syncRow } from "./fixture";

vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
}));

describe("server rendering", () => {
	test("the hero's reading, latest line and chart all arrive complete", () => {
		// renderToString separates JSX expressions with comment nodes; strip them
		// so the assertions read the sentence the way a crawler does.
		const html = renderToString(
			<PulseHero band={band({ rows: [syncRow()] })} />,
		).replaceAll("<!-- -->", "");

		// The sr-only canonical sentence carries every figure.
		expect(html).toContain("512M tokens measured in the last 24 hours");
		expect(html).toContain("596 sessions");
		expect(html).toContain("Tokens since you opened this page");
		// The whole feed, one line.
		expect(html).toContain("latest:");
		expect(html).toContain("AI Stack");
		// The trend chart is a real path, not a wrapper waiting to be measured.
		expect(html).toContain("<path");
	});

	test("relative time ships as words and as a machine-readable moment", () => {
		const html = renderToString(
			<PulseHero band={band({ rows: [syncRow()] })} />,
		);
		expect(html).toContain("<time");
		expect(html).toContain("ago");
		expect(html).toContain('class="md:hidden"');
		expect(html).toContain('class="hidden md:inline"');
	});

	test("the /activity band still arrives with numbers and watermark", () => {
		const html = renderToString(<PulseBand band={band()} />);
		expect(html).toContain("512M");
		expect(html).toContain("tokens measured");
		expect(html).toContain("<path");
	});
});

test("activity keeps the same day headings when hydrated across time zones", async () => {
	const rows = [
		syncRow({ at: Date.parse("2026-08-05T00:30:00Z") }),
		syncRow({ at: Date.parse("2026-08-04T23:30:00Z") }),
	];
	const page = (
		<ActivityPage
			band={band()}
			stream={stream({ rows })}
			filter="all"
			nowMs={NOW}
			onFilter={() => {}}
			onOlder={() => {}}
		/>
	);
	const container = document.createElement("div");
	const errors: unknown[] = [];
	let root: ReturnType<typeof hydrateRoot> | undefined;
	try {
		vi.stubEnv("TZ", "UTC");
		container.innerHTML = renderToString(page);
		expect(container.textContent).toContain("11 hours ago");
		const heading = container.querySelector("h1");
		vi.stubEnv("TZ", "Europe/Berlin");
		await act(async () => {
			root = hydrateRoot(container, page, {
				onRecoverableError: (error) => errors.push(error),
			});
		});
		expect(errors).toEqual([]);
		expect(container.querySelector("h1")).toBe(heading);
		expect(container.textContent).toContain("YESTERDAY");
	} finally {
		await act(async () => root?.unmount());
		vi.unstubAllEnvs();
	}
});
