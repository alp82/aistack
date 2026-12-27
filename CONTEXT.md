# AI Stack

AI Stack is a webapp for sharing measured AI tool stacks. This glossary holds the canonical
names for the domain. Definitions say what a term is, not how the code does it.

## Language

### Stacks

**Stack**:
A page describing one creator's AI setup. Only the creator and admin can see a new stack until it lists an approved tool, receives measured usage or gets admin approval. A low quality mark blocks release. See [ADR-0015](docs/adr/0015-hold-new-stacks-until-use.md).
_Avoid_: Draft stack, unpublished stack

**Unsaved stack**:
Editor state held in the browser before a stack is created on the server.
_Avoid_: Draft stack

### News pipeline

**News item**:
One collected link with its headline, date, source, topic, and a summary in our own words.
_Avoid_: bit, post, entry

**Source**:
A place the collector reads, such as a feed, a release page, or a search API.

**License class**:
What we may store and show for one piece of collected content. It sits on the source, and it
is frozen onto the item at collection time.
_Avoid_: license, rights

**Collector**:
The scheduled job that reads sources and writes new items to the inbox.

**Scraper**:
The lane of the collector that reads a vendor which publishes no feed. It finds news by
comparing the page against the baseline.
_Avoid_: crawler, spider

**Baseline**:
Everything one scraper has already seen on its page. An entry outside the baseline is news,
and the first read of a page seeds the baseline without collecting anything.

**Quick-add**:
The manual intake bar. The owner pastes a URL and nothing else, and the item lands in the
inbox.

**Inbox**:
The private list of collected items that wait for the owner to approve or discard them.

**Source group**:
One source's share of the inbox, shown as one closed box with a count. A group is a way to
browse related items. Every verdict is per item, never per group.

**Draft**:
The machine-written summary and topic on an inbox item, before the owner edits them.

**Item stream**:
All approved items. The stream itself is private. Only a projection makes items public.
_Avoid_: feed (the activity feed is a different thing)

**Projection**:
A public view over the item stream. The newsletter and the knowledge base are the two
projections.

**Newsletter**:
The push projection. A weekly email composed from stream items.
_Avoid_: digest, broadcast (a broadcast is a one-off announcement email)

**Issue**:
One week's composed newsletter, with its own public archive page. It is authored in code,
in `src/newsletter/issues.ts`, and a sent issue is never edited.

**Prepare**:
Resolving an authored issue's URLs against the item stream into its draft row. It reports
every URL that is missing, unapproved, or undrafted, and it refuses a sent issue.
_Avoid_: compose (there is no compose page)

**Knowledge base**:
The pull projection. Stream items grouped by topic on a public page.

**Topic**:
An owner-managed label. Each item carries one topic. The list evolves over time.
_Avoid_: tag, category

**Publish**:
The per-projection act that makes stream content public. Approval alone publishes nothing.

**Newsletter link target**:
The site page an issue's own links open. The default is the main page. Each issue also
carries one quieter read-in-browser link to its own archive page.

**Lane**:
One collector and the kind of source it reads. The feed lane reads RSS and Atom. The
Hacker News lane reads the search API. The scrapers read pages. Each lane has its own
schedule, and a lane only ever reads its own source rows.

**Points gate**:
The points a Hacker News story needs before the lane collects it. It sits on the source
row, and the owner moves it to change how much reaches the inbox.
_Avoid_: threshold, score

**Owner paste**:
The supported way an X post becomes an item. The owner pastes the post link, and the lane
stores the post ID with the official embed.

**Pick list**:
The recent posts of an X profile, offered after the owner pastes a profile link. Nothing
is stored until the owner picks a post.

### Discord bot

**Stack card**:
The shareable image for one stack, with the stack name, the creator, and the tool icons.

**Linked account**:
A Discord user tied to a creator through the /link flow.

### Email

**Transactional mail**:
Mail a user action triggers, such as sign-in or waitlist confirmation. It always sends and
has no preference toggle.

**Email category**:
A preference toggle a recipient can turn off. The two categories are the newsletter and
important updates. Every non-transactional send belongs to exactly one category.

**Important updates**:
The email category for product announcements outside the newsletter.

**Subscriber**:
An address that asked for the newsletter on the public subscribe page. Members and the
waitlist are already in the audience, so this is the newcomer who is neither.

**Preferences page**:
The page that shows both email categories for one address at once. It is reached by the
signed token every send already carries, and it needs no login.

### Workflow surface

**Block**:
One always-visible unit in Stats that answers one question. Side-by-side blocks remain
independent units.

**Tile**:
A large measured number with a label and no sentence.

**Detail layer**:
Additional information revealed by hover or a deliberate tap or click. A block's default
state remains understandable without it.

**Scan row**:
The retired number-plus-sentence presentation of a workflow reading.

**Project workspace**:
One local directory where a harness recorded activity. Clones in different directories or on
different machines are different project workspaces.
_Avoid_: project (the Projects section shows authored portfolio projects)

**Project workspace identifier**:
A persistent random value that represents one project workspace in measured payloads. The
identifier reveals neither the directory path nor the repository name.
_Avoid_: project key, workspace ID

**Lower-bound reading**:
A merged measurement whose stored evidence proves at least the displayed value but cannot
recover the exact union. A lower-bound reading becomes exact when every visible source carries a set.
_Avoid_: max (that names the old calculation, not what the value means)

**Pool**:
The historical collection of workflow metrics available to a stack. The former pool view
is retired from Stats.

**Metric box**:
The historical presentation of one workflow metric as a number, label and source rule.

**Exact metric**:
A metric the harness records or local Git history proves directly.

