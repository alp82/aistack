# @use-aistack/cli

Measure and share your AI stack. The CLI scans local history from Claude Code, Codex, Cursor, Grok Build, opencode, Pi and Antigravity, shows you exactly what would go up, and publishes only after you approve in your terminal.

Run on-demand with `npx` - no install required:

```sh
npx @use-aistack/cli@latest sync
```

## Commands

### `npx @use-aistack/cli@latest sync`

The default command. Scan your local transcripts (rolling 30 days), review a short summary, and publish the measured layer to your stack. To read every name that would publish, choose **Show details** at the prompt. Nothing is sent until you choose **Publish**.

Your prompts, responses, code, and file paths never leave your machine. aistack publishes only statistics: counts, models, and the names of tools you use. Nothing sensitive is shown in public.

- **Sent:** session and token counts, model names, tool and skill names, time per workflow phase, and Git line counts.
- **Never sent:** your prompts, responses, code, file paths, and repo names.

```sh
npx @use-aistack/cli@latest sync
```

On an unlinked machine, `sync` starts the login flow inline - your browser opens to approve the machine, then the sync continues. One command is the whole onboarding.

After a manual sync, the CLI offers auto-sync with three choices: Enable, Maybe later, and Never ask again. Maybe later asks again after your next manual sync. Existing declines from older CLI versions are treated as Maybe later.

#### Multiple Claude Code accounts

Sync combines the local histories of your Claude Code profiles into one Claude Code reading. It discovers `~/.claude*` folders, `claude*` folders under `XDG_CONFIG_HOME` (default `~/.config`), nested `profiles/` and `accounts/` folders, Claude Swap session profiles under `~/.claude-swap-backup` or `$XDG_DATA_HOME/claude-swap` (default `~/.local/share/claude-swap`), cc-switch accounts under `~/.cc-switch/claude-accounts/*/config`, and CCS accounts. CCS keeps each account in `instances/<name>` and shared transcripts in `shared/context-groups/<group>` inside its own folder: `$CCS_DIR`, else `$CCS_HOME/.ccs`, else `~/.ccs`. A profile contributes only its `projects/` transcripts. Discovery does not open credentials, and the published aggregates do not include account names.

`CLAUDE_CONFIG_DIR` can add custom locations as a comma-separated list. The default and discovered profiles still count when this variable is set, so running sync from an account-specific shell keeps the other accounts included. A folder from `CLAUDE_CONFIG_DIR`, `CCS_DIR` or `CCS_HOME` that the names above do not reach, such as a shell alias that sets `CLAUDE_CONFIG_DIR=~/work/claude`, is remembered in `~/.config/aistack/harness-homes.json` the first time a sync sees it. Later syncs and auto-sync hooks from any shell read it too. The file stays on this machine. Linked transcript roots and copied records with the same Claude record UUID are counted once. A profile discovery error marks the reading as partial so previously published evidence is retained.

#### Multiple accounts in other harnesses

The other harnesses keep one account per data folder, and sync reads every folder it can find:

* **Codex**: `~/.codex`, `$CODEX_HOME`, and every `~/.codex*` sibling, such as `~/.codex-work`. A rollout copied into a second home counts once, from its longest copy. Configured MCP servers come from each home's `config.toml`.
* **Grok Build**: `~/.grok`, `$GROK_HOME`, and every `~/.grok*` sibling. A session copied into a second home is read once, from the copy with the most evidence.
* **pi**: `~/.pi/agent/sessions`, `$PI_CODING_AGENT_DIR/sessions`, and `$PI_CODING_AGENT_SESSION_DIR`. Entries copied between folders count once.
* **opencode**: `~/.local/share/opencode`, `$XDG_DATA_HOME/opencode`, and `$OPENCODE_DB`. A relative `OPENCODE_DB` resolves under the data folder, as opencode does. A message stored in two databases counts once.

* **Antigravity**: every `antigravity*` folder under `~/.gemini`, such as `antigravity-cli` for the `agy` CLI and `antigravity` for the editor. `$ANTIGRAVITY_GEMINI_DIR` adds another Gemini folder and `$ANTIGRAVITY_APP_DATA_DIR` another folder name. Antigravity keeps every signed-in account in the same folder. A conversation copied into a second folder counts once.

The environment variables add a folder and never hide the default one. Auto-sync runs inside one harness session, where the variable may point at a single account, and it still reads the other accounts. A folder outside these names, such as `CODEX_HOME=~/work/codex`, is remembered in `~/.config/aistack/harness-homes.json` the first time a sync runs with the variable set. Later syncs from any shell read it too. The file stays on this machine.

