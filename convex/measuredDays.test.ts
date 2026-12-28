/// <reference types="vite/client" />
import { dayFingerprint } from '@aistack/workflow-rules'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import { internalMutation } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import { type Infer, v } from 'convex/values'
import schema, { MeasuredPayload } from './schema'
import { publishMeasuredSync, sha256Hex } from './httpCli'
import { FULL_CLI_TOKEN_SCOPES } from './lib/cliScopes'
import { readMeasuredWorkspaceEvidence } from './lib/measuredDays'

/**
 * The measured day store, the manifest and the range-folded usage read
 * (#307, ADR-0010, ADR-0011).
 *
 * The clock is pinned: every range test folds against a fixed "now", so the
 * dates in the fixtures never age out of the window they were written for.
 */

const modules = import.meta.glob('./**/*.{js,ts}')

const USER = 'user_owner'
const IDENTITY = { tokenIdentifier: `convex|${USER}`, subject: USER }
const NOW = Date.parse('2026-08-28T12:00:00Z')

type Ctx = Awaited<ReturnType<typeof convexTest>>
type StoredPayload = Infer<typeof MeasuredPayload>
type WorkflowDay = NonNullable<Doc<'measuredDays'>['workflow']>
type UsageDay = NonNullable<Doc<'measuredDays'>['usage']>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

function payload(over: Partial<StoredPayload> = {}): StoredPayload {
  return {
    schemaVersion: 1,
    capturedAt: NOW - 1_000,
    window: { days: 30, from: '2026-07-30', to: '2026-08-28' },
    harness: { name: 'claude-code', version: '2.1.220' },
    pricingTable: 'anthropic-list-2026-08-25',
    activity: {
      sessions: 3,
      activeDays: 2,
      projects: 1,
      totalTokens: 1_000,
      cacheHitShare: 0,
      subagentShare: 0,
    },
    models: [
      {
        id: 'claude-haiku-4-5',
        tokenShare: 1,
        tokens: { input: 1_000, output: 0, cacheWrite: 0, cacheRead: 0 },
      },
    ],
    inventory: {
      builtinTools: [{ name: 'Bash', callShare: 0.5 }],
      mcpServers: [],
      skills: [{ name: 'tdd', callShare: 1 }],
      subagents: [],
      slashCommands: [],
      withheld: {
        builtinTools: 0,
        mcpServers: 0,
        skills: 0,
        subagents: 0,
        slashCommands: 0,
      },
    },
    coverage: { filesScanned: 1, filesUnreadable: 0, linesParsed: 1, linesFailed: 0 },
    excludedTokens: { unpriced: 0, synthetic: 0 },
    ...over,
  } as StoredPayload
}

