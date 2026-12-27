/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { expect, test } from 'vitest'
import { api, internal } from './_generated/api'
import { ADMIN_EMAILS } from './lib/admin'
import schema from './schema'

const modules = import.meta.glob('./**/*.{js,ts}')
const subscription = {
  toolSlug: 'writer', kind: 'main', primaryUsageLabel: 'Writing',
  price: { pricingType: 'usage' }, priceKind: 'regular',
} as const
const input = {
  name: 'Research desk', oneLiner: 'Notes for my next essay',
  toolSubscriptions: [subscription], projects: [{ name: 'Hidden project' }],
}

async function setup() {
  const t = convexTest(schema, modules)
  const owner = t.withIdentity({ tokenIdentifier: 'convex|owner' })
  const other = t.withIdentity({ tokenIdentifier: 'convex|other' })
  const admin = t.withIdentity({ email: ADMIN_EMAILS[0] })
  const creatorId = await t.run(ctx => ctx.db.insert('creators', {
    slug: 'writer', name: 'Sam Rivera', userId: 'owner', verified: false, discordUserId: '123',
    personalPages: [{ name: 'Secret page', url: 'https://example.org' }], projectPages: [], createdAt: 1,
  }))
  const toolId = await t.run(ctx => ctx.db.insert('tools', {
    name: 'Writer', slug: subscription.toolSlug, shortId: 'writer', categories: [], tiers: [],
    reviewStatus: 'pending', createdAt: 1, updatedAt: 1,
  }))
  return { t, owner, other, admin, creatorId, toolId }
}

test('approved on create, added on edit or approved later, then permanent', async () => {
  const { t, owner, admin, toolId } = await setup()
  const pending = await owner.mutation(api.stacks.create, input)
  const empty = await owner.mutation(api.stacks.create, { ...input, toolSubscriptions: [] })
  expect(await t.query(api.stacks.listPublic)).toEqual([])
  await admin.mutation(api.admin.approveTool, { toolId })
  expect(await t.query(api.stacks.listPublic)).toMatchObject([{ slug: pending.slug }])
  await owner.mutation(api.stacks.update, { stackId: empty._id, toolSubscriptions: [subscription] })
  const approved = await owner.mutation(api.stacks.create, input)
  expect(await t.query(api.stacks.listPublic)).toHaveLength(3)
  await admin.mutation(api.admin.rejectTool, { toolId })
  await owner.mutation(api.stacks.update, { stackId: approved._id, toolSubscriptions: [] })
  const rejected = await owner.mutation(api.stacks.create, input)
  expect(await t.query(api.stacks.getBySlug, { slug: rejected.slug })).toBeNull()
  expect(await t.query(api.stacks.listPublic)).toHaveLength(3)
  expect((await t.query(api.creators.getByHandle, { handle: 'writer' }))?.stacks).toHaveLength(3)
})

test('only admin can approve, marked holds survive tool approval and edits', async () => {
  const { t, admin, owner, toolId } = await setup()
  const first = await owner.mutation(api.stacks.create, input)
  const second = await owner.mutation(api.stacks.create, input)
  const stackId = first._id
  expect(await admin.query(api.admin.getHiddenStacks)).toMatchObject([{ _id: second._id }, { _id: stackId }])
  expect(await owner.query(api.admin.getHiddenStacks)).toBeNull()
  await expect(owner.mutation(api.admin.approveStack, { stackId })).rejects.toThrow('Unauthorized')
  await admin.mutation(api.admin.approveStack, { stackId: second._id })
  await admin.mutation(api.admin.markStackLowQuality, { stackId })
  await admin.mutation(api.admin.approveTool, { toolId })
  await owner.mutation(api.stacks.update, { stackId, toolSubscriptions: [subscription] })
  await expect(admin.mutation(api.admin.approveStack, { stackId })).rejects.toThrow('no longer')
  expect(await admin.query(api.admin.getHiddenStacks)).toEqual([])
  expect(await admin.query(api.admin.getLowQualityStacks)).toMatchObject([{ _id: stackId }])
  expect(await t.query(api.stacks.listPublic)).toMatchObject([{ slug: second.slug }])
})

