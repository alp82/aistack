/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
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

test('only the owner can delete, and retries preserve a replacement and shared files', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner, other, admin, toolId, creatorId } = await setup()
    await admin.mutation(api.admin.approveTool, { toolId })
    const resource = (name: string) => ({
      type: 'rule', group: 'manual', name, stableKey: name, files: [{ name: 'rule.md', content: name }],
    })
    const { _id: stackId, slug } = await owner.mutation(api.stacks.create, {
      ...input, resources: [resource('shared'), resource('private')],
    })
    const remove = api.stackDeletion.remove
    await expect(t.mutation(remove, { stackId })).rejects.toThrow('Not authenticated')
    await expect(other.mutation(remove, { stackId })).rejects.toThrow('Not authorized')
    expect(await t.query(api.stacks.getBySlug, { slug })).not.toBeNull()
    const sessionId = await t.run(async ctx => {
      const sessionId = await ctx.db.insert('cliSessions', {
        userCode: 'test', secretId: 'test', status: 'approved', userId: 'owner', stackId, createdAt: 1, expiresAt: Date.now() + 60_000,
      })
      await ctx.db.insert('stackFlags', { stackId, userId: 'other', createdAt: 1 })
      await ctx.db.insert('stackUpvotes', { stackId, userId: 'other', createdAt: 1 })
      await ctx.db.insert('reconcileDismissals', { stackId, atomKind: 'model', atomKey: 'key', dismissedAt: 1 })
      const name = { stackId, category: 'skills', name: 'example' } as const
      await ctx.db.insert('publishedNameOptIns', { ...name, optedInAt: 1 })
      await ctx.db.insert('keptPrivateNames', { ...name, group: null, count: 1, stagedAt: 1 })
      const view = { targetKind: 'stack', targetId: stackId, dayStartMs: 1 } as const
      await ctx.db.insert('viewCounters', { ...view, referrerBucket: 'direct', count: 1 })
      await ctx.db.insert('viewDedupe', { ...view, visitorHash: 'visitor' })
      return sessionId
    })
    await owner.mutation(remove, { stackId })
    expect(await owner.query(api.stacks.listMeasuredModels, { stackId })).toEqual([])
    expect(await t.mutation(internal.cliSessions.issueTokenAndDeleteSession, {
      sessionId, tokenHash: 'digest', userId: 'owner', createdAt: 1, expiresAt: 2, lastUsedAt: 1,
    })).toBeNull()
    expect(await t.query(internal.discordStats.readAnswer, {
      stackId, creatorId, endDate: '2026-08-28', days: 7,
    })).toBeNull()
    expect(await t.query(api.stacks.getBySlug, { slug })).toBeNull()
    expect(await t.query(api.stacks.getPublicSummary, { slug })).toBeNull()
    expect(await t.query(api.stacks.listSitemapEntries)).toEqual({ stackSlugs: [], creatorHandles: [] })
    expect(await t.query(api.activityFeed.stream, {})).toMatchObject({ rows: [] })
    expect(await t.query(api.stacks.getLandingStats)).toMatchObject({ stackCount: 0 })
    const next = await owner.mutation(api.stacks.create, {
      ...input, projects: [], resources: [resource('shared')], expectedStackCount: 0,
    })
    await owner.mutation(remove, { stackId })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    expect(await t.query(api.stacks.getBySlug, { slug: next.slug })).not.toBeNull()
    await t.run(async ctx => {
      expect(await ctx.db.get(creatorId)).not.toBeNull()
      for (const table of ['projects', 'stackFlags', 'stackUpvotes', 'viewCounters', 'viewDedupe',
        'publishedNameOptIns', 'keptPrivateNames', 'reconcileDismissals', 'cliSessions'] as const) {
        expect(await ctx.db.query(table).first(), table).toBeNull()
      }
      expect(await ctx.db.query('activityEvents').collect()).toMatchObject([{ stackId: next._id }])
      expect(await ctx.db.query('resourceLinks').collect()).toMatchObject([{ ownerId: next._id }])
      expect(await ctx.db.query('resources').collect()).toMatchObject([{ name: 'shared' }])
    })
  } finally {
    vi.useRealTimers()
  }
})

test('deleting a marked stack keeps the profile hidden and blocks both tool submission paths', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner, admin, toolId } = await setup()
    const { _id: stackId } = await owner.mutation(api.stacks.create, input)
    await admin.mutation(api.admin.markStackLowQuality, { stackId })
    await owner.mutation(api.stackDeletion.remove, { stackId })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    expect(await t.query(api.creators.getByHandle, { handle: 'writer' })).toBeNull()
    const draftTool = { name: 'New tool', categories: [], tiers: [] }
    await expect(owner.mutation(api.stacks.create, {
      ...input, toolSubscriptions: [{ ...subscription, draftTool }],
    })).rejects.toThrow('low quality')
    await admin.mutation(api.admin.approveTool, { toolId })
    const next = await owner.mutation(api.stacks.create, input)
    await owner.mutation(api.stacks.update, { stackId: next._id, toolSubscriptions: [subscription] })
    expect(await t.query(api.stacks.getBySlug, { slug: next.slug })).toBeNull()
    await expect(owner.mutation(api.tools.create, draftTool)).rejects.toThrow('low quality')
  } finally {
    vi.useRealTimers()
  }
})