function workflowDay(date: string): WorkflowDay {
  return {
    date,
    harnesses: [
      {
        harness: 'claude-code',
        sessions: 2,
        startHours: [{ hourUtc: 9, sessions: 2 }],
        activity: [{ weekdayUtc: 1, hourUtc: 9, events: 4 }],
      },
    ],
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

type UsageOver = {
  sessions?: number
  input?: number
  usd?: number
  model?: string
  harness?: string
  subagentTokens?: number
}

function usageDay(over: UsageOver = {}): UsageDay {
  const input = over.input ?? 1_000
  return {
    harnesses: [
      {
        harness: over.harness ?? 'claude-code',
        sessions: over.sessions ?? 1,
        projectKeys: ['AAAAAAAAAAAAAAAAAAAAAA'],
        models: [
          {
            model: over.model ?? 'claude-haiku-4-5',
            tokens: { input, output: 0, cacheWrite: 0, cacheRead: 0 },
            ...(over.usd === undefined
              ? {}
              : { usd: over.usd, pricingTable: 'anthropic-list-2026-08-25' }),
          },
        ],
        subagentTokens: over.subagentTokens ?? 0,
        excludedTokens: { unpriced: 0, synthetic: 0 },
      },
    ],
  }
}

type DayIn = {
  date: string
  usage?: UsageDay
  workflow?: WorkflowDay
  partialHarnesses?: string[]
  clearedHarnesses?: string[]
}

function dayWire(
  days: DayIn[],
  utcOffsetMinutes = 120,
  partial = false,
  partialHarnesses?: string[],
) {
  return {
    ...(partial ? { partial: true } : {}),
    ...(partialHarnesses ? { partialHarnesses } : {}),
    aggregateVersion: 'measured-days/v1',
    utcOffsetMinutes,
    days,
  }
}

async function seedStack(t: Ctx, over: Partial<Doc<'stacks'>> = {}) {
  return await t.run(async (ctx) => {
    const creatorId = await ctx.db.insert('creators', {
      name: 'Owner',
      slug: `owner-${Math.random().toString(36).slice(2, 8)}`,
      userId: USER,
      verified: false,
      personalPages: [],
      projectPages: [],
      createdAt: NOW,
    })
    const stackId = await ctx.db.insert('stacks', {
      name: 'My Stack',
      slug: 'my-stack',
      shortId: `sid${Math.random().toString(36).slice(2, 8)}`,
      creatorId,
      oneLiner: 'A stack',
      toolSubscriptions: [],
      hasUsageComponent: false,
      published: true,
      createdAt: NOW,
      updatedAt: NOW,
      ...over,
    })
    const stack = await ctx.db.get(stackId)
    return { stackId, slug: `${stack?.slug}-${stack?.shortId}` }
  })
}

async function seedToken(t: Ctx, token: string, stackId: Id<'stacks'>, name?: string) {
  return await t.run(async (ctx) =>
    ctx.db.insert('cliTokens', {
      tokenHash: await sha256Hex(token),
      userId: USER,
      scopes: FULL_CLI_TOKEN_SCOPES,
      stackId,
      ...(name === undefined ? {} : { name }),
      createdAt: NOW,
      lastUsedAt: NOW,
      expiresAt: NOW + 90 * 24 * 60 * 60 * 1000,
    })
  )
}

async function publish(
  t: Ctx,
  stackId: Id<'stacks'>,
  opts: {
    machine?: string
    measuredDays?: ReturnType<typeof dayWire>
    workflow?: { aggregateVersion: string; utcOffsetMinutes?: number; days: WorkflowDay[] }
    payload?: StoredPayload
  } = {}
) {
  await t.mutation(internal.measured.publishSnapshot, {
    stackId,
    payload: opts.payload ?? payload(),
    ...(opts.machine === undefined ? {} : { machine: opts.machine }),
    ...(opts.measuredDays === undefined ? {} : { measuredDays: opts.measuredDays }),
    ...(opts.workflow === undefined ? {} : { workflow: opts.workflow }),
  })
}

const storedDays = (t: Ctx) =>
  t.run(async (ctx) => ctx.db.query('measuredDays').collect())

describe('storing measured days', () => {
  test('a publish stores one row per day with both blocks and a fingerprint', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const days: DayIn[] = [
      { date: '2026-08-27', usage: usageDay(), workflow: workflowDay('2026-08-27') },
      { date: '2026-08-28', usage: usageDay() },
    ]
    await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire(days) })

    const rows = await storedDays(t)
    expect(rows.map((row) => [row.machine, row.date]).sort()).toEqual([
      ['laptop', '2026-08-27'],
      ['laptop', '2026-08-28'],
    ])
    const first = rows.find((row) => row.date === '2026-08-27')
    expect(first).toMatchObject({
      aggregateVersion: 'measured-days/v1',
      utcOffsetMinutes: 120,
      fingerprint: dayFingerprint(days[0] as never),
    })
    expect(first?.usage).toBeDefined()
    expect(first?.workflow).toBeDefined()
  })

  test('a re-synced day replaces the row, and the fingerprint follows the content', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay({ sessions: 1 }) }]),
    })
    const before = (await storedDays(t))[0]
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay({ sessions: 5 }) }]),
    })
    const rows = await storedDays(t)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.usage?.harnesses[0]?.sessions).toBe(5)
    expect(rows[0]?.fingerprint).not.toBe(before?.fingerprint)
  })

  test('a legacy workflow section keeps the usage block an older client never carried', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay({ sessions: 3 }) }]),
    })
    await publish(t, stackId, {
      machine: 'laptop',
      workflow: {
        aggregateVersion: 'workflow-aggregates/v2',
        days: [workflowDay('2026-08-28')],
      },
    })
    const rows = await storedDays(t)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.usage?.harnesses[0]?.sessions).toBe(3)
    expect(rows[0]?.workflow?.git.commits).toBe(1)
  })

  test('a day wire that omits usage keeps it: a harness the day does not name was not observed', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay() }]),
    })
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', workflow: workflowDay('2026-08-28') }]),
    })
    const rows = await storedDays(t)
    expect(rows[0]?.usage).toEqual(usageDay())
    expect(rows[0]?.workflow).toBeDefined()
  })

  test('a day wire that clears a harness removes it', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay() }]),
    })
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([
        { date: '2026-08-28', clearedHarnesses: ['claude-code'], workflow: { ...workflowDay('2026-08-28'), harnesses: [] } },
      ] as DayIn[]),
    })
    const rows = await storedDays(t)
    expect(rows[0]?.usage).toBeUndefined()
    expect(rows[0]?.workflow?.git.commits).toBe(1)
  })

  test('days older than the send window are never pruned', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await t.run(async (ctx) =>
      ctx.db.insert('measuredDays', {
        stackId,
        machine: 'laptop',
        date: '2020-01-01',
        capturedAt: 0,
        receivedAt: 0,
        aggregateVersion: 'measured-days/v1',
        fingerprint: 'old',
        usage: usageDay(),
      })
    )
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay() }]),
    })
    expect((await storedDays(t)).map((row) => row.date).sort()).toEqual([
      '2020-01-01',
      '2026-08-28',
    ])
  })

  test('a malformed wire refuses the publish before any row lands', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await expect(
      publish(t, stackId, {
        measuredDays: dayWire([{ date: '2026-02-30', usage: usageDay() }]),
      })
    ).rejects.toThrow(/date must be a UTC date/)
    await expect(
      publish(t, stackId, {
        measuredDays: dayWire([
          { date: '2026-08-28', workflow: workflowDay('2026-08-27') },
        ]),
      })
    ).rejects.toThrow(/workflow.date must equal/)
    await expect(
      publish(t, stackId, {
        measuredDays: dayWire([
          { date: '2026-08-28', usage: usageDay() },
          { date: '2026-08-28', usage: usageDay() },
        ]),
      })
    ).rejects.toThrow(/distinct date/)
    await expect(
      publish(t, stackId, {
        measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay({ input: -1 }) }]),
      })
    ).rejects.toThrow(/non-negative/)
    expect(await storedDays(t)).toEqual([])
  })

  test('every publish replaces the (machine, harness) inventory row', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, { machine: 'laptop' })
    await publish(t, stackId, {
      machine: 'laptop',
      payload: payload({
        models: [
          { id: 'claude-opus-4-5', tokenShare: 1, tokens: { input: 1, output: 0, cacheWrite: 0, cacheRead: 0 } },
        ],
      }),
    })
    await publish(t, stackId, { machine: 'vps' })
    const rows = await t.run(async (ctx) => ctx.db.query('measuredInventory').collect())
    expect(rows.map((row) => [row.machine, row.harness]).sort()).toEqual([
      ['laptop', 'claude-code'],
      ['vps', 'claude-code'],
    ])
    const laptop = rows.find((row) => row.machine === 'laptop')
    expect(laptop?.modelsSeen).toEqual(['claude-opus-4-5'])
    expect(laptop?.inventory.skills).toEqual([{ name: 'tdd', callShare: 1 }])
    expect(laptop?.harnessVersion).toBe('2.1.220')
  })
})

describe('the legacy figure on the inventory row', () => {
  test('a publish without a day wire writes it, and a day wire clears it', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const inventory = () => t.run((ctx) => ctx.db.query('measuredInventory').collect())

    await publish(t, stackId, { machine: 'laptop' })
    const legacy = (await inventory())[0]?.legacy
    expect(legacy?.tokens).toBe(payload().activity.totalTokens)
    expect(legacy?.sessions).toBe(payload().activity.sessions)
    expect(legacy?.windowDays).toBe(payload().window.days)

    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay() }]),
    })
    expect((await inventory())[0]?.legacy).toBeUndefined()
  })

  test('the read sums tokens and sessions across sources and takes the largest active-day count', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    const withDays = (over: Partial<StoredPayload>, activeDays: number): StoredPayload => {
      const base = payload(over)
      return { ...base, activity: { ...base.activity, activeDays } } as StoredPayload
    }
    await publish(t, stackId, { machine: 'laptop', payload: withDays({}, 2) })
    await publish(t, stackId, {
      machine: 'laptop',
      payload: withDays({ harness: { ...payload().harness, name: 'codex' } }, 3),
    })
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read?.legacy?.activeDays).toBe(3)
    expect(read?.legacy?.sessions).toBe(payload().activity.sessions * 2)
  })
})

