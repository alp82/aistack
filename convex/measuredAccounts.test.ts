/// <reference types="vite/client" />
import { dayFingerprint } from '@aistack/workflow-rules'
import { convexTest } from 'convex-test'
import type { Infer } from 'convex/values'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import { sha256Hex } from './httpCli'
import { FULL_CLI_TOKEN_SCOPES } from './lib/cliScopes'
import schema, { type MeasuredDayWire, MeasuredPayload } from './schema'

/**
 * The per-account split of a harness day (`usage.harnesses[].accounts`). It is
 * additive and optional: an older CLI never sends it and must store and read
 * exactly as before, the split lives in its own table so no Stats or Usage
 * read loads it, and the owner reads it through an internal query only.
 */

const modules = import.meta.glob('./**/*.{js,ts}')

const USER = 'user_owner'
const NOW = Date.parse('2026-08-28T12:00:00Z')
const DATE = '2026-08-28'
const ID_A = 'AAAAAAAAAAAAAAAAAAAAAA'
const ID_B = 'BBBBBBBBBBBBBBBBBBBBBB'
const ID_C = 'CCCCCCCCCCCCCCCCCCCCCC'

type Ctx = Awaited<ReturnType<typeof convexTest>>
type StoredPayload = Infer<typeof MeasuredPayload>
type DayIn = Infer<typeof MeasuredDayWire>['days'][number]
type UsageDay = NonNullable<DayIn['usage']>
type Account = NonNullable<UsageDay['harnesses'][number]['accounts']>[number]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