test('deleting the only held stack keeps the profile and creator views private until publication', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner, creatorId, admin, toolId } = await setup()
    const { _id: stackId } = await owner.mutation(api.stacks.create, input)
    const profile = () => t.query(api.creators.getByHandle, { handle: 'writer' })
    const view = () => t.mutation(api.views.record, {
      targetKind: 'creator', targetId: creatorId, visitorHash: 'guest', rateKey: 'test', referrerBucket: 'direct',
    })
    expect(await profile()).toBeNull()
    await owner.mutation(api.stackDeletion.remove, { stackId })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    expect(await profile()).toBeNull()
    expect(await view()).toEqual({ counted: false })
    expect(await owner.query(api.creators.getByHandle, { handle: 'writer' })).not.toBeNull()
    await owner.mutation(api.stacks.create, input)
    expect(await profile()).toBeNull()
    await admin.mutation(api.admin.approveTool, { toolId })
    expect(await profile()).not.toBeNull()
    expect(await view()).toEqual({ counted: true })
  } finally {
    vi.useRealTimers()
  }
})

test('a late callback cannot recreate a deleted stack, but a fresh attempt with the same picks can', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner, admin, toolId } = await setup()
    await admin.mutation(api.admin.approveTool, { toolId })
    const save = (attemptId: string) => owner.mutation(api.stacks.create, {
      ...input, expectedStackCount: 0, attemptId,
    })
    const [first, retry] = await Promise.all([save('same'), save('same')])
    expect(retry).toEqual(first)
    await owner.mutation(api.stackDeletion.remove, { stackId: first._id })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    await expect(save('same')).rejects.toThrow('deleted')
    expect(await t.query(api.stacks.listPublic)).toEqual([])
    expect(await t.run(ctx => ctx.db.query('activityEvents').first())).toBeNull()
    const next = await save('new')
    expect(next._id).not.toEqual(first._id)
    await expect(save('same')).rejects.toThrow('deleted')
    expect(await owner.query(api.stacks.listMine)).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

test('retained marks honor measured usage and only an explicit replacement unmark clears the restriction', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner, creatorId, admin, toolId } = await setup()
    await admin.mutation(api.admin.approveTool, { toolId })
    const marked = await owner.mutation(api.stacks.create, input)
    const good = await owner.mutation(api.stacks.create, input)
    await t.run(ctx => ctx.db.insert('measuredDays', {
      stackId: good._id, date: '2026-08-28', capturedAt: 1, receivedAt: 1,
      aggregateVersion: 'measured-days/v1', fingerprint: 'one', usage: { harnesses: [] },
    }))
    await admin.mutation(api.admin.markStackLowQuality, { stackId: marked._id })
    expect(await owner.query(api.tools.canSubmit)).toBe(true)
    await owner.mutation(api.stackDeletion.remove, { stackId: marked._id })
    expect(await owner.query(api.tools.canSubmit)).toBe(true)
    expect(await owner.query(api.tools.checkDraft, { name: 'New', categories: [], tiers: [] })).toBeNull()
    await owner.mutation(api.stackDeletion.remove, { stackId: good._id })
    expect(await owner.query(api.tools.canSubmit)).toBe(false)
    const replacement = await owner.mutation(api.stacks.create, input)
    expect(await t.query(api.stacks.getBySlug, { slug: replacement.slug })).toBeNull()
    await admin.mutation(api.admin.unmarkStackLowQuality, { stackId: replacement._id })
    expect((await t.run(ctx => ctx.db.get(creatorId)))?.deletedMarkedStack).toBeUndefined()
    expect(await owner.query(api.tools.canSubmit)).toBe(true)
    await admin.mutation(api.admin.approveStack, { stackId: replacement._id })
    const next = await owner.mutation(api.stacks.create, input)
    expect(await t.query(api.stacks.getBySlug, { slug: next.slug })).not.toBeNull()
    await t.finishAllScheduledFunctions(vi.runAllTimers)
  } finally {
    vi.useRealTimers()
  }
})

test('the recovery scan reserves at most 20 stalled deletions per run', async () => {
  vi.useFakeTimers()
  try {
    const { t, owner } = await setup()
    for (let i = 0; i < 21; i++) {
      const { _id: stackId } = await owner.mutation(api.stacks.create, input)
      await owner.mutation(api.stackDeletion.remove, { stackId })
    }
    vi.clearAllTimers()
    vi.setSystemTime(Date.now() + 10 * 60_000)
    const resume = () => t.mutation(internal.stackDeletion.resumeStalled, {})
    expect(await resume()).toBe(20)
    expect(await resume()).toBe(1)
    expect(await resume()).toBe(0)
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    expect(await t.run(ctx => ctx.db.query('pendingStackDeletions').first())).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})
