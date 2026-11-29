# The CLI ships only the days the server lacks

Auto-sync runs on every Claude Code session start, and before this decision each run
re-read the whole local window and sent every day to the server, which replaced each row.
The work was mostly repeated: on a machine that syncs ten times a day, only today's row
changes. Diff-only sync needs an answer to one question: who knows what the server lacks?

The server does, and it says so in a **day manifest**: for one (stack, machine) the dates
it holds, each with a **day fingerprint**, plus the retention in days. The CLI reads the
manifest over a separate read endpoint, scans its full local window as before, hashes each
day, and publishes only the dates that are missing from the manifest or whose fingerprint
differs. The server keeps replacing per day, so a publish that carries a date it already
holds is still correct, only wasteful.

Three alternatives lost. A server-side **watermark** (one `syncedThrough` date) cannot see
behind itself, so a session log that lands for an old date, or a day the server dropped,
never syncs again. A **client state file** breaks on a fresh machine and lies after a
server-side wipe. A fixed **recent tail** (always resend the last N days) needs no
fingerprint but guesses at N, and the guess is wrong in both directions.

The fingerprint is a content hash of the day's atoms rather than a cheap stat such as a
session count, because a stat misses an edit that keeps the count. The hash covers the
aggregate version, so a rule change invalidates every stored day, which is what a rule
change should do.

**Both halves of a measured day live in one row.** This map moves the Actual Usage figures
to per-day atoms as well, and they join the same day shape, the same version, the same
hash and the same table, renamed `measuredDays`. A second table with a second manifest
would double every edge case above. The two consent bits stay two: `publishWorkflow` and
`publishCost` each gate their own half, the CLI omits the block whose bit is off, and the
read side returns null for that half even when a row holds it.

## Consequences

An old client that never asks for the manifest keeps sending its full window, and the
server accepts it by replace. So the backend deploys first and the CLI release follows,
with nothing to coordinate.

A fresh machine sees an empty manifest and sends everything it has inside the retention
the manifest names, at most 400 days. The CLI never sends a date the server would expire
on arrival.

A machine that skipped days sends the missing dates and nothing else. Today's row
changes on every sync and resends every time; that is one row per session start and it
is what keeps the freshness stat honest.

Decided in [alp82/aistack#305](https://github.com/alp82/aistack/issues/305), part of
[map #302](https://github.com/alp82/aistack/issues/302). See ADR-0009 for why a day is
one machine's, which the manifest key inherits.

## Partial history (2026-09-14)

A partial historical scan still publishes its dated evidence, marked `partial` on the
measured-day wire. Withholding every day because one Cursor session was unresolved
prevented valid usage from every harness from reaching the site. A partial reading
must also retain evidence already stored for that machine; an unreadable session
cannot prove that its earlier usage disappeared.

The backend retains missing models and harnesses, adds newly observed entries, and
replaces an existing model only when the incoming reading covers every stored token
bucket, cache-write tier, and recorded dollar amount. It keeps the whole model record
with its price source. It does not add overlapping daily aggregates or combine token
buckets from conflicting readings. Session counts use the larger reading; project
keys are a union. Existing workflow harnesses and Git readings survive a partial
scan because session histograms cannot safely combine without event identities.

The stored fingerprint covers the retained result. Repeating a partial sync does
not add usage again; it can resend when its local fingerprint differs from the
retained backend reading. Empty correction dates and local date-hint acknowledgements
are omitted on partial scans. Complete scans retain the original replacement semantics.

Deploy the backend's optional `partial` wire field before releasing a CLI that sends
it. Old clients keep their existing behavior; an older backend rejects the new field
instead of silently treating a partial reading as a full replacement.

## Bounded publication (2026-10-25)

A historical sync can carry 400 days. Saving them all in one mutation can exceed
production's one-second execution limit. The HTTP endpoint now validates the
whole request before writing, then saves measured days in batches of at most 20
and approximately 256 KiB of day JSON. A single day stays intact. Each batch
rechecks the token's linked stack, ownership and automatic-sync permission.

Inventory, kept-private names, token settings and the single `sync.landed` event
still commit together, after every batch succeeds. The endpoint returns success
only after that completion mutation. The CLI wire and fingerprints are unchanged.

Day batches are separate transactions. If a later batch fails, earlier days
remain stored and readable, without an event announcing a completed sync. The
next sync's manifest includes those days, so it resumes with the missing or
changed dates. Partial-reading retention applies independently to every day as
before. A validation failure writes no days, including when the malformed input
appears after the first batch boundary.

## Deleted local history (2026-11-29)

The CLI reads only what is still on disk. A machine that deletes transcripts (by
hand, through a cleanup agent, or through Claude Code's own `cleanupPeriodDays`)
re-sent smaller days, and a day kept on the wire only by its Git commits arrived with
no usage at all. A complete re-sync replaced each such row, so a delete erased or
shrank usage that was already published.

The rule now tells "the files were deleted" apart from "the reading was corrected"
without trusting any figure:

- **A harness the incoming day does not name was not observed.** The backend keeps
  both of its stored halves (usage with its workspace ids and account split, and its
  workflow block). This holds for every client, so an older CLI's Git-only day no
  longer wipes usage. A harness the day names and does not mark replaces both halves
  as before, so a dedupe, pricing or workspace-id correction still lowers a day.
- **The CLI keeps a session ledger** per (server, stack, token, harness): every
  session it published and the UTC dates that session touched. It is the date-hint
  file Cursor and Grok already used, extended to every harness and saved only after
  the server accepts a publish (manual and automatic). A remembered session that is
  gone from disk marks each of its dates in the day's `partialHarnesses`, and the
  backend merges that harness the way it merges a partial scan. The session stays
  in the ledger as a tombstone, so those dates stay protected until they leave the
  400-day retention.
- **Clearing is explicit.** A date remembered only for sessions still on disk, where
  the day no longer carries the harness, is named in `clearedHarnesses`, and the
  backend removes that harness from the day. This is how Cursor and Grok sessions
  that moved to another date are corrected. Before this, an absent harness was the
  signal; an older CLI's moved session now stays on its former date until a newer
  CLI clears it.
- **The manifest names the reading.** A merged row stores `readingFingerprint`, the
  fingerprint of the day as the machine sent it, and the manifest returns it, so an
  unchanged local day is not re-sent every sync because the store kept more.

Both day markers are optional and outside the fingerprint, so unchanged days keep
their fingerprints. The backend deploys before the CLI that sends them. A correction
cannot lower a harness on a day that also lost sessions to a delete; that day keeps
the larger stored reading. The window-free inventory (ADR-0011) is still the latest
reading per source and shrinks after a delete: it carries no dates to merge by.
