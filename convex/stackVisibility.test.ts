/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { TransactionMetricsTracker } from 'convex-test/dist/transactionMetrics.js'
import { expect, test, vi } from 'vitest'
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
  const t = convexTest({ schema, modules, transactionLimits: true })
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

const pick = { ...subscription, price: { pricingType: 'fixed' as const } }

test('concurrent first saves converge, while an explicit additional stack is allowed', async () => {
  const { owner } = await setup()
  const create = () => owner.mutation(api.stacks.create, { ...input, expectedStackCount: 0 })
  const [a, b] = await Promise.all([create(), create()])
  expect(b).toEqual(a)
  const next = await owner.mutation(api.stacks.create, { ...input, expectedStackCount: 1 })
  expect(next._id).not.toEqual(a._id)
  expect(await owner.query(api.stacks.listMine)).toHaveLength(2)
})

test('no plan withholds the total on every stack read, even with paid tools', async () => {
  const { t, owner, admin, toolId } = await setup()
  await admin.mutation(api.admin.approveTool, { toolId })
  const { slug, _id } = await owner.mutation(api.stacks.create, {
    ...input, toolSubscriptions: [pick, { ...pick, toolSlug: 'other', price: {
      pricingType: 'fixed', fixed: { amount: 25, currency: 'USD', period: 'month' },
    } }],
  })
  expect((await t.query(api.stacks.getPublicSummary, { slug }))?.monthlyCost).toBeUndefined()
  expect((await t.query(api.stacks.getBySlug, { slug }))?.fixedTotal).toBeUndefined()
  expect((await t.query(api.stacks.listPublic))[0].fixedTotal).toBeUndefined()
  const { subscriptionRows } = await import('./discordStats')
  const result = await t.run(async ctx => subscriptionRows(ctx, (await ctx.db.get(_id))!))
  // The shared pricing helper and Discord renderer ship together. Check both
  // ends of the wire even when Convex ships before the website.
  const { renderAnswerSchema } = await import('../src/features/discord/server/renderContract')
  const subscriptions = renderAnswerSchema.shape.subscriptions
  expect(subscriptions.parse(result).rows).toEqual([])
  expect(result.monthlyUSD === null).toBe(subscriptions.shape.monthlyUSD.isNullable())
  await owner.mutation(api.stacks.update, { stackId: _id, toolSubscriptions: [
    { ...pick, price: { pricingType: 'fixed', fixed: { amount: 0, currency: 'USD', period: 'month' } } },
  ] })
  expect((await t.query(api.stacks.getPublicSummary, { slug }))?.monthlyCost?.amount).toBe(0)
})

test('a guest retry reuses the pending submission and cannot release the hold', async () => {
  const { t, owner, admin, toolId } = await setup()
  const pending = { ...pick, draftTool: { name: 'Paperloom', categories: [], tiers: [] } }
  const save = () => owner.mutation(api.stacks.create, {
    ...input, expectedStackCount: 0, toolSubscriptions: [pending],
  })
  const stack = await save()
  expect(await save()).toEqual(stack)
  expect(await t.query(api.stacks.getPublicSummary, { slug: stack.slug })).toBeNull()
  const add = (tools: typeof pending[]) => owner.mutation(api.stacks.create, {
    ...input, expectedStackCount: 1, toolSubscriptions: tools,
  })
  await expect(add([pending])).rejects.toThrow('already exists')
  await expect(add(Array(6).fill(pending))).rejects.toThrow('up to 5')
  await admin.mutation(api.admin.approveTool, { toolId })
  expect(await t.query(api.stacks.listPublic)).toEqual([])
  await admin.mutation(api.admin.markStackLowQuality, { stackId: stack._id })
  await expect(add([pending])).rejects.toThrow('low quality')
})

test('guests can check a name without learning pending or rejected status', async () => {
  const { t, owner, toolId } = await setup()
  const draft = { name: ' Writer ', tiers: [], categories: [] }
  expect(await t.query(api.tools.checkDraft, { ...draft, name: 'Sketchpad' })).toBeNull()
  for (const reviewStatus of ['pending', 'rejected'] as const) {
    await t.run(ctx => ctx.db.patch(toolId, { reviewStatus }))
    expect(await t.query(api.tools.checkDraft, draft)).toBe('Name unavailable')
    expect(await owner.query(api.tools.checkDraft, draft)).not.toContain('catalog')
  }
})

