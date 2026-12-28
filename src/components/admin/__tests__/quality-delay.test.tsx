import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ConvexProvider, ConvexReactClient, useQuery } from "convex/react";
import { expect, it } from "vitest";
import { api } from "../../../../convex/_generated/api";
import { AdminActions } from "../AdminActions";
import { AdminQualityTab } from "../AdminQualityTab";

function Counts({ reviewOpen }: { reviewOpen: boolean }) {
	const quality = useQuery(api.admin.getQualityTabCount);
	const review = useQuery(api.admin.getReviewTabCount);
	const header = useQuery(api.admin.getPendingReviewCount);
	const pending = useQuery(api.admin.getPendingTools, reviewOpen ? {} : "skip");
	return <span>{[quality, review, header, pending?.length].join("/")}</span>;
}

// Only the transport is simulated. Convex owns subscriptions, optimistic
// updates, replay of overlapping writes and rollback.
it.each([
	{ switchTabs: false, unmark: "none" },
	{ switchTabs: true, unmark: "none" },
	{ switchTabs: false, unmark: "before mark" },
	{ switchTabs: false, unmark: "after mark" },
])(
	"keeps Alpha spared after Beta changes and the mark fails (switch tabs: %s)",
	async ({ switchTabs, unmark }) => {
		const held = unmark !== "none";
		const rows = ["First", "Second", "Third"].map((name, i) => ({
			_id: name,
			name,
			slug: name,
			_creationTime: 3 - i,
			oneLiner: "Notes",
		}));
		const results: Record<string, unknown> = {
			"admin:getHiddenStacks": held ? rows.slice(1) : rows,
			"admin:getFlaggedStacks": [],
			"admin:getLowQualityStacks": held
				? [{ ...rows[0], publicationHold: true }]
				: [],
			"admin:getQualityTabCount": held ? 2 : 3,
			"admin:getReviewTabCount": 2,
			"admin:getPendingReviewCount": held ? 4 : 5,
			"admin:getPendingTools": [{ _id: "tool" }, { _id: "alpha" }],
			"admin:getQualityUsage": [
				{ slug: "writer", count: 1 },
				{ slug: "alpha", count: 1 },
			],
		};
		const requests: number[] = [];
		const sent: unknown[] = [];
		let rejected = false;
		let usageReads = 0;
		const ids = new Map<string, number>();
		let finishUnmark: () => void;
		let updateDetail: () => void;
		let reply: (message: unknown) => void;
		class Transport {
			onopen!: () => void;
			onmessage!: (e: { data: string }) => void;
			onclose?: () => void;
			version = { querySet: 0, ts: "AAAAAAAAAAA=", identity: 0 };
			constructor() {
				reply = (message) => this.onmessage({ data: JSON.stringify(message) });
				finishUnmark = () => {
					const ts = "AQAAAAAAAAA=";
					reply({
						type: "MutationResponse",
						success: true,
						requestId: requests[0],
						result: null,
						ts,
						logLines: [],
					});
					const startVersion = this.version;
					this.version = { ...this.version, ts };
					const updates = {
						"admin:getHiddenStacks": rows,
						"admin:getLowQualityStacks": [],
						"admin:getQualityTabCount": 3,
						"admin:getPendingReviewCount": 5,
					};
					reply({
						type: "Transition",
						startVersion,
						endVersion: this.version,
						modifications: Object.entries(updates).map(([path, value]) => ({
							type: "QueryUpdated",
							queryId: ids.get(path),
							value,
							journal: null,
							logLines: [],
						})),
					});
				};
				queueMicrotask(() => this.onopen());
			}
			close() {
				this.onclose?.();
			}
			send(data: string) {
				const msg = JSON.parse(data);
				if (msg.type === "Mutation") {
					requests.push(msg.requestId);
					sent.push(msg.args[0]);
				}
				if (msg.type !== "ModifyQuerySet") return;
				const startVersion = this.version;
				const endVersion = { ...startVersion, querySet: msg.newVersion };
				this.version = endVersion;
				const modifications = msg.modifications.map(
					(q: {
						type: string;
						queryId: number;
						udfPath: string;
						args: { stackId: string }[];
					}) => {
						if (q.type === "Remove")
							return { type: "QueryRemoved", queryId: q.queryId };
						ids.set(q.udfPath, q.queryId);
						if (q.udfPath === "admin:getQualityUsage") usageReads++;
						const value =
							q.udfPath === "admin:getQualityDetails"
								? {
										tools:
											q.args[0].stackId === "First"
												? [
														{
															toolId: "tool",
															name: "Beta",
															slug: "writer",
															reviewStatus: rejected ? "rejected" : "pending",
														},
														{
															toolId: "alpha",
															slug: "alpha",
															name: "Alpha",
															reviewStatus: "pending",
														},
													]
												: [],
										projectCount: 2,
									}
								: results[q.udfPath];
						if (
							q.udfPath === "admin:getQualityDetails" &&
							q.args[0].stackId === "First"
						) {
							updateDetail = () =>
								reply({
									type: "Transition",
									startVersion: this.version,
									endVersion: this.version,
									modifications: [
										{
											type: "QueryUpdated",
											queryId: q.queryId,
											value: {
												projectCount: 2,
												tools: [
													{
														toolId: "alpha",
														name: "Alpha",
														slug: "alpha",
														reviewStatus: "pending",
													},
													{
														toolId: "tool",
														name: "Beta",
														slug: "writer",
														reviewStatus: "rejected",
													},
												],
											},
											journal: null,
											logLines: [],
										},
									],
								});
						}
						return {
							type: "QueryUpdated",
							queryId: q.queryId,
							value,
							journal: null,
							logLines: [],
						};
					},
				);
				queueMicrotask(() =>
					reply({
						type: "Transition",
						startVersion,
						endVersion,
						modifications,
					}),
				);
			}
		}
		const client = new ConvexReactClient("http://127.0.0.1:3210", {
			webSocketConstructor: Transport as unknown as typeof WebSocket,
			logger: false,
		});
		const page = (reviewOpen = false) => (
			<ConvexProvider client={client}>
				<AdminActions>
					<Counts reviewOpen={reviewOpen} />
					{!reviewOpen && <AdminQualityTab />}
				</AdminActions>
			</ConvexProvider>
		);
		const view = render(page());
		try {
			if (held)
				fireEvent.click(await screen.findByText("Remove Low Quality Flag"));
			await screen.findByText("Mark Low Quality + reject 2 tools");
			expect(screen.getByText("3/2/5/")).toBeInTheDocument();
			fireEvent.click(screen.getByLabelText("Reject Alpha"));
			if (unmark === "before mark") {
				await act(async () => {
					await Promise.resolve();
					finishUnmark();
				});
				expect(screen.getByLabelText("Reject Alpha")).not.toBeChecked();
			}
			fireEvent.click(screen.getByText("Mark Low Quality + reject 1 tool"), {
				detail: 1,
			});
			if (unmark === "after mark")
				await act(async () => {
					await Promise.resolve();
					finishUnmark();
				});
			const offset = held ? 1 : 0;
			expect(sent[offset]).toEqual({
				stackId: "First",
				reject: [{ toolId: "tool", pending: true, others: 0 }],
			});
			const section = screen.getByText("Low Quality Stacks").closest("section");
			if (!section) throw new Error("Missing low quality section");
			expect(within(section).getByText("Beta")).toBeInTheDocument();
			expect(screen.getByText("2/1/3/")).toBeInTheDocument();
			fireEvent.click(screen.getAllByText("Mark Low Quality")[0], {
				detail: 2,
			});
			fireEvent.click(screen.getAllByText("Approve")[0]);
			expect(requests).toHaveLength(2 + offset);
			expect(screen.getByText("1/1/2/")).toBeInTheDocument();
			if (switchTabs) {
				view.rerender(page(true));
				await screen.findByText("1/1/2/1");
			}
			rejected = true;
			if (!switchTabs)
				await act(async () => {
					await Promise.resolve();
					updateDetail();
				});
			await act(async () =>
				reply({
					type: "MutationResponse",
					success: false,
					requestId: requests[offset],
					result: "Usage changed",
					errorData: "Usage changed",
					logLines: [],
				}),
			);
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"First: Usage changed",
			);
			expect(
				screen.getByText(switchTabs ? "2/2/4/2" : "2/2/4/"),
			).toBeInTheDocument();
			view.rerender(page());
			await screen.findByText("rejected");
			expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual([
				"First",
				"Third",
			]);
			expect(screen.getByLabelText("Reject Alpha")).not.toBeChecked();
			expect(screen.queryByLabelText("Reject Beta")).toBeNull();
			expect(usageReads).toBe(2);
			fireEvent.click(screen.getAllByText("Mark Low Quality")[0]);
			expect(sent[2 + offset]).toEqual({ stackId: "First" });
		} finally {
			view.unmount();
			await client.close();
		}
	},
);
