/// <reference types="vite/client" />
import { dayFingerprint } from '@aistack/workflow-rules'
import { convexTest } from 'convex-test'
import type { Infer } from 'convex/values'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import { sha256Hex } from './httpCli'
import { FULL_CLI_TOKEN_SCOPES } from './lib/cliScopes'
import schema, { type MeasuredDayWire, MeasuredPayload } from './schema'

/**
 * A machine that deletes its local harness history must not erase or shrink
 * the days it already published. The CLI only reads what is still on disk, so
 * a day it re-sends after a delete can lack a harness entirely (a day kept on
 * the wire by its Git commits) or hold only the sessions that survived.
 *
 * The rule under test: a harness the incoming day does not name was not
 * observed, so its stored halves stay. A harness the CLI marks partial for that
 * day only adds evidence. A harness the CLI names as cleared, and a harness it
 * sends complete, still replace: that is how a real correction lowers a day.
 */

const modules = import.meta.glob('./**/*.{js,ts}')

const USER = 'user_owner'
const NOW = Date.parse('2026-08-28T12:00:00Z')
const DATE = '2026-08-27'
const ID_A = 'AAAAAAAAAAAAAAAAAAAAAA'
const ID_B = 'BBBBBBBBBBBBBBBBBBBBBB'
const WS_1 = '1111111111111111111111'
const WS_2 = '2222222222222222222222'
const WS_3 = '3333333333333333333333'

type Ctx = Awaited<ReturnType<typeof convexTest>>
type StoredPayload = Infer<typeof MeasuredPayload>
type DayIn = Infer<typeof MeasuredDayWire>['days'][number]
type UsageDay = NonNullable<DayIn['usage']>
type Harness = UsageDay['harnesses'][number]
type WorkflowDay = NonNullable<Doc<'measuredDays'>['workflow']>
type WorkflowHarness = WorkflowDay['harnesses'][number]

/** Every harness the CLI publishes days for. */
const HARNESSES = ['claude-code', 'codex', 'cursor', 'opencode', 'grok-build', 'antigravity', 'pi'] as const

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

function payload(): StoredPayload {
  return {
    schemaVersion: 1,
    capturedAt: NOW - 1_000,
    window: { days: 30, from: '2026-07-30', to: '2026-08-28' },
    harness: { name: 'claude-code', version: '2.1.220' },
    pricingTable: 'anthropic-list-2026-08-25',
    activity: {
      sessions: 3, activeDays: 1, projects: 1, totalTokens: 1_000,
      cacheHitShare: 0, subagentShare: 0,
    },
    models: [{
      id: 'claude-haiku-4-5', tokenShare: 1,
      tokens: { input: 1_000, output: 0, cacheWrite: 0, cacheRead: 0 },
    }],
    inventory: {
      builtinTools: [], mcpServers: [], skills: [], subagents: [], slashCommands: [],
      withheld: { builtinTools: 0, mcpServers: 0, skills: 0, subagents: 0, slashCommands: 0 },
    },
    coverage: { filesScanned: 1, filesUnreadable: 0, linesParsed: 1, linesFailed: 0 },
    excludedTokens: { unpriced: 0, synthetic: 0 },
  } as StoredPayload
}

const tokens = (input: number) => ({ input, output: 0, cacheWrite: 0, cacheRead: 0 })

/** One harness day: `input` tokens over `sessions` sessions, optionally split by account. */
function harnessDay(
  harness: string,
  over: { sessions?: number; input?: number; usd?: number; workspaces?: string[]; split?: boolean } = {},
): Harness {
  const input = over.input ?? 1_000
  const sessions = over.sessions ?? 4
  return {
    harness,
    sessions,
    projectKeys: over.workspaces ?? [WS_1, WS_2],
    models: [{
      model: 'model-a',
      tokens: tokens(input),
      ...(over.usd === undefined ? {} : { usd: over.usd, pricingTable: 'anthropic-list-2026-08-25' }),
    }],
    subagentTokens: 0,
    excludedTokens: { unpriced: 0, synthetic: 0 },
    ...(over.split
      ? {
          accounts: [
            { account: ID_A, sessions: sessions - 1, tokens: tokens(input - 100), models: [{ model: 'model-a', tokens: tokens(input - 100) }] },
            { account: ID_B, sessions: 1, tokens: tokens(100), models: [{ model: 'model-a', tokens: tokens(100) }] },
          ],
        }
      : {}),
  }
}

