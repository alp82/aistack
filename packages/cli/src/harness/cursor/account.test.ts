import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
	type Account,
	existingAccount,
	fetchWindow,
	KEYCHAIN_NOTICE,
	keychainNotice,
} from "./account.js";
import usagePage from "./fixtures/usage-page.json";
import { sealForMac } from "./fixtures.js";
import type { KeychainRead } from "./keychain.js";

const directories: string[] = [];
afterEach(async () => {
	for (const d of directories.splice(0))
		await rm(d, { recursive: true, force: true });
});
const account = { scope: "synthetic-account", cookie: "synthetic-cookie" };
const from = Date.UTC(2026, 8, 10);
const to = from + 86_400_000;

it("reads 10000 account events in ten requests", async () => {
	const events = Array.from({ length: 10_000 }, (_, i) => ({
		...usagePage.usageEventsDisplay[0],
		id: String(i),
	}));
	const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
		const { page, pageSize } = JSON.parse(String(init?.body));
		return Response.json({
			usageEventsDisplay: events.slice((page - 1) * pageSize, page * pageSize),
			totalUsageEventsCount: events.length,
		});
	});
	expect(await fetchWindow(account, from, to, fetcher)).toHaveLength(
		events.length,
	);
	expect(fetcher).toHaveBeenCalledTimes(10);
});

it.each([{}, { totalUsageEventsCount: 0 }])(
	"accepts Cursor's empty usage window %j",
	async (payload) => {
		expect(
			await fetchWindow(account, from, to, async () => Response.json(payload)),
		).toEqual([]);
	},
);

it("accepts a count-only terminal page after a full page without a count", async () => {
	const events = Array.from({ length: 1000 }, (_, i) => ({
		...usagePage.usageEventsDisplay[0],
		id: String(i),
	}));
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ usageEventsDisplay: events }))
		.mockResolvedValueOnce(Response.json({ totalUsageEventsCount: 1000 }));
	expect(await fetchWindow(account, from, to, fetcher)).toHaveLength(1000);
});

it.each([{}, { totalUsageEventsCount: 1001 }, { totalUsageEventsCount: 0 }])(
	"rejects an omitted array that contradicts earlier counts: %j",
	async (payload) => {
		const events = Array.from({ length: 1000 }, (_, i) => ({
			...usagePage.usageEventsDisplay[0],
			id: String(i),
		}));
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({
					usageEventsDisplay: events,
					totalUsageEventsCount: 1001,
				}),
			)
			.mockResolvedValueOnce(Response.json(payload));
		await expect(fetchWindow(account, from, to, fetcher)).rejects.toThrow();
	},
);

it("preserves two equal-timestamp ID-less events from qualified JSON and omits absent/cloud joins", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValue(Response.json(usagePage));
	const rows = await fetchWindow(account, from, to, fetcher);
	expect(rows).toHaveLength(2);
	expect(rows.map((r) => r.buckets.input)).toEqual([100, 80]);
	expect(rows[0].buckets.cacheWrite).toBe(40);
	expect(rows[1].buckets.cacheWrite).toBeUndefined();
	const [, request] = fetcher.mock.calls[0];
	expect(request?.redirect).toBe("error");
	expect(JSON.parse(String(request?.body))).toEqual({
		startDate: from,
		endDate: to - 1,
		page: 1,
		pageSize: 1000,
	});
});
it("deduplicates native IDs without deduplicating identical ID-less events", async () => {
	const event = usagePage.usageEventsDisplay[0];
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			usageEventsDisplay: [
				{ ...event, id: "a" },
				{ ...event, id: "a" },
				event,
				event,
			],
		}),
	);
	expect(await fetchWindow(account, from, to, fetcher)).toHaveLength(3);
});
it("rejects repeated pages, later-page failure, inconsistent totals and malformed token buckets", async () => {
	const events = Array.from({ length: 1000 }, (_, i) => ({
		...usagePage.usageEventsDisplay[0],
		id: String(i),
	}));
	const repeat = vi
		.fn<typeof fetch>()
		.mockImplementation(async () =>
			Response.json({ usageEventsDisplay: events }),
		);
	await expect(fetchWindow(account, from, to, repeat)).rejects.toThrow(
		"Repeated",
	);
	const fail = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({
				usageEventsDisplay: events,
				totalUsageEventsCount: 1001,
			}),
		)
		.mockResolvedValueOnce(new Response("", { status: 401 }));
	await expect(fetchWindow(account, from, to, fail)).rejects.toThrow(
		"unavailable",
	);
	const malformed = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			usageEventsDisplay: [{ ...events[0], tokenUsage: { inputTokens: -1 } }],
		}),
	);
	await expect(fetchWindow(account, from, to, malformed)).rejects.toThrow(
		"bucket",
	);
});
it("reuses only a synthetic existing SQLite login, identifies account changes and tolerates missing auth", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "cursor-auth-"));
	directories.push(dir);
	const root = path.join(dir, "workspaceStorage");
	await mkdir(path.join(dir, "globalStorage"));
	expect(await existingAccount(root)).toBeNull();
	const db = new DatabaseSync(path.join(dir, "globalStorage", "state.vscdb"));
	db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
	const token = (sub: string) =>
		`header.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.signature`;
	const put = (sub: string) =>
		db
			.prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
			.run("cursorAuth/accessToken", token(sub));
	// Only a usable sign-in has a scope and a cookie.
	const read = async () => (await existingAccount(root)) as Account | null;
	put("auth0|synthetic-one");
	const first = await read();
	expect(first?.cookie).toBe(
		`synthetic-one%3A%3A${token("auth0|synthetic-one")}`,
	);
	expect(first?.scope).not.toContain("synthetic");
	// Cursor renews its own login; the next read uses the replacement token
	// without changing this account's cache scope or asking for authentication.
	const renewed = `${token("auth0|synthetic-one")}-renewed`;
	db.prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)").run(
		"cursorAuth/accessToken",
		renewed,
	);
	const refreshed = await read();
	expect(refreshed?.scope).toBe(first?.scope);
	expect(refreshed?.cookie).toBe(`synthetic-one%3A%3A${renewed}`);
	put("auth0|synthetic-two");
	expect((await read())?.scope).not.toBe(first?.scope);
	db.close();
});

