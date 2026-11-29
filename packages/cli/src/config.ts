import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BASE_URL } from "./api.js";

const CONFIG_DIR = join(homedir(), ".config", "aistack");
const CREDENTIALS_FILE = join(CONFIG_DIR, "credentials.json");

interface ServerCredentials {
	token: string;
	userId?: string;
}

/**
 * Credentials keyed by server URL (#61). Since hash-at-rest (#52) the server
 * stores only a hash, so this file holds the only plaintext copy of each
 * token. The old flat `{token, userId}` form let a localhost login overwrite
 * the prod token, which was unrecoverable. The map keeps one entry per server.
 */
interface CredentialsFile {
	servers: Record<string, ServerCredentials>;
}

/** Where a legacy flat token is assumed to come from. */
const DEFAULT_SERVER_URL = "https://aistack.to";

/**
 * Read the credentials file and lift the legacy flat form into the map.
 *
 * A legacy token carries no record of which server issued it. It is assigned
 * to the default prod URL, not the caller's current server: every real flat
 * token came from prod, and keying it under a localhost caller would put it
 * exactly where the next localhost login overwrites it.
 */
function readCredentials(file: string): {
	data: CredentialsFile;
	legacy: boolean;
} {
	const empty = { data: { servers: {} }, legacy: false };
	if (!existsSync(file)) return empty;
	try {
		const raw = JSON.parse(readFileSync(file, "utf-8"));
		if (!raw || typeof raw !== "object") return empty;
		if (raw.servers && typeof raw.servers === "object") {
			return {
				data: { servers: raw.servers as Record<string, ServerCredentials> },
				legacy: false,
			};
		}
		if (typeof raw.token === "string" && raw.token) {
			return {
				data: {
					servers: {
						[DEFAULT_SERVER_URL]: { token: raw.token, userId: raw.userId },
					},
				},
				legacy: true,
			};
		}
		// A cleared legacy file is `{}` - empty, but safe to rewrite.
		return { data: { servers: {} }, legacy: true };
	} catch {
		// Do not rewrite an unreadable file. It may still hold a token that a
		// human can recover, and this file holds the only plaintext copy.
		return empty;
	}
}

function writeCredentials(file: string, data: CredentialsFile): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
	if (process.platform !== "win32") chmodSync(file, 0o600);
}

export function getToken(
	serverUrl: string = BASE_URL,
	file: string = CREDENTIALS_FILE,
): string | null {
	const { data, legacy } = readCredentials(file);
	if (legacy) writeCredentials(file, data);
	return data.servers[serverUrl]?.token ?? null;
}

export function saveToken(
	token: string,
	userId?: string,
	serverUrl: string = BASE_URL,
	file: string = CREDENTIALS_FILE,
): void {
	const { data } = readCredentials(file);
	data.servers[serverUrl] = { token, userId };
	writeCredentials(file, data);
}

/** Remove only the current server's entry. Other servers keep their tokens. */
export function clearToken(
	serverUrl: string = BASE_URL,
	file: string = CREDENTIALS_FILE,
): void {
	if (!existsSync(file)) return;
	const { data } = readCredentials(file);
	delete data.servers[serverUrl];
	writeCredentials(file, data);
}

const SETTINGS_FILE = join(CONFIG_DIR, "settings.json");

/**
 * Machine-local switches (#56). A separate file from credentials.json so a
 * login overwrite never resets an answered upsell, and clearing settings never
 * touches the token.
 */
export interface AutoSyncConfig {
	/** The standing opt-in. `sync --auto` publishes nothing when false. */
	enabled: boolean;
	/** Minimum hours between auto-sync attempts. Default 6. */
	frequencyHours: number;
}

/** Bookkeeping the `sync --auto` runs write. Separate from the opt-in. */
export interface AutoSyncState {
	/** Epoch ms of the last attempt (success or failure). The freshness gate. */
	lastRunAt?: number;
	lastSuccessAt?: number;
	/** One line about the last run, shown on the next interactive sync. */
	lastResult?: string;
	consecutiveFailures?: number;
	/** The 3-failure systemMessage went out. Reset on success. */
	failureWarned?: boolean;
}

export const DEFAULT_FREQUENCY_HOURS = 6;
export const MAX_FREQUENCY_HOURS = 24;

export function normalizeFrequencyHours(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value))
		return DEFAULT_FREQUENCY_HOURS;
	return Math.min(MAX_FREQUENCY_HOURS, Math.max(1, Math.round(value)));
}