function payload(): StoredPayload {
  return {
    schemaVersion: 1,
    capturedAt: NOW - 1_000,
    window: { days: 30, from: '2026-07-30', to: DATE },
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

const tokens = (input: number, output = 0) => ({ input, output, cacheWrite: 0, cacheRead: 0 })

function account(id: string, sessions: number, input: number, output = 0): Account {
  return {
    account: id,
    sessions,
    tokens: tokens(input, output),
    models: [{ model: 'claude-haiku-4-5', tokens: tokens(input, output) }],
  }
}

/** One Claude Code day; with `accounts`, the split those accounts sum to. */
function usageDay(accounts?: Account[], harness = 'claude-code'): UsageDay {
  const sessions = accounts ? accounts.reduce((n, a) => n + a.sessions, 0) : 3
  const input = accounts ? accounts.reduce((n, a) => n + a.tokens.input, 0) : 1_000
  const output = accounts ? accounts.reduce((n, a) => n + a.tokens.output, 0) : 0
  return {
    harnesses: [{
      harness,
      sessions,
      projectKeys: ['PPPPPPPPPPPPPPPPPPPPPP'],
      models: [{ model: 'claude-haiku-4-5', tokens: tokens(input, output) }],
      subagentTokens: 0,
      excludedTokens: { unpriced: 0, synthetic: 0 },
      ...(accounts ? { accounts } : {}),
    }],
  }
}

function dayWire(days: DayIn[], partialHarnesses?: string[]) {
  return {
    ...(partialHarnesses ? { partial: true, partialHarnesses } : {}),
    aggregateVersion: 'measured-days/v1',
    utcOffsetMinutes: 0,
    days,
  }
}

async function seed(t: Ctx) {
  return await t.run(async (ctx) => {
    const creatorId = await ctx.db.insert('creators', {
      name: 'Owner', slug: 'owner', userId: USER, verified: false,
      personalPages: [], projectPages: [], createdAt: NOW,
    })
    const stackId = await ctx.db.insert('stacks', {
      name: 'My Stack', slug: 'my-stack', shortId: 'sidabc', creatorId,
      oneLiner: 'A stack', toolSubscriptions: [], hasUsageComponent: false,
      published: true, createdAt: NOW, updatedAt: NOW,
    })
    return { stackId, slug: 'my-stack-sidabc' }
  })
}

async function seedToken(t: Ctx, token: string, stackId: Id<'stacks'>, name = 'laptop') {
  return await t.run(async (ctx) => ctx.db.insert('cliTokens', {
    tokenHash: await sha256Hex(token), userId: USER, scopes: FULL_CLI_TOKEN_SCOPES,
    stackId, name, createdAt: NOW, lastUsedAt: NOW, expiresAt: NOW + 90 * 86_400_000,
  }))
}

const send = (t: Ctx, token: string, body: unknown) => t.fetch('/api/cli/sync', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
})

const storedDays = (t: Ctx) => t.run((ctx) => ctx.db.query('measuredDays').collect())
const storedAccounts = (t: Ctx): Promise<Doc<'measuredAccountEvidence'>[]> =>
  t.run((ctx) => ctx.db.query('measuredAccountEvidence').collect())

/** Every read a surface makes, for comparing two stores. */
async function reads(t: Ctx, slug: string, tokenId: Id<'cliTokens'>) {
  return {
    usage: await t.query(api.measured.getUsageByStackSlug, { slug }),
    stats: await t.query(api.workflow.getStatsByStackSlug, { slug }),
    manifest: await t.query(internal.measured.getDayManifestForToken, { tokenId }),
  }
}

type WorkflowDay = NonNullable<Doc<'measuredDays'>['workflow']>

function workflowDay(date: string): WorkflowDay {
  return {
    date,
    harnesses: [{
      harness: 'claude-code',
      sessions: 3,
      startHours: [{ hourUtc: 9, sessions: 3 }],
      activity: [{ weekdayUtc: 1, hourUtc: 9, events: 4 }],
    }],
    git: {
      testFileRuleVersion: 'test-file-rules/v1',
      fileTypeRuleVersion: 'file-type-rules/v1',
      commitSetRuleVersion: 'commit-set-rules/v1',
      commits: 1,
      lateNightCommits: 0,
      additions: 10,
      removals: 2,
      changedLinesPerCommit: [12],
      testFileCommits: 0,
      changedLinesByExtension: [{ extension: 'ts', changedLines: 12 }],
      withheldExtensionLines: 0,
      weekdayHourCells: [{ weekdayUtc: 1, hourUtc: 10, commits: 1 }],
    },
  }
}

/** A stored row without its ids and clocks. */
const shape = (row: Doc<'measuredDays'>) => {
  const { _id, _creationTime, stackId, ...rest } = row
  return rest
}

describe('an older CLI that sends no account split', () => {
  test('stores and reads exactly as before over HTTP, with no account rows', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seed(t)
    const tokenId = await seedToken(t, 'old-cli', stackId)
    const day = { date: DATE, usage: usageDay() }
    const response = await send(t, 'old-cli', { payloads: [payload()], measuredDays: dayWire([day]) })
    expect(response.status).toBe(200)

    const [row] = await storedDays(t)
    expect(shape(row)).toEqual({
      modelIdsCounted: true,
      machine: 'laptop',
      date: DATE,
      capturedAt: NOW - 1_000,
      receivedAt: NOW,
      aggregateVersion: 'measured-days/v1',
      utcOffsetMinutes: 0,
      fingerprint: dayFingerprint(day),
      usage: day.usage,
    })
    expect(await storedAccounts(t)).toEqual([])
    const read = await reads(t, slug, tokenId)
    expect(read.manifest.days).toEqual([{ date: DATE, fingerprint: dayFingerprint(day) }])
    expect(read.usage?.current).toMatchObject({ sessions: 3, totalTokens: 1_000 })
    expect(read.stats).not.toBeNull()
  })

  test('a newer CLI with one account sends the same bytes, so its fingerprint matches', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'one-account', stackId)
    const day = { date: DATE, usage: usageDay() }
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([day]),
    })
    const first = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    // The pre-accounts hash of this exact day, pinned.
    expect(first.days[0]?.fingerprint).toBe(dayFingerprint(day))
  })
})