#### Multiple Cursor accounts

Cursor has no account switcher. A second account runs as a second instance started with `cursor --user-data-dir <folder>`, and that folder can be anywhere. Sync reads every Cursor data folder it knows about:

* The default folder: `~/.config/Cursor` on Linux, `~/Library/Application Support/Cursor` on macOS, and `%APPDATA%\Cursor` on Windows.
* `CURSOR_DATA_PATH`, set to a `--user-data-dir` folder or to its `User/workspaceStorage` folder.
* Every folder you add with `aistack cursor-folders add`.
* On Linux, the folder of every Cursor instance that is running while sync runs. Sync reads it from the process list and only accepts a folder whose database holds Cursor chat data.

To add, list, or remove a folder, pass the same folder you start Cursor with:

```sh
npx @use-aistack/cli@latest cursor-folders add ~/cursor-work
npx @use-aistack/cli@latest cursor-folders list
npx @use-aistack/cli@latest cursor-folders remove ~/cursor-work
```

#### What Antigravity sync reads

Antigravity stores each conversation as its own SQLite file, `conversations/<id>.db`, with protobuf records inside. Sync reads the metadata of each step: when it was created, the model, the token counts (input, output, cache read, cache write and thinking), the tool name, the workspace folder, and the parent conversation of a subagent. It never reads step contents, which hold your prompts, tool output and file contents. A `run_command` call's command line is read on this machine to classify the phase and is never sent. Checkpoint steps count as compactions.

Models that Antigravity calls through Google's endpoints are priced under the `google:` provider. A Gemini model gets Google's rate. A Claude or OpenAI model that Google Vertex AI serves stays unpriced until the price table holds a `google` rate for it, as with any gateway. Older Antigravity editor builds wrote encrypted `<id>.pb` files instead. Sync cannot read those, so a reading that contains one written inside the window is marked partial.

The list is stored in `~/.config/aistack/harness-homes.json`. A folder found through `CURSOR_DATA_PATH` or a running instance is saved there too, so auto-sync keeps reading it after that shell or instance closes. A folder that keeps coming back after you remove it is still set in `CURSOR_DATA_PATH` or still running. To turn off process detection, set `AISTACK_CURSOR_PROC_DIR` to an empty value.

Each folder keeps its own account lookup and cache. A chat that appears in two folders, for example after you copied a folder, counts once, from the copy with the most messages. A folder that can't be read marks the Cursor reading as partial, so previously published evidence is retained. Folder paths stay on this machine.

#### Cursor token counts and the macOS Keychain

Cursor's exact token counts come from your Cursor account's usage list on cursor.com. Sync signs in to it with the access token Cursor keeps in its `state.vscdb`, so you never sign in a second time. When that lookup fails, sync estimates tokens from message length and the gate says why, for example `account   Cursor usage not read: the usage request failed (HTTP 401)`. Sync also marks the reading partial, so days already published with exact counts keep them.

Recent Cursor builds can store that token encrypted with a key from the system keychain. On macOS this is common. An interactive `npx @use-aistack/cli@latest sync` on a Mac then reads the key: it prints why first, and macOS asks whether `security` may use the "Cursor Safe Storage" item, and may ask for your login password. Choose Always Allow so the prompt does not come back on every sync. Sync decrypts the token the way Electron's safeStorage stores it (Chromium OSCrypt `v10`: AES-128-CBC with a key derived from the keychain password), keeps the key and the token in memory only, never on disk or in logs, and sends the token to cursor.com only.

Auto-sync and every other non-interactive run never ask the keychain. On a Mac with an encrypted Cursor sign-in, those runs mark the Cursor reading partial, so the exact days an interactive sync published stay as they are. If you deny the prompt or the item is missing, sync falls back to the estimate and names the reason in the gate. On Linux and Windows, sync does not read the keychain: an encrypted Cursor sign-in is named in the gate and the reading is marked partial.

#### Several accounts of one harness

When a harness keeps more than one account folder on this machine (two Claude Code profiles, a second Codex home, a second Cursor data folder), sync also records how each day's usage splits across those accounts: sessions, tokens by type, and tokens per model for each account. Each account is a random ID created on this machine and kept in `~/.config/aistack/accounts.json`. Folder paths, account names and emails stay on this machine. The split is stored for the stack owner, and no page shows it. A harness with one account sends no split. Antigravity keeps every signed-in account in one shared folder, so it always counts as one account.