function workflowHarness(harness: string, sessions: number): WorkflowHarness {
  return {
    harness,
    sessions,
    startHours: [{ hourUtc: 9, sessions }],
    activity: [{ weekdayUtc: 4, hourUtc: 9, events: sessions * 3 }],
  }
}

function workflow(harnesses: WorkflowHarness[], commits = 3): WorkflowDay {
  return {
    date: DATE,
    harnesses,
    git: {
      testFileRuleVersion: 'test-file-rules/v1',
      fileTypeRuleVersion: 'file-type-rules/v1',
      commitSetRuleVersion: 'commit-set-rules/v1',
      commits,
      lateNightCommits: 0,
      additions: 10 * commits,
      removals: commits,
      changedLinesPerCommit: Array.from({ length: commits }, () => 11),
      testFileCommits: 0,
      changedLinesByExtension: [{ extension: 'ts', changedLines: 11 * commits }],
      withheldExtensionLines: 0,
      weekdayHourCells: [{ weekdayUtc: 4, hourUtc: 10, commits }],
    },
  }
}

function dayWire(days: DayIn[], over: { partialHarnesses?: string[] } = {}) {
  return {
    ...(over.partialHarnesses ? { partial: true, partialHarnesses: over.partialHarnesses } : {}),
    aggregateVersion: 'measured-days/v1',
    utcOffsetMinutes: 0,
    days,
  }
}

async function seed(t: Ctx) {
  const stackId = await t.run(async (ctx) => {
    const creatorId = await ctx.db.insert('creators', {
      name: 'Owner', slug: 'owner', userId: USER, verified: false,
      personalPages: [], projectPages: [], createdAt: NOW,
    })
    return await ctx.db.insert('stacks', {
      name: 'My Stack', slug: 'my-stack', shortId: 'sidabc', creatorId,
      oneLiner: 'A stack', toolSubscriptions: [], hasUsageComponent: false,
      published: true, createdAt: NOW, updatedAt: NOW,
    })
  })
  const tokenId = await seedToken(t, 'tok', stackId)
  return { stackId, tokenId }
}

async function seedToken(t: Ctx, token: string, stackId: Id<'stacks'>) {
  return await t.run(async (ctx) => ctx.db.insert('cliTokens', {
    tokenHash: await sha256Hex(token), userId: USER, scopes: FULL_CLI_TOKEN_SCOPES,
    stackId, name: 'laptop', createdAt: NOW, lastUsedAt: NOW, expiresAt: NOW + 90 * 86_400_000,
  }))
}

/** Publish over the real HTTP route, the way the CLI does. */
async function sync(t: Ctx, measuredDays: ReturnType<typeof dayWire>) {
  const response = await t.fetch('/api/cli/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok' },
    body: JSON.stringify({ payloads: [payload()], measuredDays }),
  })
  return response
}

async function syncOk(t: Ctx, measuredDays: ReturnType<typeof dayWire>) {
  const response = await sync(t, measuredDays)
  expect(response.status, await response.clone().text()).toBe(200)
}

async function storedDay(t: Ctx) {
  const rows = await t.run((ctx) => ctx.db.query('measuredDays').collect())
  expect(rows).toHaveLength(1)
  return rows[0]
}

const storedAccounts = (t: Ctx) =>
  t.run((ctx) => ctx.db.query('measuredAccountEvidence').collect())

const usageOf = (row: Doc<'measuredDays'>, harness: string) =>
  row.usage?.harnesses.find((h) => h.harness === harness)
const workflowOf = (row: Doc<'measuredDays'>, harness: string) =>
  row.workflow?.harnesses.find((h) => h.harness === harness)

/** The day as it was published before anything was deleted: two harnesses, both halves. */
function publishedDay(harness: string): DayIn {
  const other = harness === 'codex' ? 'claude-code' : 'codex'
  return {
    date: DATE,
    usage: {
      harnesses: [
        harnessDay(harness, { sessions: 6, input: 7_000, usd: 7, split: true }),
        harnessDay(other, { sessions: 2, input: 500, workspaces: [WS_3] }),
      ].sort((a, b) => a.harness.localeCompare(b.harness)),
    },
    workflow: workflow(
      [workflowHarness(harness, 6), workflowHarness(other, 2)].sort((a, b) =>
        a.harness.localeCompare(b.harness),
      ),
    ),
  }
}

