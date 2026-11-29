import { createHash } from "node:crypto";
import { trace, traceError, traceErrorCode } from "../../trace.js";
import { asObj, asStr } from "../shared/aggregate.js";
import { type Contribution, count, timestamp } from "./evidence.js";
import {
	decryptCursorToken,
	ENCRYPTED_PREFIX,
	type KeychainReader,
} from "./keychain.js";
import { globalDb } from "./local.js";

export type Account = { scope: string; cookie: string };
/**
 * A sign-in exists but cannot be used. `encrypted`: Cursor's
 * `cursor_auth_token_encryption_at_rest` gate stores the token as
 * `cursor-safe-storage:v1:` plus OS keychain ciphertext, and this sync may not
 * open it. `keychain-denied` and `keychain-missing`: an interactive macOS sync
 * asked the Keychain and got no password. `undecryptable`: the password did
 * not open the payload. `unreadable`: the value is not a usable session token.
 */
export type AccountProblem = {
	problem:
		| "encrypted"
		| "keychain-denied"
		| "keychain-missing"
		| "undecryptable"
		| "unreadable";
};
export const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
/** The raw `cursorAuth/accessToken` value, or null without a stored sign-in. */
async function storedToken(root: string): Promise<string | null> {
	let value: unknown;
	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		const { DatabaseSync } = await import("node:sqlite");
		db = new DatabaseSync(globalDb(root), { readOnly: true });
		value = db
			.prepare("SELECT value FROM ItemTable WHERE key = ?")
			.get("cursorAuth/accessToken")?.value;
	} catch (error) {
		traceError("cursor account lookup", error, "warn");
		return null;
	} finally {
		db?.close();
	}
	return typeof value === "string" ? value.trim().replace(/^"|"$/g, "") : null;
}

/** What an interactive macOS sync prints before the Keychain prompt can appear. */
export const KEYCHAIN_NOTICE = [
	"Cursor keeps your sign-in encrypted in the macOS Keychain.",
	'To read your exact Cursor usage, aistack asks macOS for the "Cursor Safe Storage" key.',
	"Choose Always Allow so the prompt does not come back on every sync.",
	"If you deny it, Cursor tokens are estimated from message text.",
	"The key and your sign-in stay in memory and go only to cursor.com.",
].join("\n");

/**
 * The Keychain notice when this sync may prompt: macOS, and a Cursor folder
 * whose sign-in is encrypted. Null everywhere else, Linux and Windows included.
 */
export async function keychainNotice(
	roots: readonly string[],
	platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
	if (platform !== "darwin") return null;
	for (const root of roots)
		if ((await storedToken(root))?.startsWith(ENCRYPTED_PREFIX))
			return KEYCHAIN_NOTICE;
	return null;
}

/**
 * The credential Cursor already stored in SQLite. A plain token needs nothing
 * else. An encrypted one opens only with `keychain`, which an interactive sync
 * passes on macOS: the Keychain read can show a system prompt, so unattended
 * paths never pass it and report `encrypted`. The decrypted token stays in
 * memory and goes only to Cursor's own API. Null means no stored sign-in.
 */