describe('bounded HTTP sync publication', () => {
  test('a newer ordinary sync fences an older automatic multipart sync across tokens for the same machine', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await seedToken(t, 'paced-auto', stackId, 'shared')
    await seedToken(t, 'paced-manual', stackId, 'shared')
    const send = (token: string, body: unknown) => t.fetch('/api/cli/sync', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    })
    const part = (index: number) => ({
      trigger: 'auto',
      payloads: [payload({ capturedAt: NOW - 1_000 })],
      measuredDays: dayWire([{ date: index ? '2026-08-28' : '2026-08-27', usage: usageDay() }]),
      upload: { id: 'a'.repeat(64), part: index, parts: 2 },
    })
    const ordinary = {
      payloads: [payload({ capturedAt: NOW })],
      measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay({ sessions: 42 }) }]),
    }
    expect((await send('paced-auto', part(0))).status).toBe(200)
    expect((await send('paced-manual', ordinary)).status).toBe(200)
    const stale = await send('paced-auto', part(1))
    expect(stale.status).toBe(400)
    expect(await stale.text()).toContain('out of date')
    expect((await send('paced-manual', ordinary)).status).toBe(200)
    expect((await storedDays(t)).find((row) => row.date === '2026-08-28')?.usage?.harnesses[0].sessions).toBe(42)
    const inventory = await t.run((ctx) => ctx.db.query('measuredInventory').collect())
    expect(inventory[0].capturedAt).toBe(NOW)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(1)
  })

  test('replaying one part skips its already committed batches and emits one receipt', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'batch-checkpoint', stackId, 'laptop')
    const days = Array.from({ length: 21 }, (_, i) => ({
      date: new Date(NOW - (20 - i) * 86_400_000).toISOString().slice(0, 10), usage: usageDay(),
    }))
    const args = {
      tokenId, payloads: [payload()], measuredDays: dayWire(days),
      upload: { id: 'fixture', digest: 'fixture', metadataDigest: 'fixture', part: 0, parts: 1,
        dayCount: 0, from: '', to: '' },
    }
    let lost = false
    let throttled: unknown
    await expect(publishMeasuredSync({ runMutation: async (fn, input) => {
      if (input.phase === 'days' && !throttled) {
        throttled = input
        throw new Error('Too many writes per second')
      }
      if (input.phase === 'days' && !lost) expect(input).toEqual(throttled)
      const result = await t.mutation(fn, input)
      if (input.phase === 'days' && !lost) {
        lost = true
        throw new Error('synthetic lost batch acknowledgment')
      }
      return result
    } }, args)).rejects.toThrow('synthetic lost batch acknowledgment')
    expect(await storedDays(t)).toHaveLength(20)
    vi.setSystemTime(NOW + 2_000)
    const go = () => publishMeasuredSync({ runMutation: (fn, input) => t.mutation(fn, input) }, args)
    const receipt = await go()
    expect(await go()).toEqual(receipt)
    const rows = await storedDays(t)
    expect(rows).toHaveLength(21)
    expect(rows.filter((row) => row.receivedAt === NOW)).toHaveLength(20)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(1)
  })

  test('legacy workflow-only sync preserves a dense sidecar without reading it', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    const tokenId = await seedToken(t, 'legacy-workspace', stackId, 'laptop')
    const date = '2026-08-28'
    const keys = Array.from({ length: 2_000 }, (_, i) => i.toString(36).padStart(22, '0')).join('')
    const dense = { harnesses: [{ ...usageDay().harnesses[0], projectKeys: [], projectKeysPacked: keys }] }
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date, usage: dense }]),
    })
    const [first] = await storedDays(t)
    const workflow = workflowDay(date)
    await t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], workflow: { aggregateVersion: 'workflow-aggregates/v5', days: [workflow] },
    })
    const [updated] = await storedDays(t)
    expect(updated.workspaceEvidence).toBe(first.workspaceEvidence)
    expect(updated.workspaceEvidenceBytes).toBe(first.workspaceEvidenceBytes)
    expect(updated.workflow).toEqual(workflow)
    expect(updated.fingerprint).not.toBe(first.fingerprint)
    expect((await t.query(api.measured.getUsageByStackSlug, { slug }))?.current?.projects).toBe(2_000)
  })

  test('partial Claude alias deferral retains held and unrelated IDs with a lower-bound count until a complete scan', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    const tokenId = await seedToken(t, 'alias-retry', stackId, 'laptop')
    const date = '2026-08-28'
    const old = usageDay()
    old.harnesses[0].projectKeys = ['A'.repeat(22), 'B'.repeat(22)]
    const incoming = usageDay()
    incoming.harnesses[0].projectKeys = ['C'.repeat(22)]
    incoming.harnesses[0].workspaceEvidenceIncomplete = true
    const send = (usage: UsageDay, partial = false) => t.mutation(internal.measured.publishForToken, {
      tokenId, payloads: [payload()], measuredDays: dayWire([{ date, usage }], 120, partial, partial ? ['claude-code'] : undefined),
    })
    await send(old)
    await send(incoming, true)
    await send(incoming, true)
    expect((await storedDays(t))[0]?.usage?.harnesses[0].projectKeys).toEqual(['A'.repeat(22), 'B'.repeat(22), 'C'.repeat(22)])
    expect((await t.query(api.measured.getUsageByStackSlug, { slug }))?.current).toMatchObject({
      projects: 3, projectsPrecision: 'lower-bound',
    })
    const complete = usageDay()
    complete.harnesses[0].projectKeys = ['B'.repeat(22), 'C'.repeat(22), 'D'.repeat(22)]
    await send(complete)
    const reading = (await t.query(api.measured.getUsageByStackSlug, { slug }))?.current
    expect(reading?.projects).toBe(3)
    expect(reading?.projectsPrecision).toBeUndefined()
  })
  test('400 dense days keep manifest, usage and Stats reads below the transaction read limit', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedToken(t, 'tok_dense_history', stackId, 'laptop')
    const packed = Array.from({ length: 2_000 }, (_, i) => i.toString(36).padStart(22, '0')).join('')
    const usage = { harnesses: [{ ...usageDay().harnesses[0], projectKeys: [], projectKeysPacked: packed }] }
    const days = Array.from({ length: 400 }, (_, i) => {
      const date = new Date(NOW - (399 - i) * 86_400_000).toISOString().slice(0, 10)
      return { date, usage, ...(i === 399 ? { workflow: workflowDay(date) } : {}) }
    })
    const headers = { Authorization: 'Bearer tok_dense_history' }
    expect(packed.length * days.length).toBeGreaterThan(16 * 1024 * 1024)
    const requests = Array.from({ length: 3 }, (_, part) => JSON.stringify({
      payloads: [payload()],
      measuredDays: dayWire(days.slice(part * 140, (part + 1) * 140)),
      upload: { id: 'a'.repeat(64), part, parts: 3 },
    }))
    const upload = (body: string) => t.fetch('/api/cli/sync', { method: 'POST', headers, body })
    const premature = await upload(requests[2])
    expect(premature.status).toBe(400)
    for (const [part, request] of requests.entries()) {
      const response = await upload(request)
      expect(response.status, await response.text()).toBe(200)
      if (part < 2) {
        expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(0)
      }
    }
    const duplicate = await upload(requests[2])
    expect(duplicate.status).toBe(200)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(1)

    const core = await storedDays(t)
    expect(core).toHaveLength(400)
    expect(JSON.stringify(core).length).toBeLessThan(2 * 1024 * 1024)
    const manifest = await t.fetch('/api/cli/sync-manifest', { headers })
    expect(manifest.status).toBe(200)
    expect(await manifest.json()).toMatchObject({
      multipartUpload: true,
      days: days.map((day) => ({ date: day.date, fingerprint: dayFingerprint(day) })),
    })
    const reading = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(reading?.current?.projects).toBe(2_000)
    expect(reading?.previous?.projects).toBe(2_000)
    expect(await t.query(api.workflow.getStatsByStackSlug, { slug })).not.toBeNull()
  }, 30_000)

  test('retries a partial union exceeding the upload batch size without losing held identifiers', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedToken(t, 'tok_partial_dense', stackId, 'laptop')
    const date = '2026-08-28'
    const headers = { Authorization: 'Bearer tok_partial_dense' }
    const upload = async (start: number, partial: boolean) => {
      const packed = Array.from({ length: 6_000 }, (_, i) => (start + i).toString(36).padStart(22, '0')).join('')
      const usage = { harnesses: [{ ...usageDay().harnesses[0], projectKeys: [], projectKeysPacked: packed }] }
      const response = await t.fetch('/api/cli/sync', {
        method: 'POST', headers,
        body: JSON.stringify({ payloads: [payload()], measuredDays: dayWire([{ date, usage }], 120, partial) }),
      })
      expect(response.status, await response.text()).toBe(200)
    }
    await upload(0, false)
    await upload(6_000, true)
    const [first] = await storedDays(t)
    await upload(6_000, true)
    const [retry] = await storedDays(t)
    expect(retry.fingerprint).toBe(first.fingerprint)
    expect(retry.workspaceEvidenceBytes).toBe(12_000 * 22)
    expect((await t.query(api.measured.getUsageByStackSlug, { slug }))?.current?.projects).toBe(12_000)
    await upload(6_000, false)
    expect((await t.query(api.measured.getUsageByStackSlug, { slug }))?.current?.projects).toBe(6_000)
  })

  test('preflights a partial union above the storage bound and a complete reading can recover', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedToken(t, 'tok_partial_bound', stackId, 'laptop')
    const date = '2026-08-28'
    const headers = { Authorization: 'Bearer tok_partial_bound' }
    function dense(start: number): UsageDay {
      const keys = Array.from({ length: 18_000 }, (_, i) => (start + i).toString(36).padStart(22, '0'))
      return { harnesses: [{ ...usageDay().harnesses[0], projectKeys: [], projectKeysPacked: keys.join('') }] }
    }
    const upload = (days: DayIn[], partial = false) => t.fetch('/api/cli/sync', {
      method: 'POST', headers,
      body: JSON.stringify({ payloads: [payload()], measuredDays: dayWire(days, 120, partial) }),
    })
    const earlier = { date: '2026-08-27', usage: usageDay() }
    expect((await upload([{ date, usage: dense(0) }])).status).toBe(200)
    const before = (await storedDays(t))[0]
    const failed = await upload([earlier, { date, usage: dense(18_000) }], true)
    expect(failed.status).toBe(400)
    expect(await failed.text()).toContain('2026-08-28 exceeds the 768 KiB stored workspace evidence limit')
    expect(await storedDays(t)).toEqual([before])
    expect((await upload([earlier, { date, usage: dense(18_000) }])).status).toBe(200)
    expect((await t.query(api.measured.getUsageByStackSlug, { slug }))?.current?.projects).toBe(18_001)
  })

  test('an oversized exact read marks a lower bound and a shorter range still deduplicates', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok_workspace_read_bound', stackId, 'laptop')
    const keys = Array.from({ length: 10_000 }, (_, i) => i.toString(36).padStart(22, '0'))
    const days = Array.from({ length: 60 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10),
      usage: { harnesses: [{
        ...usageDay().harnesses[0],
        projectKeys: [],
        projectKeysPacked: [...keys.slice(0, -1), (10_000 + i).toString(36).padStart(22, '0')].join(''),
      }] },
    }))
    await publishMeasuredSync({
      runMutation: (fn, args) => t.mutation(fn, args),
    }, { tokenId, payloads: [payload()], measuredDays: dayWire(days) })

    const wide = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(wide?.current).toMatchObject({
      projects: 10_000, projectsPrecision: 'lower-bound', sessions: 30, totalTokens: 30_000,
    })
    const narrow = await t.query(api.measured.getUsageByStackSlug, { slug, range: '7d' })
    expect(narrow?.current).toMatchObject({ projects: 10_006, sessions: 7, totalTokens: 7_000 })
    expect(narrow?.current?.projectsPrecision).toBeUndefined()
  }, 20_000)

  test('a truncated base range does not return partial totals or project counts as exact', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await t.run(async (ctx) => {
      for (let i = 0; i <= 2_000; i++) {
        await ctx.db.insert('measuredDays', {
          stackId, machine: `source-${i}`, date: '2026-08-28',
          capturedAt: NOW, receivedAt: NOW, aggregateVersion: 'measured-days/v1',
          fingerprint: 'synthetic', usage: usageDay(),
        })
      }
    })
    const usage = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(usage).toMatchObject({ hasDays: true, dayReadIncomplete: true, current: null, previous: null, series: [] })
    expect(await t.query(api.workflow.getStatsByStackSlug, { slug })).toBeNull()
  }, 20_000)

  test('publishes all workspace identifiers from a dense day and reports the exact count', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok_dense_workspace', stackId, 'laptop')
    const date = '2026-08-28'
    const keys = Array.from({ length: 1_001 }, (_, i) => i.toString(36).padStart(22, '0'))
    const snapshot = payload()
    if (snapshot.schemaVersion !== 1) throw new Error('Expected a count snapshot')
    snapshot.activity.projects = keys.length
    const usage = { harnesses: [{
      ...usageDay().harnesses[0],
      projectKeys: [],
      projectKeysPacked: keys.join(''),
    }] }
    const day = { date, usage }
    const headers = { Authorization: 'Bearer tok_dense_workspace' }
    const response = await t.fetch('/api/cli/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({ trigger: 'auto', payloads: [snapshot], measuredDays: dayWire([day]) }),
    })
    expect(response.status, await response.text()).toBe(200)
    const manifest = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(manifest.days).toEqual([{ date, fingerprint: dayFingerprint(day) }])
    const events = await t.run((ctx) => ctx.db.query('activityEvents').collect())
    expect(events[0]?.event).toMatchObject({
      type: 'sync.landed', harnesses: [{ projects: 1_001 }],
    })
    const [stored] = await storedDays(t)
    expect(stored.usage?.harnesses[0].projectKeysPacked).toBeUndefined()
    expect(await t.run((ctx) => readMeasuredWorkspaceEvidence(ctx, stored))).toEqual(usage)
    // A deployed client's inline reading can overlap the packed evidence.
    const older = usageDay()
    older.harnesses[0].projectKeys = [keys[0], 'ZZZZZZZZZZZZZZZZZZZZZZ']
    const olderResponse = await t.fetch('/api/cli/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payloads: [payload()],
        measuredDays: dayWire([{ date, usage: older }], 120, true),
      }),
    })
    expect(olderResponse.status, await olderResponse.text()).toBe(200)
    const [merged] = await storedDays(t)
    const hydrated = await t.run((ctx) => readMeasuredWorkspaceEvidence(ctx, merged))
    expect(hydrated?.harnesses[0]).toMatchObject({
      projectKeys: [],
      projectKeysPacked: [...keys, 'ZZZZZZZZZZZZZZZZZZZZZZ'].join(''),
    })
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read?.current?.projects).toBe(1_002)
  })

  test.each([
    { length: 1_001, first: '/'.padEnd(22, 'x'), error: '22-character base64url' },
    { length: 1_001, first: '1'.padStart(22, '0'), error: 'sorted with no duplicates' },
    { length: 36_000, first: '0'.repeat(22), error: '768 KiB limit' },
  ])('refuses a packed day that violates $error before writing', async ({ length, first, error }) => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await seedToken(t, 'tok_invalid_workspace', stackId, 'laptop')
    const keys = Array.from({ length }, (_, i) => i.toString(36).padStart(22, '0'))
    keys[0] = first
    const response = await t.fetch('/api/cli/sync', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_invalid_workspace' },
      body: JSON.stringify({ payloads: [payload()], measuredDays: dayWire([{
        date: '2026-08-28',
        usage: { harnesses: [{ ...usageDay().harnesses[0], projectKeys: [], projectKeysPacked: keys.join('') }] },
      }]) }),
    })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(error)
    expect(await storedDays(t)).toEqual([])
  })

  test('saves a full 400-day reading within the per-mutation day budget', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 400 }, (_, i) => {
      const date = new Date(NOW - i * 86_400_000).toISOString().slice(0, 10)
      return { date, usage: usageDay(), workflow: workflowDay(date) }
    })
    let writes = 0
    const result = await publishMeasuredSync({
      runMutation: async (fn, args) => {
        // Model the production execution budget at the mutation boundary.
        // Validation reads no stored day and does not spend the write budget.
        if (args.phase !== 'validate') {
          if ((args.measuredDays?.days.length ?? 0) > 20) {
            throw new Error('Function execution timed out (maximum duration: 1s)')
          }
          writes++
        }
        return await t.mutation(fn, args)
      },
    }, { tokenId, payloads: [payload()], measuredDays: dayWire(days) })
    expect(result.stackSlug).toBeTruthy()
    expect(writes).toBeGreaterThan(1)
    expect(await storedDays(t)).toHaveLength(400)
    const manifest = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(manifest.days).toHaveLength(400)
    expect(new Set(manifest.days.map((day) => day.fingerprint)).size).toBe(400)
    const inventories = await t.run((ctx) => ctx.db.query('measuredInventory').collect())
    expect(inventories).toHaveLength(1)
    expect(inventories[0].legacy).toBeUndefined()
    const events = await t.run((ctx) => ctx.db.query('activityEvents').collect())
    expect(events.filter((row) => row.event.type === 'sync.landed')).toHaveLength(1)
  })

  test('bounds dense batches by bytes even below the day-count limit', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const usage = usageDay()
    usage.harnesses[0].projectKeys = Array.from({ length: 1_000 }, (_, i) =>
      i.toString(36).padStart(22, 'A'),
    )
    const days = Array.from({ length: 12 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10), usage,
    }))
    let batches = 0
    await publishMeasuredSync({ runMutation: async (fn, args) => {
      if (args.phase === 'days' || args.phase === 'validate') {
        if (args.phase === 'days') batches++
        expect(new TextEncoder().encode(JSON.stringify(args.measuredDays.days)).length)
          .toBeLessThan(256 * 1024)
      }
      return await t.mutation(fn, args)
    } }, { tokenId, payloads: [payload()], measuredDays: dayWire(days) })
    expect(batches).toBeGreaterThan(1)
    expect(await storedDays(t)).toHaveLength(12)
  })

  test('the HTTP route publishes all batches and one completion event', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await seedToken(t, 'tok_http', stackId, 'laptop')
    const days = Array.from({ length: 41 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10), usage: usageDay(),
    }))
    const response = await t.fetch('/api/cli/sync', {
      method: 'POST', headers: { Authorization: 'Bearer tok_http' },
      body: JSON.stringify({ payloads: [payload()], measuredDays: dayWire(days) }),
    })
    expect(response.status).toBe(200)
    expect(await storedDays(t)).toHaveLength(41)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(1)
  })

  test('rechecks automatic-sync permission between batches', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 41 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10), usage: usageDay(),
    }))
    let batches = 0
    await expect(publishMeasuredSync({ runMutation: async (fn, args) => {
      if (args.phase === 'days' && ++batches === 2) {
        await t.run((ctx) => ctx.db.patch(stackId, { autoSync: { enabled: false, frequencyHours: 6 } }))
      }
      return await t.mutation(fn, args)
    } }, { tokenId, trigger: 'auto', payloads: [payload()], measuredDays: dayWire(days) }))
      .rejects.toThrow(/Auto-sync is off/)
    expect(await storedDays(t)).toHaveLength(20)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(0)
  })

  test('refuses an invalid later day before storing the first batch', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 21 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10),
      usage: usageDay(),
    }))
    days[20].usage.harnesses[0].sessions = -1
    await expect(publishMeasuredSync({
      runMutation: (fn, args) => t.mutation(fn, args),
    }, { tokenId, payloads: [payload()], measuredDays: dayWire(days) }))
      .rejects.toThrow(/non-negative/)
    expect(await storedDays(t)).toHaveLength(0)
  })

  test('refuses an invalid inventory before committing any day batch', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 21 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10), usage: usageDay(),
    }))
    await expect(publishMeasuredSync({ runMutation: (fn, args) => t.mutation(fn, args) }, {
      tokenId,
      payloads: [payload({ harness: { name: 'claude-code', version: 'bad\nversion' } })],
      measuredDays: dayWire(days),
    })).rejects.toThrow(/harness.version/)
    expect(await storedDays(t)).toHaveLength(0)
  })

  test('pins all batches to the stack approved at the HTTP boundary', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const { stackId: otherStackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 41 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10), usage: usageDay(),
    }))
    let batches = 0
    await expect(publishMeasuredSync({ runMutation: async (fn, args) => {
      if (args.phase === 'days' && ++batches === 2) {
        await t.run((ctx) => ctx.db.patch(tokenId, { stackId: otherStackId }))
      }
      return await t.mutation(fn, args)
    } }, { tokenId, expectedStackId: stackId, payloads: [payload()], measuredDays: dayWire(days) }))
      .rejects.toThrow(/no longer linked/)
    const stored = await storedDays(t)
    expect(stored).toHaveLength(20)
    expect(stored.every((day) => day.stackId === stackId)).toBe(true)
  })

  test('keeps committed days resumable when a later batch fails, without a completion event', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days = Array.from({ length: 41 }, (_, i) => ({
      date: new Date(NOW - i * 86_400_000).toISOString().slice(0, 10),
      usage: usageDay(),
    }))
    let batches = 0
    await expect(publishMeasuredSync({
      runMutation: async (fn, args) => {
        if (args.phase === 'days' && ++batches === 2) throw new Error('Interrupted')
        return await t.mutation(fn, args)
      },
    }, { tokenId, payloads: [payload()], measuredDays: dayWire(days) }))
      .rejects.toThrow('Interrupted')
    expect(await storedDays(t)).toHaveLength(20)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(0)
    expect(await t.run((ctx) => ctx.db.query('measuredInventory').collect())).toHaveLength(0)
    const manifest = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    const held = new Set(manifest.days.map((day) => day.date))
    await publishMeasuredSync({ runMutation: (fn, args) => t.mutation(fn, args) }, {
      tokenId, payloads: [payload()], measuredDays: dayWire(days.filter((day) => !held.has(day.date))),
    })
    expect(await storedDays(t)).toHaveLength(41)
    expect(await t.run((ctx) => ctx.db.query('activityEvents').collect())).toHaveLength(1)
  })
})