it("names a sign-in Cursor stores encrypted or unreadable instead of reading it as signed out", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "cursor-auth-"));
	directories.push(dir);
	const root = path.join(dir, "workspaceStorage");
	await mkdir(path.join(dir, "globalStorage"));
	const db = new DatabaseSync(path.join(dir, "globalStorage", "state.vscdb"));
	db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
	const put = (value: string) =>
		db
			.prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
			.run("cursorAuth/accessToken", value);
	// Cursor's `cursor_auth_token_encryption_at_rest` gate writes the token as
	// `cursor-safe-storage:v1:` plus base64 of Electron safeStorage ciphertext.
	put(
		`cursor-safe-storage:v1:${Buffer.from("v10synthetic").toString("base64")}`,
	);
	expect(await existingAccount(root)).toEqual({ problem: "encrypted" });
	put("not-a-token");
	expect(await existingAccount(root)).toEqual({ problem: "unreadable" });
	db.close();
});

async function encryptedSignIn(stored: string) {
	const dir = await mkdtemp(path.join(tmpdir(), "cursor-auth-"));
	directories.push(dir);
	await mkdir(path.join(dir, "globalStorage"));
	const db = new DatabaseSync(path.join(dir, "globalStorage", "state.vscdb"));
	db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
	db.prepare("INSERT INTO ItemTable VALUES (?, ?)").run(
		"cursorAuth/accessToken",
		stored,
	);
	db.close();
	return path.join(dir, "workspaceStorage");
}
const jwt = `header.${Buffer.from(JSON.stringify({ sub: "auth0|user_synthetic" })).toString("base64url")}.signature`;
const keychain = (read: KeychainRead) => vi.fn(async () => read);

it("opens an encrypted sign-in with the Keychain password when an interactive sync allows it", async () => {
	const root = await encryptedSignIn(sealForMac(jwt, "keychain-pw"));
	const read = keychain({ password: "keychain-pw" });
	const account = await existingAccount(root, { keychain: read });
	expect(account).toEqual({
		scope: expect.any(String),
		cookie: `user_synthetic%3A%3A${jwt}`,
	});
	expect(read).toHaveBeenCalledTimes(1);
});

it.each([
	[{ failure: "denied" } as const, "keychain-denied"],
	[{ failure: "missing" } as const, "keychain-missing"],
	[{ failure: "unsupported" } as const, "encrypted"],
	[{ password: "wrong-pw" }, "undecryptable"],
])("names a Keychain read that yields %j", async (read, problem) => {
	const root = await encryptedSignIn(sealForMac(jwt, "keychain-pw"));
	expect(await existingAccount(root, { keychain: keychain(read) })).toEqual({
		problem,
	});
});

it("names a corrupt encrypted payload", async () => {
	const root = await encryptedSignIn(
		`cursor-safe-storage:v1:${Buffer.from("v10short").toString("base64")}`,
	);
	expect(
		await existingAccount(root, {
			keychain: keychain({ password: "keychain-pw" }),
		}),
	).toEqual({ problem: "undecryptable" });
});

it("never asks the Keychain without an interactive sync or for a plain token", async () => {
	const read = keychain({ password: "keychain-pw" });
	const root = await encryptedSignIn(sealForMac(jwt, "keychain-pw"));
	expect(await existingAccount(root)).toEqual({ problem: "encrypted" });
	const plain = await encryptedSignIn(jwt);
	expect(
		(await existingAccount(plain, { keychain: read })) as Account,
	).toMatchObject({ cookie: `user_synthetic%3A%3A${jwt}` });
	expect(read).not.toHaveBeenCalled();
});