test('hidden cards match the stack page price and only expose moderation details to admins', async () => {
  const { t, owner, admin, creatorId, toolId } = await setup()
  const avatarUrl = 'https://example.org/avatar.png'
  const iconUrl = 'https://example.org/tool.png'
  await t.run(async ctx => {
    await ctx.db.patch(creatorId, { avatarUrl })
    await ctx.db.patch(toolId, { iconUrl, websiteUrl: 'https://example.org/spam' })
  })
  const stack = await owner.mutation(api.stacks.create, {
    ...input, description: '<p>More about <a href="https://example.org">this workflow</a></p>',
    toolSubscriptions: [{
      ...subscription,
      price: { pricingType: 'mixed', fixed: { currency: 'USD', amount: 240, period: 'year' } },
    }],
  })
  expect(await t.query(api.admin.getHiddenStacks)).toBeNull()
  expect(await owner.query(api.admin.getHiddenStacks)).toBeNull()
  const page = await admin.query(api.stacks.getBySlug, { slug: stack.slug })
  expect(page?.fixedTotal?.amount).toBe(20)
  const card = await admin.query(api.admin.getQualityDetails, { stackId: stack._id })
  expect(card).toMatchObject({
    creatorName: 'Sam Rivera', avatarUrl, projectCount: 1,
    description: 'More about this workflow', fixedTotal: page?.fixedTotal,
    hasUsageComponent: page?.hasUsageComponent,
  })
  expect(card?.tools).toEqual([{ name: 'Writer', slug: 'writer', iconUrl, reviewStatus: 'pending' }])
  await admin.mutation(api.admin.rejectTool, { toolId })
  expect((await admin.query(api.admin.getQualityDetails, { stackId: stack._id }))?.tools[0].reviewStatus).toBe('rejected')
})

test('hidden cards handle missing catalog rows, plans, pictures and projects', async () => {
  const { owner, admin } = await setup()
  const stack = await owner.mutation(api.stacks.create, {
    ...input, projects: [],
    toolSubscriptions: [{ ...subscription, toolSlug: 'gone', price: { pricingType: 'fixed' } }],
  })
  const card = await admin.query(api.admin.getQualityDetails, { stackId: stack._id })
  expect(card?.tools).toEqual([{ name: 'gone', slug: 'gone' }])
  expect(card?.projectCount).toBe(0)
  expect(card?.fixedTotal).toBeUndefined()
  expect(card?.avatarUrl).toBeUndefined()
})

test('card details require admin access and strip markup even with invalid entities', async () => {
  const { t, owner, admin } = await setup()
  const { _id: stackId } = await owner.mutation(api.stacks.create, {
    ...input, description: '<p><a href="https://example.org">Text</a> &#1114112; &#xD800;</p>',
  })
  expect(await t.query(api.admin.getQualityDetails, { stackId })).toBeNull()
  expect(await owner.query(api.admin.getQualityDetails, { stackId })).toBeNull()
  expect((await admin.query(api.admin.getQualityDetails, { stackId }))?.description).toBe('Text � �')
})

async function measure<T>(read: () => Promise<T>) {
  const tracker = TransactionMetricsTracker.prototype
  const ranges = vi.spyOn(tracker, 'trackIndexRange')
  const docs = vi.spyOn(tracker, 'trackRead')
  try {
    const result = await read()
    const bytes = docs.mock.calls.reduce((sum, [size]) => sum + size, 0)
    return { result, bytes, reads: docs.mock.calls.length, ranges: ranges.mock.calls.length }
  } finally {
    docs.mockRestore()
    ranges.mockRestore()
  }
}