describe('the day manifest', () => {
  test('lists the machine’s dates with fingerprints, stable across an identical re-publish', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    const days: DayIn[] = [
      { date: '2026-08-28', usage: usageDay() },
      { date: '2026-08-27', usage: usageDay(), workflow: workflowDay('2026-08-27') },
    ]
    await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire(days) })
    await publish(t, stackId, {
      machine: 'vps',
      measuredDays: dayWire([{ date: '2026-08-20', usage: usageDay() }]),
    })

    const first = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(first.retentionDays).toBe(400)
    expect(first.aggregateVersion).toBe('measured-days/v1')
    expect(first.days.map((d) => d.date)).toEqual(['2026-08-27', '2026-08-28'])

    vi.setSystemTime(NOW + 60_000)
    await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire(days) })
    const second = await t.query(internal.measured.getDayManifestForToken, { tokenId })
    expect(second.days).toEqual(first.days)
  })

  test('refuses a token that is not linked to a stack', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    const tokenId = await seedToken(t, 'tok', stackId, 'laptop')
    await t.run(async (ctx) => ctx.db.patch(tokenId, { stackId: undefined }))
    await expect(
      t.query(internal.measured.getDayManifestForToken, { tokenId })
    ).rejects.toThrow(/not linked/)
  })
})