describe('a multi-account day', () => {
  const split = () => usageDay([account(ID_A, 2, 600, 6), account(ID_B, 1, 400)])

  test('stores the split beside the day, and every surface reads what it read without it', async () => {
    const plain = convexTest(schema, modules)
    const withSplit = convexTest(schema, modules)
    const results = []
    for (const [t, usage] of [[plain, usageDay([account(ID_A, 3, 1_000, 6)])], [withSplit, split()]] as const) {
      const { stackId, slug } = await seed(t)
      const tokenId = await seedToken(t, 'tok', stackId)
      const { accounts: _, ...harness } = usage.harnesses[0]
      const day = { date: DATE, usage: t === plain ? { harnesses: [harness] } : usage }
      await send(t, 'tok', { payloads: [payload()], measuredDays: dayWire([day]) })
      const [row] = await storedDays(t)
      expect(row.fingerprint).toBe(dayFingerprint(day))
      expect(row.usage?.harnesses[0]).not.toHaveProperty('accounts')
      const read = await reads(t, slug, tokenId)
      results.push({ usage: read.usage, stats: read.stats })
    }
    expect(results[1]).toEqual(results[0])
    const [evidence] = await storedAccounts(withSplit)
    expect(evidence).toMatchObject({
      machine: 'laptop',
      date: DATE,
      harnesses: [{ harness: 'claude-code', accounts: split().harnesses[0].accounts }],
    })
  })

  test('an identical re-sync keeps the fingerprint the CLI computed over the split', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    const day = { date: DATE, usage: split() }
    await send(t, 'tok', { payloads: [payload()], measuredDays: dayWire([day]) })
    const first = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(first.days[0]?.fingerprint).toBe(dayFingerprint(day))
    vi.setSystemTime(NOW + 60_000)
    await send(t, 'tok', { payloads: [payload()], measuredDays: dayWire([day]) })
    expect(await t.query(internal.measured.getDayManifestForToken, { tokenId })).toEqual(first)
    expect(await storedAccounts(t)).toHaveLength(1)
  })

  test('a complete re-sync without a split removes the stored one', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    await seedToken(t, 'tok', stackId)
    await send(t, 'tok', { payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: split() }]) })
    await send(t, 'tok', { payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: usageDay() }]) })
    expect(await storedAccounts(t)).toEqual([])
  })

  test('a legacy workflow-only sync keeps the split and the fingerprint identity of the usage', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: split() }]),
    })
    await t.mutation(internal.measured.publishForToken, {
      tokenId,
      payloads: [payload()],
      workflow: {
        aggregateVersion: 'workflow-aggregates/v5',
        days: [workflowDay(DATE)],
      },
    })
    const [row] = await storedDays(t)
    expect(row.workflow).toBeDefined()
    expect(row.fingerprint).toBe(dayFingerprint({ date: DATE, usage: split(), workflow: row.workflow }))
    expect((await storedAccounts(t))[0]?.harnesses[0]?.accounts).toEqual(split().harnesses[0].accounts)
  })
})

describe('partial readings keep prior per-account evidence', () => {
  test('a partial harness adds new accounts and keeps the stored ones it did not reach', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    const publish = (usage: UsageDay, partial?: string[]) => t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage }], partial),
    })
    await publish(usageDay([account(ID_A, 2, 600), account(ID_B, 1, 400)]))
    // B's folder could not be read; A grew, C is new.
    await publish(usageDay([account(ID_A, 3, 700), account(ID_C, 1, 50)]), ['claude-code'])
    const accounts = (await storedAccounts(t))[0]?.harnesses[0]?.accounts
    expect(accounts?.map((a) => [a.account, a.sessions, a.tokens.input])).toEqual([
      [ID_A, 3, 700],
      [ID_B, 1, 400],
      [ID_C, 1, 50],
    ])
    // A smaller partial reading never shrinks what an account holds.
    await publish(usageDay([account(ID_A, 1, 100)]), ['claude-code'])
    expect((await storedAccounts(t))[0]?.harnesses[0]?.accounts?.[0]).toMatchObject({
      account: ID_A, sessions: 3, tokens: { input: 700 },
    })
  })

  test('a partial reading with no split keeps the stored split', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    const stored = usageDay([account(ID_A, 2, 600), account(ID_B, 1, 400)])
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: stored }]),
    })
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: usageDay() }], ['claude-code']),
    })
    expect((await storedAccounts(t))[0]?.harnesses[0]?.accounts).toEqual(stored.harnesses[0].accounts)
  })

  test('a complete harness in a partial sync replaces its split', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()],
      measuredDays: dayWire([{ date: DATE, usage: usageDay([account(ID_A, 2, 600), account(ID_B, 1, 400)]) }]),
    })
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()],
      measuredDays: dayWire([{ date: DATE, usage: usageDay([account(ID_A, 1, 10), account(ID_C, 1, 5)]) }], ['cursor']),
    })
    expect((await storedAccounts(t))[0]?.harnesses[0]?.accounts?.map((a) => a.account)).toEqual([ID_A, ID_C])
  })
})