test('existing rows have no hold and stay visible alongside new rows without a migration', async () => {
  const { t, owner, creatorId } = await setup()
  const stackId = await t.run(ctx => ctx.db.insert('stacks', {
    creatorId, slug: 'old', shortId: 'abc123', name: 'Legacy', oneLiner: 'No tools',
    toolSubscriptions: [], hasUsageComponent: false, createdAt: 1, updatedAt: 1,
  }))
  expect(await t.query(api.stacks.listPublic)).toMatchObject([{ _id: stackId }])
  await owner.mutation(api.stacks.create, input)
  await owner.mutation(api.stacks.update, { stackId, toolSubscriptions: [] })
  expect(await t.query(api.stacks.listSitemapEntries)).toEqual({ stackSlugs: ['old-abc123'], creatorHandles: ['writer'] })
  expect(await t.query(api.stacks.getBySlug, { slug: 'old-abc123' })).toMatchObject({ _id: stackId })
})

test.each(['anonymous', 'other user'])('a hidden stack is absent to %s', async viewer => {
  const { t, owner, other, admin, creatorId } = await setup()
  const { _id: stackId, slug } = await owner.mutation(api.stacks.create, input)
  const read = viewer === 'anonymous' ? t : other
  const now = Date.now()
  const endDate = new Date(now).toISOString().slice(0, 10)
  await t.run(async ctx => {
    await ctx.db.insert('stackUpvotes', { stackId, userId: 'other', createdAt: now })
    await ctx.db.insert('stackFlags', { stackId, userId: 'other', createdAt: now })
    await ctx.db.insert('leaderboardRollups', {
      stackId, windowFrom: endDate, windowTo: endDate, computedAt: now, lastSyncMs: now,
      tokens: 100, sessions: 1, points: [], activeHarnesses: [], modelTokens: [{ id: 'secret', tokens: 100 }],
      spend: null, pricingTables: [],
    })
  })
  for (const privileged of [owner, admin]) {
    expect(await privileged.query(api.stacks.getBySlug, { slug })).toMatchObject({ previewAs: privileged === owner ? 'owner' : 'admin', name: input.name })
    expect(await privileged.query(api.projects.listByStack, { stackId })).toHaveLength(1)
    expect(await privileged.query(api.creators.getByHandle, { handle: 'writer' })).toMatchObject({
      hasIndexableStack: false, previewAs: privileged === owner ? 'owner' : 'admin',
    })
  }
  expect(await read.query(api.admin.getHiddenStacks)).toBeNull()
  expect(await read.query(api.stacks.getBySlug, { slug })).toBeNull()
  expect(await read.query(api.stacks.getPublicSummary, { slug })).toBeNull()
  expect(await read.query(api.stacks.getForEdit, { slug })).toBeNull()
  expect(await read.query(api.stacks.listPublic)).toEqual([])
  expect(await read.query(api.stacks.listMine)).toEqual([])
  expect(await read.query(api.stacks.getLandingStats)).toEqual({ stackCount: 0, avgCost: 0, toolCount: 0 })
  expect(await read.query(api.creators.getByHandle, { handle: 'writer' })).toBeNull()
  expect(await read.query(api.stacks.listSitemapEntries)).toEqual({ stackSlugs: [], creatorHandles: [] })
  expect(await read.query(api.projects.listByStack, { stackId })).toEqual([])
  expect(await read.query(api.resources.getResourceBrowserContext, { target: { kind: 'stack', id: stackId } }))
    .toMatchObject({ stackResources: [], stackName: '', isOwner: false, isEditable: false })
  expect(await read.query(api.activityFeed.stream, {})).toMatchObject({ rows: [], hasMore: false })
  expect(await read.query(api.activityFeed.band, {})).toMatchObject({ rows: [], totals: { stacksSeen: 0, updates: 0 } })
  expect(await read.query(api.leaderboard.get, {})).toMatchObject({ stackCount: 0, totalTokens: 0 })
  expect(await read.query(api.leaderboard.model, { name: 'secret' })).toBeNull()
  expect(await read.query(api.measured.getUsageByStackSlug, { slug })).toBeNull()
  expect(await read.query(api.workflow.getStatsByStackSlug, { slug })).toBeNull()
  expect(await read.query(api.workflow.getWorkflowByStackSlug, { slug })).toBeNull()
  expect(await read.query(api.workflow.getEfficiencyByStackSlug, { slug })).toBeNull()
  const discordUserId = '123'
  expect(await read.query(internal.discordStack.resolveStack, { discordUserId, slug })).toEqual({ kind: 'unknown', slug })
  expect(await read.query(internal.discordStack.resolveStack, { discordUserId })).toEqual({ kind: 'unlinked' })
  expect(await read.query(internal.discordStats.resolveCreator, { discordUserId })).toMatchObject({ kind: 'no-stack' })
  expect(await read.query(internal.discordStats.searchCreators, { text: 'writer' })).toEqual([])
  expect(await read.query(internal.discordStats.readAnswer, { stackId, creatorId, endDate, days: 7 })).toBeNull()
  expect(await read.query(api.stacks.getUpvoters, { stackId })).toEqual({ totalCount: 0, upvoters: [] })
  expect(await read.query(api.stacks.getUpvoteStatus, { stackId })).toMatchObject({ count: 0, upvoted: false, isOwner: false })
  expect(await read.query(api.stacks.getReportStatus, { stackId })).toEqual({ reported: false, flagCount: 0 })
  await expect(read.mutation(api.stacks.toggleUpvote, { stackId })).rejects.toThrow(/Not authenticated|Stack not found/)
  await expect(read.mutation(api.stacks.reportStack, { stackId })).rejects.toThrow(/Not authenticated|Stack not found/)
  for (const targetKind of ['stack', 'creator'] as const) {
    expect(await read.mutation(api.views.record, {
      targetKind, targetId: targetKind === 'stack' ? stackId : creatorId,
      visitorHash: 'test', rateKey: 'test', referrerBucket: 'direct',
    })).toEqual({ counted: false })
  }
})