describe('getUsageByStackSlug', () => {
  async function seedRanges(t: Ctx, stackId: Id<'stacks'>) {
    // Today, yesterday, 8 days ago (inside 30d, outside 7d) and 40 days ago
    // (previous 30d only). All on the laptop; the vps has today only.
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([
        { date: '2026-08-28', usage: usageDay({ sessions: 1, input: 100, usd: 0.1 }) },
        { date: '2026-08-27', usage: usageDay({ sessions: 2, input: 200, usd: 0.2 }) },
        { date: '2026-08-20', usage: usageDay({ sessions: 4, input: 400, usd: 0.4 }) },
        { date: '2026-07-19', usage: usageDay({ sessions: 8, input: 800, usd: 0.8 }) },
      ]),
    })
    await publish(t, stackId, {
      machine: 'vps',
      measuredDays: dayWire([
        { date: '2026-08-28', usage: usageDay({ sessions: 16, input: 1_600, usd: 1.6 }) },
      ]),
    })
  }

  test('30d folds every machine and reads the previous 30 days', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedRanges(t, stackId)

    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read).toMatchObject({
      range: '30d',
      from: '2026-07-30',
      to: '2026-08-28',
      hasDays: true,
    })
    expect(read?.current).toMatchObject({
      sessions: 23,
      totalTokens: 2_300,
      activeDays: 3,
      projects: 1,
      cost: { usd: 2.3, estimated: false, pricedShare: 1 },
    })
    expect(read?.current?.dates).toEqual(['2026-08-20', '2026-08-27', '2026-08-28'])
    expect(read?.previous).toMatchObject({ sessions: 8, totalTokens: 800 })
    expect(read?.series).toEqual([
      { date: '2026-08-20', tokens: 400, sessions: 4 },
      { date: '2026-08-27', tokens: 200, sessions: 2 },
      { date: '2026-08-28', tokens: 1_700, sessions: 17 },
    ])
    expect(read?.receivedAt).toBe(NOW)
  })

  test('7d and 24h narrow the window, and an empty previous side is null', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedRanges(t, stackId)

    const week = await t.query(api.measured.getUsageByStackSlug, { slug, range: '7d' })
    expect(week).toMatchObject({ from: '2026-08-22', to: '2026-08-28' })
    expect(week?.current?.sessions).toBe(19)
    expect(week?.previous?.sessions).toBe(4)

    const day = await t.query(api.measured.getUsageByStackSlug, { slug, range: '24h' })
    expect(day).toMatchObject({ from: '2026-08-28', to: '2026-08-28' })
    expect(day?.current?.sessions).toBe(17)
    expect(day?.previous?.sessions).toBe(2)

    vi.setSystemTime(Date.parse('2026-09-20T00:00:00Z'))
    const later = await t.query(api.measured.getUsageByStackSlug, { slug, range: '7d' })
    expect(later?.current).toBeNull()
    expect(later?.previous).toBeNull()
    expect(later?.hasDays).toBe(true)
  })

  test('a machine ordinal narrows to that machine, and the list names both', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await seedRanges(t, stackId)
    const read = await t
      .withIdentity(IDENTITY)
      .query(api.measured.getUsageByStackSlug, { slug, machineOrdinal: 2 })
    expect(read?.machines).toEqual([
      { machine: 'laptop', machineOrdinal: 1 },
      { machine: 'vps', machineOrdinal: 2 },
    ])
    expect(read?.current?.sessions).toBe(16)
    expect(
      await t.query(api.measured.getUsageByStackSlug, { slug, machineOrdinal: 9 })
    ).toBeNull()
    // The public read withholds the names and keeps the positions.
    const anon = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(anon?.machines).toEqual([
      { machine: null, machineOrdinal: 1 },
      { machine: null, machineOrdinal: 2 },
    ])
  })

  test('publishCost off strips every dollar', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t, { publishCost: false })
    await seedRanges(t, stackId)
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read?.current?.cost).toBeNull()
    expect(read?.current?.models.map((m) => m.usd)).toEqual([null])
    expect(read?.current?.models[0]?.pricingTables).toEqual([])
    expect(read?.current?.totalTokens).toBe(2_300)
  })

  test('an unpriced day is filled at the table rate for that day, and the figure says so', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([
        { date: '2026-08-28', usage: usageDay({ input: 1_000_000, usd: 1.5 }) },
        // claude-haiku-4-5 is $1 per million input tokens in the shared table.
        { date: '2026-08-27', usage: usageDay({ input: 1_000_000 }) },
      ]),
    })
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read?.current?.models[0]).toMatchObject({
      id: 'claude-haiku-4-5',
      usd: 2.5,
      estimated: true,
    })
    expect(read?.current?.cost).toMatchObject({ usd: 2.5, estimated: true, pricedShare: 1 })
  })

  test('a model no table prices leaves its tokens out of the priced share', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([
        { date: '2026-08-28', usage: usageDay({ input: 1_000, usd: 1 }) },
        { date: '2026-08-27', usage: usageDay({ input: 1_000, model: 'mystery-model' }) },
      ]),
    })
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read?.current?.cost).toMatchObject({ usd: 1, estimated: true, pricedShare: 0.5 })
    expect(read?.current?.models.find((m) => m.id === 'mystery-model')?.usd).toBeNull()
  })

  test('a stack with only snapshots answers hasDays false with no reading', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await publish(t, stackId, { machine: 'laptop' })
    const read = await t.query(api.measured.getUsageByStackSlug, { slug })
    expect(read).toMatchObject({ hasDays: false, current: null, previous: null, series: [] })
    expect(read?.machines).toEqual([{ machine: null, machineOrdinal: 1 }])
  })

  test('a legacy false stack still has public usage', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t, { published: false })
    await seedRanges(t, stackId)
    expect(await t.query(api.measured.getUsageByStackSlug, { slug })).toMatchObject({
      hasDays: true,
    })
  })
})