A session copied into two account folders counts once, under the account whose copy holds its earliest record. When the copies are identical, the folder read first keeps it. A response copied into two folders counts under the copy the harness already keeps when it removes duplicates: Claude Code keeps the first copy read unless a later copy carries more tokens, Codex, Grok Build and Cursor keep the fullest copy of the whole session, and pi and opencode keep the first copy of each message.

#### A sync that looks stuck

The scan runs on this machine and can take a few minutes when a harness keeps a large history. Cursor is the usual case: its global `state.vscdb` grows past a gigabyte, and the session listing walks all of it before the first result. Every harness is checked at the same time and gets its own row with a progress bar, so one slow harness shows as one slow row while the others finish. To see each step as it starts, with its duration, run with `--verbose`:

```sh
npx @use-aistack/cli@latest sync --verbose
AISTACK_DEBUG=1 npx @use-aistack/cli@latest sync   # the same, for a hook or a script
```

The lines go to stderr and hold counts, durations, and safe error codes: no paths, prompts, or database values. Paste them into a bug report. Expected Git discovery misses are summarized as informational messages; incomplete Cursor sessions are grouped into one warning.

Partial history still contributes dated usage. The review marks it as partial, and the backend retains previously recorded evidence. Missing models, harnesses, dates, and workflow readings are not cleared by a partial sync. Repeated readings are not added together. An existing model is updated only when the incoming reading covers all its stored token buckets and recorded cost; otherwise the stored model reading stays. A complete scan can still apply corrections through the normal daily replacement path.

#### Large measured histories

Sync can send up to 400 UTC days. The CLI splits uploads above 8 MiB into ordered requests of at most 8 MiB each. The server paces backfill writes at approximately 2 MiB per second and retries temporary write-rate failures. If a proxy or response body fails after a write may have committed, the CLI retries the same part up to three times. A retried part skips saved batches and cannot create a duplicate completion event. If retries are exhausted, a fresh sync uses the manifest to skip dates already stored.

A day using packed workspace identifiers may be up to 768 KiB as JSON. The server can retain up to 768 KiB of packed identifiers for one machine and day after a partial merge. The CLI reports the affected date if either bound is exceeded. A complete reading within the limit can replace an oversized partial union. The server preserves the previously stored day when the union cannot fit.

Usage reads at most 4 MiB or 2,000 base rows for its requested dates. If the comparison or the current range is incomplete, the response marks the read incomplete and withholds the affected totals. Exact project counts use a shared 12 MiB budget for base rows and packed workspace evidence. Above that budget, Usage and Activity report a marked project-count lower bound and keep every stored identifier. A shorter usage range or a single machine can restore an exact count. The manifest and Stats do not load packed workspace evidence.

A partial Claude Code scan defers workspace aliases for legacy folders that lack a working directory. Their existing IDs stay stored, and the project count carries a lower-bound marker until a complete scan can replace the aliases.

### `npx @use-aistack/cli@latest sync --auto on` / `off` / `status`

Optional: keep your stack fresh without manual syncs. `on` asks your stack for permission, then writes hooks for the harnesses you actually use. The `SessionStart` paths, shown for the default folders, are: `~/.claude/settings.json` for Claude Code, `~/.codex/hooks.json` for Codex, `$GROK_HOME/hooks/aistack.json` (default `~/.grok/hooks/aistack.json`) for Grok Build, and the `aistack` entry in `~/.gemini/config/hooks.json` for Antigravity. Antigravity keeps one hooks file for every account, and other tools' entries in it stay as they are. Cursor uses a user-level `stop` hook in `~/.cursor/hooks.json` and reloads that configuration automatically. Its trigger runs when the agent finishes a turn. The other hooks run when a session starts. All triggers share one silent sync throttle, at most once every 6 hours. Existing user hooks are preserved. Grok Build needs a new session or hook reload after installation. `off` disables local publication first, removes the owned hooks, then takes the remote permission back. If removal fails, the disabled local gate still prevents publication and the next interactive sync can retry reconciliation.

```sh
npx @use-aistack/cli@latest sync --auto on            # enable, default every 6h
npx @use-aistack/cli@latest sync --auto on --every 12 # custom frequency in hours
npx @use-aistack/cli@latest sync --auto off           # revoke
npx @use-aistack/cli@latest sync --auto status        # each folder's hook
```

