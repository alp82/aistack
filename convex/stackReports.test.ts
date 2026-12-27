/// <reference types="vite/client" />
import { ADMIN_EMAILS } from './lib/admin'
import { convexTest } from 'convex-test'
import { expect, test } from 'vitest'
import schema from './schema'
import { api, internal } from './_generated/api'
import type { MutationCtx } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import { sha256Hex } from './httpCli'

/**
 * A sync reopens the reports against a stack, the way a meaningful edit does:
 * the admin's low-quality mark drops, the flags stay, and the stack returns to
 * the admin flagged queue so the admin can judge it again.
 */

const modules = import.meta.glob('./**/*.{js,ts}')

async function seedStack(
  t: ReturnType<typeof convexTest>,
  userId: string,
  publicStack = true,
): Promise<{ stackId: Id<'stacks'>; tokenId: Id<'cliTokens'> }> {
  await t.run(async (ctx: MutationCtx) =>
    ctx.db.insert('creators', {
      name: `Creator ${userId}`,
      slug: `creator-${userId}`,
      userId,
      verified: false,
      personalPages: [],
      projectPages: [],
      createdAt: Date.now(),
    }),
  )
  const asCreator = t.withIdentity({ tokenIdentifier: `convex|${userId}` })
  const created = await asCreator.mutation(api.stacks.create, {
    name: 'S',
    oneLiner: 'o',
    toolSubscriptions: [],
  })
  if (publicStack) await t.withIdentity({ email: ADMIN_EMAILS[0] }).mutation(api.admin.approveStack, { stackId: created._id })
  const tokenId = await t.run(async (ctx: MutationCtx) =>
    ctx.db.insert('cliTokens', {
      tokenHash: await sha256Hex(`bearer-${userId}`),
      userId,
      scopes: ['collect', 'sync'],
      stackId: created._id,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      lastUsedAt: Date.now(),
    }),
  )
  return { stackId: created._id, tokenId }
}

function payload(tokens: number) {
  return {
    schemaVersion: 1 as const,
    capturedAt: Date.now(),
    window: { days: 30, from: '2026-07-01', to: '2026-07-31' },
    harness: { name: 'claude-code', version: '1.0.0' },
    pricingTable: null,
    activity: {
      sessions: 3,
      activeDays: 2,
      projects: 1,
      totalTokens: tokens,
      cacheHitShare: 0.5,
      subagentShare: 0,
    },
    models: [],
    inventory: {
      builtinTools: [],
      mcpServers: [],
      skills: [],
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
    coverage: { filesScanned: 1, filesUnreadable: 0, linesParsed: 10, linesFailed: 0 },
    excludedTokens: { unpriced: 0, synthetic: 0 },
  }
}

async function flags(
  t: ReturnType<typeof convexTest>,
  stackId: Id<'stacks'>,
): Promise<Doc<'stackFlags'>[]> {
  return await t.run((ctx: MutationCtx) =>
    ctx.db
      .query('stackFlags')
      .withIndex('by_stackId', (q) => q.eq('stackId', stackId))
      .collect(),
  )
}

test('a sync clears the low-quality mark and keeps the reports for the admin queue', async () => {
  const t = convexTest(schema, modules)
  const { stackId, tokenId } = await seedStack(t, 'owner1')

  const reporter = t.withIdentity({ tokenIdentifier: 'convex|reporter1' })
  await reporter.mutation(api.stacks.reportStack, { stackId })
  await t.run((ctx: MutationCtx) => ctx.db.patch(stackId, { isLowQuality: true }))
  expect(await flags(t, stackId)).toHaveLength(1)

  await t.mutation(internal.measured.publishForToken, {
    tokenId,
    payloads: [payload(1)],
  })

  expect(await flags(t, stackId)).toHaveLength(1)
  const stack = await t.run((ctx: MutationCtx) => ctx.db.get(stackId))
  expect(stack?.isLowQuality).toBe(false)
  expect((await reporter.query(api.stacks.getReportStatus, { stackId })).reported).toBe(true)
})

test('a sync against an unreported stack leaves the stack row alone', async () => {
  const t = convexTest(schema, modules)
  const { stackId, tokenId } = await seedStack(t, 'owner2')
  const before = await t.run((ctx: MutationCtx) => ctx.db.get(stackId))

  await t.mutation(internal.measured.publishForToken, {
    tokenId,
    payloads: [payload(1)],
  })

  const after = await t.run((ctx: MutationCtx) => ctx.db.get(stackId))
  expect(after?.isLowQuality).toBeUndefined()
  expect(after?.updatedAt).toBe(before?.updatedAt)
})

test('the first completed machine sync with usage opens the returned link', async () => {
  const t = convexTest(schema, modules)
  const { stackId, tokenId } = await seedStack(t, 'machine', false)
  const owner = t.withIdentity({ tokenIdentifier: 'convex|machine' })
  expect((await owner.query(api.stacks.listMine))[0]._id).toBe(stackId)
  const empty = payload(0)
  empty.activity.sessions = 0
  empty.activity.activeDays = 0
  const { stackSlug: slug } = await t.mutation(internal.measured.publishForToken, {
    tokenId, payloads: [empty],
  })
  expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
  const result = await t.mutation(internal.measured.publishForToken, {
    tokenId, payloads: [payload(150)],
  })
  expect(result.stackSlug).toBe(slug)
  expect(await t.query(api.stacks.getBySlug, { slug })).toMatchObject({ _id: stackId })
  expect(await t.query(api.measured.getUsageByStackSlug, { slug })).not.toBeNull()
})

test('a sync cannot reopen or release a marked hidden stack', async () => {
  const t = convexTest(schema, modules)
  const { stackId, tokenId } = await seedStack(t, 'held', false)
  await t.withIdentity({ email: ADMIN_EMAILS[0] }).mutation(api.admin.markStackLowQuality, { stackId })
  const { stackSlug: slug } = await t.mutation(internal.measured.publishForToken, {
    tokenId, payloads: [payload(100)],
  })
  expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
  expect(await t.query(api.measured.getUsageByStackSlug, { slug })).toBeNull()
  expect(await t.run(ctx => ctx.db.get(stackId))).toMatchObject({ isLowQuality: true, publicationHold: true })
})

test('historical usage publishes on completion even outside the snapshot window', async () => {
  const t = convexTest(schema, modules)
  const { tokenId } = await seedStack(t, 'history', false)
  const empty = payload(0)
  empty.activity.sessions = 0
  empty.activity.activeDays = 0
  const measuredDays = {
    aggregateVersion: 'measured-days/v1',
    days: [{ date: '2026-06-05', usage: { harnesses: [{
      harness: 'claude-code', sessions: 1, projectKeys: [], subagentTokens: 0,
      excludedTokens: { unpriced: 0, synthetic: 0 }, models: [],
    }] } }],
  }
  const { stackSlug: slug } = await t.mutation(internal.measured.publishForToken, {
    tokenId, payloads: [empty], phase: 'days', measuredDays,
  })
  expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
  await t.mutation(internal.measured.publishForToken, {
    tokenId, payloads: [empty], measuredDays: { ...measuredDays, days: [] },
  })
  expect(await t.query(api.stacks.getBySlug, { slug })).toMatchObject({ slug })
})