describe('validating the split', () => {
  const refuse = async (accounts: Account[], message: RegExp) => {
    const t = convexTest(schema, modules)
    const { stackId } = await seed(t)
    const tokenId = await seedToken(t, 'tok', stackId)
    await expect(t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: usageDay(accounts) }]),
    })).rejects.toThrow(message)
    expect(await storedDays(t)).toEqual([])
  }

  test('an account id must be opaque', () =>
    refuse([account('/home/me/.claude', 1, 1)], /account identifiers must be 22-character base64url/))

  test('accounts are distinct', () =>
    refuse([account(ID_A, 1, 1), account(ID_A, 1, 1)], /distinct account/))

  test('counts are finite and non-negative', () =>
    refuse([account(ID_A, -1, 1)], /non-negative/))

  test('an account model must be one of the day\'s models', () =>
    refuse([{ ...account(ID_A, 1, 1), models: [{ model: 'other-model', tokens: tokens(1) }] }], /one of the harness models/))

  test('a harness day holds at most 32 accounts', () =>
    refuse(
      Array.from({ length: 33 }, (_, i) => account(i.toString(36).padStart(22, 'A'), 1, 1)),
      /at most 32 entries/,
    ))
})

describe('the owner read', () => {
  test('folds each machine and harness into account totals, through an internal query', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seed(t)
    await seedToken(t, 'laptop', stackId, 'laptop')
    await seedToken(t, 'vps', stackId, 'vps')
    await send(t, 'laptop', {
      payloads: [payload()],
      measuredDays: dayWire([
        { date: '2026-08-27', usage: usageDay([account(ID_A, 2, 600), account(ID_B, 1, 400)]) },
        { date: DATE, usage: usageDay([account(ID_A, 1, 50)]) },
      ]),
    })
    await send(t, 'vps', { payloads: [payload()], measuredDays: dayWire([{ date: DATE, usage: usageDay() }]) })

    const read = await t.query(internal.measured.getAccountUsageBySlug, { slug })
    expect(read?.from).toBe('2026-07-30')
    expect(read?.to).toBe(DATE)
    const laptop = read?.machines.find((m) => m.machine === 'laptop')
    expect(laptop?.harnesses).toEqual([
      expect.objectContaining({
        harness: 'claude-code',
        accountsDistinguished: true,
        splitDays: 2,
        unsplitDays: 0,
        accounts: [
          expect.objectContaining({ account: ID_A, activeDays: 2, sessions: 3, totalTokens: 650 }),
          expect.objectContaining({ account: ID_B, activeDays: 1, sessions: 1, totalTokens: 400 }),
        ],
      }),
    ])
    const vps = read?.machines.find((m) => m.machine === 'vps')
    expect(vps?.harnesses[0]).toMatchObject({
      splitDays: 0, unsplitDays: 1, accounts: [], unsplit: { sessions: 3, totalTokens: 1_000 },
    })
    expect(await t.query(internal.measured.getAccountUsageBySlug, { slug: 'nope-zzzzzz' })).toBeNull()
  })

  test('a range narrows the days read', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seed(t)
    await seedToken(t, 'laptop', stackId)
    await send(t, 'laptop', {
      payloads: [payload()],
      measuredDays: dayWire([
        { date: '2026-08-27', usage: usageDay([account(ID_A, 2, 600), account(ID_B, 1, 400)]) },
        { date: DATE, usage: usageDay([account(ID_A, 1, 50), account(ID_B, 1, 1)]) },
      ]),
    })
    const read = await t.query(internal.measured.getAccountUsageBySlug, { slug, from: DATE, to: DATE })
    expect(read?.machines[0]?.harnesses[0]?.accounts.map((a) => [a.account, a.totalTokens])).toEqual([
      [ID_A, 50],
      [ID_B, 1],
    ])
  })
})