it("explains the Keychain prompt only on macOS and only for an encrypted sign-in", async () => {
	const encrypted = await encryptedSignIn(sealForMac(jwt, "keychain-pw"));
	const plain = await encryptedSignIn(jwt);
	expect(await keychainNotice([plain, encrypted], "darwin")).toBe(
		KEYCHAIN_NOTICE,
	);
	expect(KEYCHAIN_NOTICE).toContain("Always Allow");
	expect(KEYCHAIN_NOTICE).toContain("Cursor Safe Storage");
	expect(await keychainNotice([plain], "darwin")).toBeNull();
	expect(await keychainNotice([encrypted], "linux")).toBeNull();
	expect(await keychainNotice([encrypted], "win32")).toBeNull();
});

it.each([
	[{ unexpected: true }, "CURSOR_INVALID_PAGE_SHAPE"],
	[{ usageEventsDisplay: null }, "CURSOR_INVALID_PAGE_SHAPE"],
	[{ usageEventsDisplay: {} }, "CURSOR_INVALID_PAGE_SHAPE"],
	[{ error: "denied", totalUsageEventsCount: 0 }, "CURSOR_INVALID_PAGE_SHAPE"],
	[{ totalUsageEventsCount: "bad" }, "CURSOR_PAGE_COUNT_CHANGED"],
	[
		{ usageEventsDisplay: Array.from({ length: 1001 }, () => ({})) },
		"CURSOR_PAGE_TOO_LARGE",
	],
])("distinguishes invalid account page responses", async (page, code) => {
	await expect(
		fetchWindow(account, from, to, async () => Response.json(page)),
	).rejects.toMatchObject({ code });
});

// More than 10000 events must be read in smaller, disjoint date windows.
it.each([true, false])(
	"recovers capped usage windows (reported total: %s)",
	async (reported) => {
		const events = Array.from({ length: 10_001 }, (_, i) => ({
			...usagePage.usageEventsDisplay[0],
			id: String(i),
			timestamp: from + i,
		}));
		const fetcher = vi
			.fn<typeof fetch>()
			.mockImplementation(async (_, init) => {
				const { startDate, endDate, page, pageSize } = JSON.parse(
					String(init?.body),
				);
				const selected = events.filter(
					(e) => e.timestamp >= startDate && e.timestamp <= endDate,
				);
				return Response.json({
					usageEventsDisplay: selected.slice(
						(page - 1) * pageSize,
						page * pageSize,
					),
					...(reported ? { totalUsageEventsCount: selected.length } : {}),
				});
			});
		const rows = await fetchWindow(
			account,
			from,
			from + events.length,
			fetcher,
		);
		expect(rows).toHaveLength(events.length);
		expect(new Set(rows.map((r) => r.id)).size).toBe(events.length);
		expect(fetcher.mock.calls.length).toBeLessThan(reported ? 20 : 30);
	},
);

it("stops splitting when a single millisecond itself exceeds the service cap", async () => {
	const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
		Response.json({
			usageEventsDisplay: [],
			totalUsageEventsCount: 10_001,
		}),
	);
	await expect(
		fetchWindow(account, from, from + 8, fetcher),
	).rejects.toMatchObject({ code: "CURSOR_PAGE_LIMIT" });
	expect(fetcher).toHaveBeenCalledTimes(4);
});
it("rejects the whole split query when a child fails", async () => {
	const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
		const { startDate, endDate } = JSON.parse(String(init?.body));
		if (endDate - startDate > 1)
			return Response.json({
				usageEventsDisplay: [],
				totalUsageEventsCount: 10_001,
			});
		if (startDate > from) return new Response(null, { status: 401 });
		return Response.json({
			usageEventsDisplay: [
				{ ...usagePage.usageEventsDisplay[0], timestamp: from },
			],
		});
	});
	await expect(
		fetchWindow(account, from, from + 4, fetcher),
	).rejects.toMatchObject({ status: 401 });
	expect(fetcher).toHaveBeenCalledTimes(3);
});

it("bounds requests when repeatedly capped windows cannot establish completion", async () => {
	const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
		const { page } = JSON.parse(String(init?.body));
		return Response.json({
			usageEventsDisplay: Array.from({ length: 1000 }, (_, i) => ({
				cloudAgentId: "cloud",
				conversationId: "remote",
				id: `${page}-${i}`,
			})),
		});
	});
	await expect(fetchWindow(account, from, to, fetcher)).rejects.toMatchObject({
		code: "CURSOR_REQUEST_LIMIT",
	});
	expect(fetcher).toHaveBeenCalledTimes(100);
});