**Every account gets its own hook.** If you run several accounts of one harness, each account keeps its own folder, and `on` writes the hook into every one of them. A session in any account then triggers the sync. The folders are the same ones a sync reads: every Claude Code profile (`~/.claude*`, `CLAUDE_CONFIG_DIR`, remembered folders, profiles folders, and CCS and cc-switch accounts), every Codex home (`~/.codex*` and `CODEX_HOME`), and every Grok Build home (`~/.grok*` and `GROK_HOME`). The interactive sync adds the hook to an account folder that appears later. `off` removes the hook from every folder this machine wrote it into, including a folder that only an environment variable in another shell names. The CLI records those folders in `~/.config/aistack/settings.json`, which stays on this machine.

The hook text is identical in every folder and across CLI versions. Codex pins each hook by its file and its exact text, so **every newly hooked Codex home needs a one-time approval**: open Codex with that account and run `/hooks`. The CLI names each home that still needs it when it writes the hook, and the interactive sync repeats the reminder until Codex trusts it.

`status` prints the local switch and one line per folder: the harness, the folder relative to `~`, and the hook state (for Codex, whether the hook is trusted). It prints each folder relative to `~` and sends nothing anywhere.

Hooks from several accounts can fire at the same moment. The silent runs share one reservation per machine in `~/.config/aistack`, so exactly one of them syncs and the others exit.

**Your stack owns the permission, not this machine.** The silent run asks aistack.to before it publishes anything, so the switch above the first section on your stack page is a complete revoke: it stops every machine, even one whose hooks are still installed. The switch defaults to every 6 hours. Run the enable command shown beside it on each machine that should install triggers. A harness you adopt months later gets its trigger the same way.

The silent run (`sync --auto`) never prompts and never installs a hook. Each run appends one line to `~/.config/aistack/sync.log` (capped at 200 lines). The next interactive `sync` reports the last result. After 3 failures in a row, one visible message appears in Claude Code and names the fix. No email, no dialogs.

### `npx @use-aistack/cli@latest login`

Link this machine to your AI Stack account via browser. Optional - `sync` runs this inline when the machine is not linked yet.

```sh
npx @use-aistack/cli@latest login
npx @use-aistack/cli@latest login --label "build server" # preset and lock the label
```

### `npx @use-aistack/cli@latest cursor-folders`

List, add, or remove the extra Cursor data folders that `sync` reads, one per `cursor --user-data-dir` instance. Without an action, it lists them. For details, see [Multiple Cursor accounts](#multiple-cursor-accounts).

```sh
npx @use-aistack/cli@latest cursor-folders add ~/cursor-work
```

### `npx @use-aistack/cli@latest connect claude`

Optional: install the in-session sync surface for Claude Code - the `aistack` MCP server (user scope) plus the `aistack-sync` Skill. After that, say "sync my stack" in any Claude Code session. Both halves install together or not at all.

```sh
npx @use-aistack/cli@latest connect claude
```

### `npx @use-aistack/cli@latest collect`

Scan your project for AI config files (prompts, rules, skills, MCP setups) and upload them to your stack.

```sh
cd your-project
npx @use-aistack/cli@latest collect
```

Detects: `.cursorrules`, `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/`, `mcp.json`, skill directories, prompts, and global configs (`~/.claude/`, `~/.cursor/`, etc).

### `npx @use-aistack/cli@latest create`

Write your stack's AI config files into the current directory.

```sh
npx @use-aistack/cli@latest create
```

## Always run the latest release

Run every command as `npx @use-aistack/cli@latest <command>`. The `@latest` tag makes npx look up the newest release each time, so you never run an outdated copy and never need to update anything.

A global install (`npm i -g @use-aistack/cli`) pins the version you installed. While it is present, `aistack` and `npx @use-aistack/cli` without `@latest` keep running that old copy. If you have one, remove it:

```sh
npm rm -g @use-aistack/cli
```

## Development

```sh
pnpm --filter @use-aistack/cli build
pnpm --filter @use-aistack/cli dev   # watch mode
```

Test locally:

```sh
node packages/cli/dist/index.js login
node packages/cli/dist/index.js sync
```

Set `AISTACK_URL=http://localhost:3019` to test against local dev server.

Grok Build's context map uses per-call measurements retained from its local diagnostic log. Some calls may be missing because Grok rotates that log. AI Stack preserves the numeric measurements it has captured for 400 days. The map shows total call sizes; Grok's harness/instructions breakdown is unavailable. An ordinary sync collects these measurements when the log contains them.