**Proxy metric**:
A metric a versioned matching rule derives from transcript events. Its label names the rule.

**Coverage tag**:
The label on a metric that names the harnesses it counts, when not all synced harnesses
record it.

**Template lead**:
Fixed opening prose over measured workflow numbers. It belongs to the earlier workflow
presentation and is absent from Stats.

**Workflow day**:
One machine's workflow atoms for one UTC date: harness counts, sums, maxes and bucket
histograms, plus the Git counts. Only combinable atoms, never a share or a median. A
complete re-synced day replaces that day; partial readings retain prior evidence. Days append across syncs.
_Avoid_: workflow section (that named the one 30-day section the wire carried before #285)

**Measured day**:
One machine's combinable atoms for one UTC date, both halves in one row: the workflow
atoms and the usage atoms (tokens by kind, cost, sessions). One shape, one version. The
`publishWorkflow` and `publishCost` bits each gate their own half, at both ends.
_Avoid_: workflow day, usage day (the row holds both halves; a half is part of the measured day)

**Partial reading**:
A measured reading from history the machine could not fully reconstruct. It contributes
available dated evidence while retaining previously recorded evidence for the same machine.

**Day manifest**:
The list of dates the server holds for one (stack, machine), each with its day
fingerprint, plus the retention in days. The CLI reads it before it sends and ships only
the dates that are missing or whose fingerprint differs. An empty manifest is a fresh
machine and means send everything inside the send window. The send window (400 days)
bounds what the CLI ships and what the page reads; the server keeps every day it holds.

**Day fingerprint**:
A content hash of a measured day's atoms, computed by the CLI and stored on the row.
Equal fingerprints mean the server already holds that day as the machine sees it. A
rule change that bumps the aggregate version changes every fingerprint on purpose.

**Machine inventory**:
The latest window-free tools, MCP servers, skills, models and harness kit reported by
one machine for one harness, including any recorded call counts.

**Legacy figure**:
The one approximate 30-day figure kept for a stack whose machines published whole-window
snapshots and never a measured day. It sits on the machine inventory, prints marked
approximate with no previous period, and 7d and 24h read as not measured beside it.

**Leaderboard rollup**:
One stack's leaderboard figures for the current 30-day window, derived from its measured
days and machine inventory and stored so the board reads one small row per stack. A sync
refreshes its own stack's rollup and an hourly cron refreshes all of them. It is derived
data: the measured days stay the source, and a rollup can be dropped and recomputed.
_Avoid_: snapshot (that named the retired whole-window payload), cache (it is written at
sync time, and a read never fills it)

**Workflow reading**:
Measured workflow evidence combined over a window. Its scope depends on the projection:
web Stats combines session evidence across machines while keeping Git on one coherent
source; the general workflow reading remains single-machine.

**Window**:
The span of UTC dates a reading covers. Web Stats always covers the current 30 days;
other readings may cover seven days or the dates touching the last 24 hours.

**Fit**:
A workflow metric score combining coverage and departure from its typical band. It does
not determine the order or visibility of Stats blocks.

**Component rule**:
The versioned rule that gives one of the eight components a headline value and a typical
band. It derives that value from atoms the machine already shipped and measures nothing
new.

**Row override**:
A retired owner pin or hide on a workflow row. Stats has no per-row owner controls.

**Podium**:
The retired workflow layout that gave three rows a prominent horizontal band.

**Phase**:
One class of session time: scout, build, verify, or handoff, plus a visible unknown.
Versioned rules assign every recorded event to one phase.
_Avoid_: orient (now scout), gate as a phase name (now handoff)

**Playbook**:
A measured account of session phases, with shorter and longer shipping tracks and paired
receipt cards. Stats retains the phase mix and desktop track detail from this broader
reading.

**Shipping track**:
One half of the playbook's session set. The split is the median measured session, so the
two tracks are the shorter sessions and the longer ones. Nothing recorded what a session
was for, so a track never names an intent.
_Avoid_: quick fixes, feature work (both name an intent no rule computed)

**Receipt card**:
One card that pairs a habit with its measured payoff. Its head names both sides and claims
no direction: which side is larger is the reading's answer, and the card says the two were
measured together with no cause claimed.

**Owner mirror**:
A private local view that names the owner's biggest measured time sink and its lever.
It never publishes.

### Model catalog

**Model id**:
The vendor's bare API id, such as `claude-sonnet-5` or `gpt-5.4`. It is the catalog slug
and the only key for a model across the catalog, the price history, stack picks and
measured ids.
_Avoid_: slug (when it means a minted spelling), vendorId

**Price period**:
One dated rate for one model id, in effect from its start until the next period starts.
Each period names the source that priced it.
_Avoid_: price table version (that named a whole constant, not one rate)

**Priced lane**:
A measured id that carries a rate but names no model a person can choose, such as
`codex-auto-review`. Its spend counts and it never fills a stack.

**Pending model**:
A catalog row the import or a measured id created that an admin has not approved. It
prices and fills stacks; pending only means not public.

**Stack model list**:
The models a stack page shows, derived at read time: the measured models of the last
30 days sorted by token share, then the manual picks in stored order. Nothing stores
the list and nothing ranks a pick against a measured model. There are no roles.
_Avoid_: model subscriptions (that names only the picks), primary/secondary model

**Manual pick**:
A model the owner added through the picker because no adapter sees it, such as a chat
app. It sorts after the measured models and leaves the pick group the moment a sync
measures it.
_Avoid_: authored model, suggestion

**Hidden model**:
A catalog slug the owner hid from the stack model list. Display only: the model still
counts in tokens, spend and the leaderboard, and the owner can unhide it in the editor.