test('332 low quality stacks keep the list light and details isolated per card', async () => {
  const { t, admin, creatorId } = await setup()
  const toolSubscriptions = [{ ...subscription, toolSlug: String(subscription.toolSlug) }]
  await t.run(async ctx => {
    for (let i = 1; i < 10; i++) {
      const slug = 'writer' + i
      await ctx.db.insert('tools', {
        name: slug, slug, shortId: slug, categories: [], tiers: [], reviewStatus: 'pending', createdAt: 1, updatedAt: 1,
      })
      toolSubscriptions.push({ ...subscription, toolSlug: slug })
    }
    await ctx.db.insert('bundles', {
      name: 'Pack', slug: 'pack', shortId: 'pack', toolSlugs: [], reviewStatus: 'approved', createdAt: 1, updatedAt: 1,
      tiers: [{ tierId: 'pro', name: 'Pro', pricing: {
        pricingType: 'fixed', fixed: { currency: 'USD', period: 'year', amount: 240 },
      } }],
    })
  })
  const bundle = { bundleSlug: 'pack', tierId: 'pro' }
  // Split the 50 KiB project writes across two transactions.
  for (const start of [0, 166]) {
    await t.run(async ctx => {
      for (let i = start; i < start + 166; i++) {
        const author = i >= 312 ? creatorId : await ctx.db.insert('creators', {
          name: 'Owner', slug: String(i), verified: false, personalPages: [], projectPages: [], createdAt: 1,
        })
        const stackId = await ctx.db.insert('stacks', {
          creatorId: author, name: 'Desk', slug: 'desk', shortId: String(i), oneLiner: 'Notes',
          toolSubscriptions, bundleSubscriptions: [bundle, bundle], isLowQuality: true,
          hasUsageComponent: true, createdAt: i, updatedAt: i,
        })
        await ctx.db.insert('projects', {
          stackId, creatorId: author, name: 'Big', slug: 'big', shortId: String(i), description: 'x'.repeat(50 * 1024),
          createdAt: 1, updatedAt: 1,
        })
      }
    })
  }
  const list = await measure(() => admin.query(api.admin.getLowQualityStacks))
  expect(list.result).toHaveLength(332)
  expect(list.bytes).toBeLessThan(2 * 1024 * 1024)
  const stackId = list.result![0]._id
  const { result, ...metrics } = await measure(() => admin.query(api.admin.getQualityDetails, { stackId }))
  console.log('332 low quality stacks, one card', metrics)
  expect(metrics.ranges).toBe(14)
  expect(metrics.reads).toBe(14)
  expect(metrics.bytes).toBeLessThan(64 * 1024)
  expect(result).toMatchObject({ fixedTotal: { amount: 40 }, costPartial: false, projectCount: 1, projectCountLimited: false })
  expect(result?.tools).toHaveLength(10)
}, 15000)

test('oversized project history gives a lower bound and leaves other cards intact', async () => {
  const { t, owner, admin, creatorId } = await setup()
  const other = await owner.mutation(api.stacks.create, input)
  const { _id: stackId } = await owner.mutation(api.stacks.create, { ...input, projects: [] })
  for (let batch = 0; batch < 3; batch++) {
    await t.run(async ctx => {
      for (let i = 0; i < 11; i++) {
        await ctx.db.insert('projects', {
          stackId, creatorId, name: 'Big', slug: 'big', shortId: String(i), description: 'x'.repeat(500 * 1024),
          createdAt: 1, updatedAt: 1,
        })
      }
    })
  }
  const { result, ...metrics } = await measure(() => admin.query(api.admin.getQualityDetails, { stackId }))
  console.log('33 huge projects', metrics)
  expect(metrics.bytes).toBeLessThan(2 * 1024 * 1024)
  expect(result).toMatchObject({ projectCount: 2, projectCountLimited: true })
  expect(await admin.query(api.admin.getQualityDetails, { stackId: other._id }))
    .toMatchObject({ projectCount: 1, projectCountLimited: false })
})

test('205 distinct tool slugs and excess bundles are bounded, including misses', async () => {
  const { admin, owner } = await setup()
  const { _id: stackId } = await owner.mutation(api.stacks.create, {
    ...input, projects: [],
    toolSubscriptions: Array.from({ length: 205 }, (_, i) => ({ ...subscription, toolSlug: 'tool' + i })),
    bundleSubscriptions: Array.from({ length: 30 }, (_, i) => ({ bundleSlug: 'pack' + i, tierId: 'pro' })),
  })
  const { result, ...metrics } = await measure(() => admin.query(api.admin.getQualityDetails, { stackId }))
  console.log('205 distinct tools, 30 bundles', metrics)
  expect(metrics.ranges).toBe(51)
  expect(result?.tools).toHaveLength(32)
  expect(result).toMatchObject({ toolsLimited: true, costPartial: true })
})