test.each(['approve', 'reject'] as const)('a first stack stays hidden until its actual draft tool is approved (%s)', async decision => {
  const { t, owner, admin, toolId } = await setup()
  await admin.mutation(api.admin.approveTool, { toolId })
  // The client supplied the approved Writer slug, but the only saved tool is new.
  const draftTool = { name: 'New editor', categories: [], tiers: [] }
  const { _id, slug } = await owner.mutation(api.stacks.create, {
    ...input, toolSubscriptions: [{ ...subscription, draftTool }],
  })
  const saved = await t.run(ctx => ctx.db.get(_id))
  expect(saved?.toolSubscriptions).toEqual([{ ...subscription, toolSlug: 'new-editor' }])
  const tool = await t.run(ctx => ctx.db.query('tools')
    .withIndex('by_slug', q => q.eq('slug', 'new-editor')).unique())
  if (!tool) throw new Error('Missing submitted tool')
  expect(tool.reviewStatus).toBe('pending')
  expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
  expect(await t.query(api.stacks.listPublic)).toEqual([])
  if (decision === 'approve') {
    await admin.mutation(api.admin.approveTool, { toolId: tool._id })
    expect(await t.query(api.stacks.getBySlug, { slug })).toMatchObject({ _id })
    expect(await t.query(api.stacks.listPublic)).toMatchObject([{ slug }])
  } else {
    await admin.mutation(api.admin.rejectTool, { toolId: tool._id })
    expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
    expect(await t.query(api.stacks.listPublic)).toEqual([])
  }
})