describe.each(HARNESSES)('after %s transcripts are deleted', (harness) => {
  const other = harness === 'codex' ? 'claude-code' : 'codex'

  test('a day re-sent only for its Git commits keeps every published harness', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    const published = publishedDay(harness)
    await syncOk(t, dayWire([published]))
    const before = await storedDay(t)
    const accountsBefore = await storedAccounts(t)

    // Every transcript of that day is gone. Git still holds the day's commits,
    // so the CLI sends it with no usage and no harness workflow block.
    await syncOk(t, dayWire([{ date: DATE, workflow: workflow([], 5) }]))

    const row = await storedDay(t)
    expect(row.usage).toEqual(before.usage)
    expect(workflowOf(row, harness)).toEqual(workflowOf(before, harness))
    expect(workflowOf(row, other)).toEqual(workflowOf(before, other))
    // The Git half is a fresh reading of the repositories and still replaces.
    expect(row.workflow?.git.commits).toBe(5)
    expect(await storedAccounts(t)).toEqual(accountsBefore)
  })

  test('a day with half its sessions deleted keeps the published reading', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay(harness)]))
    const before = await storedDay(t)
    const accountsBefore = await storedAccounts(t)

    // Half the sessions survive. The CLI knows sessions it published for this
    // day are gone, so it marks the harness partial for this day only.
    const survivor: DayIn = {
      date: DATE,
      partialHarnesses: [harness],
      usage: {
        harnesses: [
          harnessDay(harness, { sessions: 3, input: 3_500, usd: 3.5, workspaces: [WS_1] }),
          harnessDay(other, { sessions: 1, input: 400, workspaces: [WS_3] }),
        ].sort((a, b) => a.harness.localeCompare(b.harness)),
      },
      workflow: workflow(
        [workflowHarness(harness, 3), workflowHarness(other, 1)].sort((a, b) =>
          a.harness.localeCompare(b.harness),
        ),
      ),
    }
    await syncOk(t, dayWire([survivor]))

    const row = await storedDay(t)
    const kept = usageOf(row, harness)
    expect(kept?.sessions).toBe(6)
    expect(kept?.models).toEqual(usageOf(before, harness)?.models)
    expect(kept?.projectKeys).toEqual([WS_1, WS_2])
    expect(workflowOf(row, harness)).toEqual(workflowOf(before, harness))
    expect(await storedAccounts(t)).toEqual(accountsBefore)
    // The other harness lost nothing locally: it was read completely and replaces.
    expect(usageOf(row, other)?.sessions).toBe(1)
    expect(usageOf(row, other)?.models[0].tokens.input).toBe(400)
    expect(workflowOf(row, other)?.sessions).toBe(1)
  })

  test('a harness missing from a re-sent day keeps its halves while the one present replaces', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay(harness)]))
    const before = await storedDay(t)

    await syncOk(t, dayWire([{
      date: DATE,
      usage: { harnesses: [harnessDay(other, { sessions: 1, input: 100, workspaces: [WS_3] })] },
      workflow: workflow([workflowHarness(other, 1)]),
    }]))

    const row = await storedDay(t)
    expect(usageOf(row, harness)).toEqual(usageOf(before, harness))
    expect(workflowOf(row, harness)).toEqual(workflowOf(before, harness))
    expect(usageOf(row, other)?.models[0].tokens.input).toBe(100)
  })
})