export interface Settings {
	/** The post-sync connect-claude upsell was answered (either way). */
	connectClaudeAnswered?: boolean;
	/** Legacy binary answer. Kept readable so existing settings still parse. */
	autoSyncAnswered?: boolean;
	/** The owner explicitly chose not to see the post-sync auto-sync ask again. */
	autoSyncNeverAskAgain?: boolean;
	autoSync?: AutoSyncConfig;
	autoSyncState?: AutoSyncState;
	/**
	 * Every account folder this machine wrote an auto-sync hook into, per
	 * harness. Disable removes from these as well as from what discovery finds,
	 * so a folder named only by an environment variable in another shell is
	 * still cleaned up. Local only: never sent anywhere.
	 */
	autoSyncHookHomes?: Partial<Record<"claude" | "codex" | "grok", string[]>>;
}

export function getSettings(file: string = SETTINGS_FILE): Settings {
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf-8"));
		return raw && typeof raw === "object" ? (raw as Settings) : {};
	} catch {
		return {};
	}
}

export function saveSettings(
	patch: Partial<Settings>,
	file: string = SETTINGS_FILE,
): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(
		file,
		JSON.stringify({ ...getSettings(file), ...patch }, null, 2),
	);
}

const PROJECTS_FILE = join(CONFIG_DIR, "projects.json");
const PROJECT_WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

interface ProjectEntry {
	excluded?: string[];
	workspaceId?: string;
}

interface ProjectsData {
	[directory: string]: ProjectEntry;
}

function readProjects(file: string = PROJECTS_FILE): ProjectsData {
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf-8"));
		// Tolerate legacy entries: string values (oldest) and objects that still
		// carry a `name` field. Only exclusions and project workspace identifiers survive.
		const data: ProjectsData = {};
		for (const [key, value] of Object.entries(raw)) {
			if (typeof value === "string") {
				data[key] = {};
			} else if (value && typeof value === "object") {
				const excluded = (value as { excluded?: string[] }).excluded;
				const workspaceId = (value as { workspaceId?: unknown }).workspaceId;
				data[key] = {
					...(Array.isArray(excluded) ? { excluded } : {}),
					...(typeof workspaceId === "string" ? { workspaceId } : {}),
				};
			}
		}
		return data;
	} catch {
		return {};
	}
}

function writeProjects(data: ProjectsData, file: string = PROJECTS_FILE): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(data, null, 2));
}

export function getProjectWorkspaceId(
	directory: string,
	deps: { file?: string; createId?: () => string } = {},
): string {
	const file = deps.file ?? PROJECTS_FILE;
	const data = readProjects(file);
	const held = data[directory]?.workspaceId;
	if (held && PROJECT_WORKSPACE_ID_RE.test(held)) return held;
	const workspaceId = (
		deps.createId ?? (() => randomBytes(16).toString("base64url"))
	)();
	data[directory] = { ...data[directory], workspaceId };
	writeProjects(data, file);
	return workspaceId;
}

const ACCOUNTS_FILE = join(CONFIG_DIR, "accounts.json");

type AccountsData = Record<string, Record<string, string>>;

function readAccounts(file: string): AccountsData {
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf-8"));
		const data: AccountsData = {};
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return data;
		for (const [harness, folders] of Object.entries(raw)) {
			if (!folders || typeof folders !== "object" || Array.isArray(folders))
				continue;
			data[harness] = {};
			for (const [key, id] of Object.entries(folders))
				if (typeof id === "string" && PROJECT_WORKSPACE_ID_RE.test(id))
					data[harness][key] = id;
		}
		return data;
	} catch {
		return {};
	}
}

/**
 * The opaque id of one harness account folder on this machine (a Claude
 * profile, a Codex home, a Cursor data folder). Minted at random once and kept
 * in `~/.config/aistack/accounts.json`, the way a project workspace id is: the
 * folder path stays in that local file, and only the id is ever published.
 */
export function getHarnessAccountId(
	harness: string,
	accountKey: string,
	deps: { file?: string; createId?: () => string } = {},
): string {
	const file = deps.file ?? ACCOUNTS_FILE;
	const data = readAccounts(file);
	const held = data[harness]?.[accountKey];
	if (held) return held;
	const id = (deps.createId ?? (() => randomBytes(16).toString("base64url")))();
	data[harness] = { ...data[harness], [accountKey]: id };
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
	return id;
}

export function getExcludedPaths(
	directory: string,
	file: string = PROJECTS_FILE,
): string[] {
	return readProjects(file)[directory]?.excluded ?? [];
}

export function saveExcludedPaths(
	directory: string,
	excluded: string[],
	file: string = PROJECTS_FILE,
): void {
	const data = readProjects(file);
	data[directory] = {
		...data[directory],
		excluded: excluded.length > 0 ? excluded : undefined,
	};
	writeProjects(data, file);
}