export async function existingAccount(
	root: string,
	options: { keychain?: KeychainReader } = {},
): Promise<Account | AccountProblem | null> {
	const stored = await storedToken(root);
	if (stored === null) return null;
	let token = stored;
	if (token.startsWith(ENCRYPTED_PREFIX)) {
		trace("cursor account · sign-in is encrypted at rest", "warn");
		const read = options.keychain ? await options.keychain() : undefined;
		if (!read || ("failure" in read && read.failure === "unsupported"))
			return { problem: "encrypted" };
		if ("failure" in read) {
			trace(`cursor account · keychain ${read.failure}`, "warn");
			return {
				problem:
					read.failure === "missing" ? "keychain-missing" : "keychain-denied",
			};
		}
		const opened = decryptCursorToken(token, read.password);
		if (opened === null) {
			trace(
				"cursor account · keychain password did not open the sign-in",
				"warn",
			);
			return { problem: "undecryptable" };
		}
		trace("cursor account · opened the encrypted sign-in");
		token = opened.trim();
	}
	try {
		const claims = asObj(
			JSON.parse(
				Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
			),
		);
		const subject = asStr(claims?.sub);
		const user = subject?.split("|").at(-1);
		if (
			!subject ||
			!user ||
			claims?.type === "api_key_token" ||
			!/^[\w|:-]+$/.test(subject) ||
			!/^[A-Za-z0-9_.-]+$/.test(token)
		)
			return { problem: "unreadable" };
		// Expired access still identifies the account, so it cannot fall back to a different account cache.
		return { scope: digest(subject), cookie: `${user}%3A%3A${token}` };
	} catch (error) {
		traceError("cursor account token", error, "warn");
		return { problem: "unreadable" };
	}
}

export function apiContribution(value: unknown): Contribution | null {
	const raw = asObj(value);
	if (!raw)
		throw Object.assign(new Error("Invalid Cursor event"), {
			code: "CURSOR_INVALID_EVENT",
		});
	const session = asStr(raw.conversationId);
	if (!session || raw.cloudAgentId || session.startsWith("bc-")) return null;
	const tsMs = timestamp(raw.timestamp);
	const usage = raw.tokenUsage == null ? {} : asObj(raw.tokenUsage);
	if (tsMs === null || !usage)
		throw Object.assign(new Error("Invalid Cursor event"), {
			code: "CURSOR_INVALID_EVENT",
		});
	const buckets: Contribution["buckets"] = {};
	for (const [key, field] of [
		["input", "inputTokens"],
		["output", "outputTokens"],
		["cacheRead", "cacheReadTokens"],
		["cacheWrite", "cacheWriteTokens"],
	] as const) {
		if (usage[field] === undefined || usage[field] === null) continue;
		const value = count(usage[field]);
		if (value === undefined)
			throw Object.assign(new Error("Invalid Cursor token bucket"), {
				code: "CURSOR_INVALID_TOKEN_BUCKET",
			});
		buckets[key] = value;
	}
	const id = asStr(raw.id) ?? asStr(raw.eventId);
	return {
		session,
		...(id ? { id } : {}),
		tsMs,
		model: asStr(raw.model) ?? "unknown",
		buckets,
		source: "api",
	};
}

/** Split capped windows into disjoint millisecond ranges. Only a complete query
 * escapes; a failed child cannot replace previously cached evidence.
 */
export async function fetchWindow(
	account: Account,
	from: number,
	to: number,
	fetchImpl: typeof fetch = fetch,
): Promise<Contribution[]> {
	const budget = { requests: 0, signal: AbortSignal.timeout(300_000) };
	async function read(start: number, end: number): Promise<Contribution[]> {
		try {
			return await fetchPages(account, start, end, fetchImpl, budget);
		} catch (error) {
			if (traceErrorCode(error) !== "CURSOR_PAGE_LIMIT" || end - start <= 1)
				throw error;
			const middle = start + Math.floor((end - start) / 2);
			trace("cursor account usage · splitting capped date window");
			const left = await read(start, middle);
			const right = await read(middle, end);
			return [...left, ...right];
		}
	}
	return read(from, to);
}