describe('the workflow read over the new table', () => {
  test('folds the workflow blocks of the day rows', async () => {
    const t = convexTest(schema, modules)
    const { stackId, slug } = await seedStack(t)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([
        { date: '2026-08-28', usage: usageDay(), workflow: workflowDay('2026-08-28') },
        { date: '2026-08-27', workflow: workflowDay('2026-08-27') },
        { date: '2026-08-26', usage: usageDay() },
      ]),
    })
    const view = await t.query(api.workflow.getWorkflowByStackSlug, { slug })
    expect(view?.window.days).toBe(2)
    expect(view?.section.git.commits).toBe(2)
  })
})

test('partial syncs retain recorded usage and workflow, add new models, and are idempotent', async () => {
  const t = convexTest(schema, modules)
  const { stackId } = await seedStack(t)
  const date = '2026-08-28'
  const original = { date, usage: usageDay({ input: 1000, usd: 1 }), workflow: workflowDay(date) }
  await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([original]) })
  const smaller = usageDay({ input: 100, usd: 0.1 })
  smaller.harnesses[0].models.push(...usageDay({ model: 'new-model', input: 50 }).harnesses[0].models)
  const wire = dayWire([{ date, usage: smaller }, { date: '2026-08-27', usage: usageDay({ input: 75 }) }], 120, true)
  await publish(t, stackId, { machine: 'laptop', measuredDays: wire })
  const first = (await storedDays(t)).find(row => row.date === date)!
  expect(first.usage?.harnesses[0].models).toContainEqual(original.usage.harnesses[0].models[0])
  expect(first.usage?.harnesses[0].models).toHaveLength(2)
  expect(first.workflow).toEqual(original.workflow)
  expect(first.fingerprint).toBe(dayFingerprint({ date, usage: first.usage, workflow: first.workflow }))
  await publish(t, stackId, { machine: 'laptop', measuredDays: wire })
  const repeated = (await storedDays(t)).find(row => row.date === date)!
  expect(repeated.fingerprint).toBe(first.fingerprint)
  expect(await storedDays(t)).toHaveLength(2)
  await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([{ date }], 120, true) })
  expect((await storedDays(t)).find(row => row.date === date)?.fingerprint).toBe(first.fingerprint)
})