describe('legitimate corrections still lower a day', () => {
  test('a complete reading replaces a 7x inflated harness, its price, workspaces and split', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay('codex')]))

    // The fork-replay fix: the same sessions, one seventh of the tokens, a
    // corrected workspace id, a lower price and a one-account split.
    const corrected = harnessDay('codex', { sessions: 6, input: 1_000, usd: 1, workspaces: [WS_3] })
    await syncOk(t, dayWire([{
      date: DATE,
      usage: { harnesses: [harnessDay('claude-code', { sessions: 2, input: 500, workspaces: [WS_3] }), corrected] },
      workflow: workflow([workflowHarness('claude-code', 2), workflowHarness('codex', 5)]),
    }]))

    const row = await storedDay(t)
    expect(usageOf(row, 'codex')).toEqual(corrected)
    expect(workflowOf(row, 'codex')?.sessions).toBe(5)
    expect(await storedAccounts(t)).toEqual([])
  })

  test('a harness the CLI names as cleared leaves both halves of the day', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay('cursor')]))

    // A session the CLI still holds moved off this date (Cursor re-dates its
    // composers), so the CLI says Cursor was observed here with nothing left.
    await syncOk(t, dayWire([{
      date: DATE,
      clearedHarnesses: ['cursor'],
      usage: { harnesses: [harnessDay('codex', { sessions: 2, input: 500, workspaces: [WS_3] })] },
      workflow: workflow([workflowHarness('codex', 2)]),
    }]))

    const row = await storedDay(t)
    expect(usageOf(row, 'cursor')).toBeUndefined()
    expect(workflowOf(row, 'cursor')).toBeUndefined()
    expect(await storedAccounts(t)).toEqual([])
    expect(row.fingerprint).toBe(dayFingerprint({ date: DATE, usage: row.usage, workflow: row.workflow }))
  })

  test('a cleared date with nothing else left on it still clears', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([{ date: DATE, usage: { harnesses: [harnessDay('cursor')] } }]))
    await syncOk(t, dayWire([{ date: DATE, clearedHarnesses: ['cursor'] }]))
    const row = await storedDay(t)
    expect(row.usage?.harnesses ?? []).toEqual([])
  })
})

describe('older clients', () => {
  test('a complete wire without per-day markers keeps a harness it no longer names', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay('claude-code')]))
    const before = await storedDay(t)
    // Exactly what a 0.20 CLI sends for a Git-only day.
    await syncOk(t, dayWire([{ date: DATE, workflow: workflow([], 4) }]))
    expect((await storedDay(t)).usage).toEqual(before.usage)
  })

  test('a partial wire without harness names still treats every harness as partial', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    await syncOk(t, dayWire([publishedDay('claude-code')]))
    const before = await storedDay(t)
    const lower = publishedDay('claude-code')
    lower.usage = { harnesses: lower.usage!.harnesses.map((h) => harnessDay(h.harness, { sessions: 1, input: 10 })) }
    await syncOk(t, { ...dayWire([lower]), partial: true })
    const row = await storedDay(t)
    expect(usageOf(row, 'claude-code')?.models).toEqual(usageOf(before, 'claude-code')?.models)
    expect(usageOf(row, 'codex')?.models).toEqual(usageOf(before, 'codex')?.models)
  })
})

describe('the manifest after a merge', () => {
  test('names the reading the machine sent, so an unchanged local day is not re-sent', async () => {
    const t = convexTest(schema, modules)
    const { tokenId } = await seed(t)
    const published = publishedDay('claude-code')
    await syncOk(t, dayWire([published]))
    const gitOnly: DayIn = { date: DATE, workflow: workflow([], 5) }
    await syncOk(t, dayWire([gitOnly]))
    const row = await storedDay(t)
    // The row holds the merged day (its account split in the sidecar); the
    // manifest names the local reading.
    expect(row.fingerprint).toBe(dayFingerprint({ date: DATE, usage: published.usage, workflow: row.workflow }))
    const manifest = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(manifest.days).toEqual([{ date: DATE, fingerprint: dayFingerprint(gitOnly) }])
  })

  test('a reading the server stores unchanged keeps the content fingerprint', async () => {
    const t = convexTest(schema, modules)
    const { tokenId } = await seed(t)
    const day = publishedDay('claude-code')
    await syncOk(t, dayWire([day]))
    const manifest = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(manifest.days).toEqual([{ date: DATE, fingerprint: dayFingerprint(day) }])
    expect(await storedDay(t)).not.toHaveProperty('readingFingerprint')
  })
})

describe('validating the per-day markers', () => {
  test('a cleared harness the day still holds is refused before anything is stored', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    const response = await sync(t, dayWire([{
      date: DATE,
      clearedHarnesses: ['codex'],
      usage: { harnesses: [harnessDay('codex')] },
    }]))
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('clearedHarnesses')
    expect(await t.run((ctx) => ctx.db.query('measuredDays').collect())).toEqual([])
  })

  test('a harness cannot be both partial and cleared on one day', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    const response = await sync(t, dayWire([{ date: DATE, partialHarnesses: ['codex'], clearedHarnesses: ['codex'] }]))
    expect(response.status).toBe(400)
  })

  test('marker names follow the harness name rules', async () => {
    const t = convexTest(schema, modules)
    await seed(t)
    const response = await sync(t, dayWire([{ date: DATE, partialHarnesses: ['bad‮name'] }]))
    expect(response.status).toBe(400)
  })
})