async function fetchPages(
	account: Account,
	from: number,
	to: number,
	fetchImpl: typeof fetch,
	budget: { requests: number; signal: AbortSignal },
): Promise<Contribution[]> {
	const out: Contribution[] = [];
	const pages = new Set<string>();
	const eventIds = new Set<string>();
	let total: number | undefined;
	let retrieved = 0;
	// Cursor supports 1000 events per page. Keep the same 10000-event
	// split threshold while avoiding ten network round trips per 1000 rows.
	const pageSize = 1000;
	const maxPages = 10;
	for (let page = 1; page <= maxPages; page++) {
		budget.signal.throwIfAborted();
		if (++budget.requests > 100)
			throw Object.assign(new Error("Cursor request budget"), {
				code: "CURSOR_REQUEST_LIMIT",
			});
		const response = await fetchImpl(
			"https://cursor.com/api/dashboard/get-filtered-usage-events",
			{
				method: "POST",
				redirect: "error",
				signal: AbortSignal.any([budget.signal, AbortSignal.timeout(15_000)]),
				headers: {
					"Content-Type": "application/json",
					Origin: "https://cursor.com",
					Cookie: `WorkosCursorSessionToken=${account.cookie}`,
				},
				body: JSON.stringify({
					startDate: from,
					endDate: to - 1,
					page,
					pageSize,
				}),
			},
		);
		if (!response.ok)
			throw Object.assign(new Error("Cursor usage unavailable"), {
				status: response.status,
			});
		const payload = asObj(await response.json());
		// Cursor omits the array for an empty query ({}) or a count-only
		// terminal page. Accept only those envelopes, never an error object
		// or an explicitly malformed array. The count checks below still
		// reject empty pages that cannot account for all earlier results.
		const omitted =
			payload !== null &&
			!Object.hasOwn(payload, "usageEventsDisplay") &&
			Object.keys(payload).every((key) => key === "totalUsageEventsCount");
		const events = omitted ? [] : payload?.usageEventsDisplay;
		if (!Array.isArray(events))
			throw Object.assign(new Error("Invalid Cursor page"), {
				code: "CURSOR_INVALID_PAGE_SHAPE",
			});
		if (events.length > pageSize)
			throw Object.assign(new Error("Cursor page exceeds requested size"), {
				code: "CURSOR_PAGE_TOO_LARGE",
			});
		if (omitted || payload?.totalUsageEventsCount !== undefined) {
			const reported = count(
				omitted && !Object.hasOwn(payload, "totalUsageEventsCount")
					? 0
					: payload?.totalUsageEventsCount,
			);
			if (
				reported === undefined ||
				!Number.isInteger(reported) ||
				(total !== undefined && total !== reported)
			)
				throw Object.assign(new Error("Cursor page count changed"), {
					code: "CURSOR_PAGE_COUNT_CHANGED",
				});
			total = reported;
			// Split immediately when the first page already proves the cap.
			if (total > maxPages * pageSize)
				throw Object.assign(new Error("Cursor page limit"), {
					code: "CURSOR_PAGE_LIMIT",
				});
		}
		if (events.length) {
			const key = digest(JSON.stringify(events));
			if (pages.has(key))
				throw Object.assign(new Error("Repeated Cursor page"), {
					code: "CURSOR_REPEATED_PAGE",
				});
			pages.add(key);
		}
		retrieved += events.length;
		for (const value of events) {
			const event = apiContribution(value);
			if (!event) continue;
			if (event.tsMs < from || event.tsMs >= to)
				throw Object.assign(new Error("Cursor event outside query"), {
					code: "CURSOR_EVENT_OUTSIDE_QUERY",
				});
			if (event.id && eventIds.has(event.id)) continue;
			if (event.id) eventIds.add(event.id);
			out.push(event);
		}
		if (total !== undefined && retrieved > total)
			throw Object.assign(new Error("Invalid Cursor page count"), {
				code: "CURSOR_INVALID_PAGE_COUNT",
			});
		if (
			(total !== undefined && retrieved === total) ||
			(total === undefined && events.length < pageSize)
		)
			return out;
		if (!events.length)
			throw Object.assign(new Error("Incomplete Cursor pages"), {
				code: "CURSOR_INCOMPLETE_PAGES",
			});
	}
	throw Object.assign(new Error("Cursor page limit"), {
		code: "CURSOR_PAGE_LIMIT",
	});
}