test('partial syncs grow covered models but retain incomparable token buckets and absent harnesses', async () => {
  const t = convexTest(schema, modules)
  const { stackId } = await seedStack(t)
  const date = '2026-08-28'
  const held = usageDay({ input: 1000, usd: 1, sessions: 3 })
  held.harnesses[0].models[0].tokens.output = 20
  held.harnesses.push(...usageDay({ harness: 'cursor', input: 500 }).harnesses)
  await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([{ date, usage: held }]) })
  const incomparable = usageDay({ input: 2000, usd: 2 })
  await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([{ date, usage: incomparable }], 120, true) })
  let row = (await storedDays(t))[0]
  expect(row.usage).toEqual(held)
  const fuller = usageDay({ input: 2000, usd: 2, sessions: 4 })
  fuller.harnesses[0].models[0].tokens.output = 30
  await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([{ date, usage: fuller }], 120, true) })
  row = (await storedDays(t))[0]
  expect(row.usage?.harnesses[0]).toEqual(fuller.harnesses[0])
  expect(row.usage?.harnesses[1]).toEqual(held.harnesses[1])
})

describe('partial syncs per harness', () => {
  const date = '2026-08-28'
  const efficiency = {
    countBucketRuleVersion: 'log-buckets/v1',
    sizeBucketRuleVersion: 'log-buckets/v2',
    callGaps: [{ bucket: 5, calls: 3 }],
    callsAfterGap: 1,
    cacheWriteAfterGap: 2_000,
    inputAfterGap: 10,
    orphanCacheWrites: 0,
    orphanCacheWriteTokens: 0,
    sessionMaxContext: [{ bucket: 30, sessions: 2 }],
    sessionCalls: [{ bucket: 2, sessions: 2 }],
    shortSessions: 1,
    shortSessionFirstCallTokens: 30_000,
    sessionsCompacted: 0,
    toolResults: [],
  }
  /** One day holding a Claude Code and a Cursor harness in both halves. */
  function twoHarnessDay(sessions: number, withEfficiency = false): DayIn {
    const usage = usageDay({ sessions, input: 1000 * sessions })
    usage.harnesses.push(...usageDay({ harness: 'cursor', sessions, input: 10 }).harnesses)
    const workflow = workflowDay(date)
    workflow.harnesses[0].sessions = sessions
    if (withEfficiency) workflow.harnesses[0].efficiency = efficiency
    workflow.harnesses.push({ ...workflow.harnesses[0], harness: 'cursor', efficiency: undefined })
    delete workflow.harnesses[1].efficiency
    return { date, usage, workflow }
  }

  test('a complete harness replaces its stored reading while an incomplete one only adds', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([twoHarnessDay(2)]) })
    const next = twoHarnessDay(5, true)
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([next], 120, true, ['cursor']),
    })
    const row = (await storedDays(t))[0]
    const claude = row.workflow?.harnesses.find((h: { harness: string }) => h.harness === 'claude-code')
    const cursor = row.workflow?.harnesses.find((h: { harness: string }) => h.harness === 'cursor')
    // Claude Code scanned completely: the new reading, efficiency included.
    expect(claude?.sessions).toBe(5)
    expect(claude?.efficiency).toEqual(efficiency)
    expect(row.usage?.harnesses.find((h: { harness: string }) => h.harness === 'claude-code')?.sessions).toBe(5)
    // Cursor did not: its stored workflow reading stays.
    expect(cursor?.sessions).toBe(2)
  })

  test('an older client still adds a block the stored harness never had', async () => {
    const t = convexTest(schema, modules)
    const { stackId } = await seedStack(t)
    await publish(t, stackId, { machine: 'laptop', measuredDays: dayWire([twoHarnessDay(2)]) })
    await publish(t, stackId, {
      machine: 'laptop',
      measuredDays: dayWire([twoHarnessDay(5, true)], 120, true),
    })
    const claude = (await storedDays(t))[0].workflow?.harnesses.find(
      (h: { harness: string }) => h.harness === 'claude-code',
    )
    // Every harness is partial: the stored figures stay, the new block lands.
    expect(claude?.sessions).toBe(2)
    expect(claude?.efficiency).toEqual(efficiency)
  })
})

test('deleting a stack fences auto-sync immediately and drains measured history in retryable batches', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  // An unbounded scan or delete cannot pass under these limits.
  const t = convexTest({ schema, modules, transactionLimits: { documentsRead: 24, documentsWritten: 24 } })
  const { stackId, slug } = await seedStack(t, { autoSync: { enabled: true, frequencyHours: 6 } })
  const tokenId = await seedToken(t, 'machine', stackId, 'laptop')
  const sync = () => t.mutation(internal.measured.publishForToken, {
    tokenId, trigger: 'auto', payloads: [payload()],
    measuredDays: dayWire([{ date: '2026-08-28', usage: usageDay() }]),
  })
  await sync()
  await t.finishAllScheduledFunctions(vi.runAllTimers)
  await t.run(async ctx => {
    await ctx.db.insert('measuredAccountEvidence', { stackId, date: '2026-08-28', harnesses: [] })
    expect(await ctx.db.query('measuredModelCounts').first()).toMatchObject({ days: 1 })
  })
  for (let start = 0; start < 80; start += 10) {
    await t.run(async ctx => {
      for (let i = start; i < start + 10; i++) {
        const workspaceEvidence = await ctx.db.insert('measuredWorkspaceEvidence', { harnesses: [] })
        await ctx.db.insert('measuredDays', {
          stackId, machine: String(i), date: '2026-08-27', capturedAt: NOW, receivedAt: NOW,
          workspaceEvidence, aggregateVersion: 'measured-days/v1', fingerprint: String(i),
        })
      }
    })
  }
  await t.withIdentity(IDENTITY).mutation(api.stackDeletion.remove, { stackId })
  expect(await t.query(api.measured.getUsageByStackSlug, { slug })).toBeNull()
  expect(await t.query(api.leaderboard.get, {})).toMatchObject({ stackCount: 0, totalTokens: 0 })
  expect(await t.query(internal.measured.getSyncConfigForStack, { stackId })).toBeNull()
  await expect(sync()).rejects.toThrow('Linked stack no longer exists')
  const headers = { Authorization: 'Bearer machine' }
  const config = await t.fetch('/api/cli/sync-config', { headers })
  expect(await config.json()).toMatchObject({ stack: null, autoSync: null, publishWorkflow: false })
  const send = () => t.fetch('/api/cli/sync', {
    headers, method: 'POST', body: JSON.stringify({ trigger: 'auto', payloads: [payload()] }),
  })
  expect((await send()).status).toBe(401)
  await t.mutation(internal.stackDeletion.cleanup, { stackId })
  expect(await t.run(ctx => ctx.db.query('measuredDays').first())).not.toBeNull()
  await t.finishAllScheduledFunctions(vi.runAllTimers)
  await t.mutation(internal.stackDeletion.cleanup, { stackId })
  expect(await (await send()).json()).toMatchObject({ error: expect.stringContaining('login') })
  await t.run(async ctx => {
    for (const table of ['measuredDays', 'measuredWorkspaceEvidence', 'measuredModelCounts',
      'measuredAccountEvidence', 'measuredSyncState', 'measuredMachineOrdinals', 'measuredInventory',
      'leaderboardRollups', 'cliTokens'] as const) {
      expect(await ctx.db.query(table).first(), table).toBeNull()
    }
  })
})

test('stalled deletion survives a failed counter update and resumes after repair', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  const t = convexTest(schema, modules)
  const { stackId } = await seedStack(t)
  const day = await t.run(ctx => ctx.db.insert('measuredDays', {
    stackId, date: '2026-08-28', capturedAt: NOW, receivedAt: NOW, usage: usageDay(),
    aggregateVersion: 'measured-days/v1', fingerprint: 'day', modelIdsCounted: true,
  }))
  const owner = t.withIdentity(IDENTITY)
  await owner.mutation(api.stackDeletion.remove, { stackId })
  // Run the failing job directly so its application error is observable.
  vi.clearAllTimers()
  const cleanup = () => t.mutation(internal.stackDeletion.cleanup, { stackId })
  await expect(cleanup()).rejects.toThrow('underflow')
  await owner.mutation(api.stackDeletion.remove, { stackId })
  expect(await t.run(ctx => ctx.db.get(day))).not.toBeNull()
  const pending = () => t.run(ctx => ctx.db.query('pendingStackDeletions').unique())
  expect(await pending()).toMatchObject({ stackId })
  const resume = () => t.mutation(internal.stackDeletion.resumeStalled, {})
  expect(await resume()).toBe(0)
  vi.setSystemTime(Date.now() + 10 * 60_000)
  expect(await resume()).toBe(1)
  vi.clearAllTimers()
  await expect(cleanup()).rejects.toThrow('underflow')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    vi.setSystemTime(Date.now() + 30 * 60_000)
    await t.run(ctx => ctx.db.insert('measuredModelCounts', { model: 'claude-haiku-4-5', days: 1 }))
    expect(await resume()).toBe(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining(stackId))
    expect(await resume()).toBe(0)
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    await cleanup()
    expect(await pending()).toBeNull()
    expect(await t.run(ctx => ctx.db.get(day))).toBeNull()
    expect(await t.run(ctx => ctx.db.query('measuredModelCounts').first())).toBeNull()
  } finally {
    log.mockRestore()
  }
})

// The rate check runs after bearer validation and before the destination read.
// Simulate deletion committing at that boundary, using the real HTTP actions.
function duringRequest(removeToken: boolean) {
  return convexTest(schema, {
    ...modules,
    './rateLimit.ts': async () => ({
      checkRateLimit: internalMutation({
        args: { key: v.string() },
        handler: async ctx => {
          const token = await ctx.db.query('cliTokens').unique()
          if (!token?.stackId) throw new Error('Expected one bound test token')
          await ctx.db.delete(token.stackId)
          if (removeToken) await ctx.db.delete(token._id)
          return { allowed: true }
        },
      }),
    }),
  })
}

test.each(['sync', 'sync-manifest', 'auto-sync'])('%s returns the usual 401 when cleanup removes a validated token', async path => {
  const t = duringRequest(true)
  const { stackId } = await seedStack(t)
  await seedToken(t, 'machine', stackId)
  const send = () => t.fetch(`/api/cli/${path}`, {
    headers: { Authorization: 'Bearer machine' },
    ...(path === 'sync-manifest' ? {} : {
      method: 'POST',
      body: JSON.stringify(path === 'sync' ? { payloads: [payload()], trigger: 'auto' } : { enabled: true }),
    }),
  })
  const racing = await send()
  expect(racing.status).toBe(401)
  const fresh = await send()
  expect(fresh.status).toBe(401)
  expect(await racing.json()).toEqual(await fresh.json())
})

test('in-flight restore cannot switch to another stack on deletion', async () => {
  const t = duringRequest(false)
  const { stackId } = await seedStack(t)
  await t.withIdentity(IDENTITY).mutation(api.stacks.create, {
    name: 'Other', oneLiner: 'Other files', toolSubscriptions: [],
  })
  await seedToken(t, 'machine', stackId)
  const result = await t.fetch('/api/cli/stacks', { headers: { Authorization: 'Bearer machine' } })
  expect(result.status).toBe(409)
  expect(await result.json()).toMatchObject({ error: expect.stringContaining('login') })
})
