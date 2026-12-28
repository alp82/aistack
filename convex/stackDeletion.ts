import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { internalMutation, mutation, type MutationCtx } from './_generated/server'
import { applyModelCountChanges, countDayChange } from './lib/measuredModelCounts'

const args = { stackId: v.id('stacks') }
const stallMs = 5 * 60_000

export const remove = mutation({
  args,
  returns: v.null(),
  handler: async (ctx, { stackId }) => {
    const identity = await ctx.auth.getUserIdentity()
    const userId = identity?.tokenIdentifier.split('|')[1]
    if (!userId) throw new Error('Not authenticated')
    const stack = await ctx.db.get(stackId)
    if (!stack) return null // A retry must never target a replacement stack.
    const creator = await ctx.db.get(stack.creatorId)
    if (creator?.userId !== userId) throw new Error('Not authorized')

    if (stack.publicationHold) await ctx.db.patch(creator._id, { profileHold: true })
    if (stack.isLowQuality) await ctx.db.patch(creator._id, { deletedMarkedStack: true })
    await ctx.db.insert('pendingStackDeletions', { stackId, retryAt: Date.now() + stallMs, retries: 0 })
    // Public reads and writes resolve the parent. Remove it atomically with
    // scheduling cleanup, so even an in-flight publish must retry without it.
    await ctx.db.delete(stackId)
    await ctx.scheduler.runAfter(0, internal.stackDeletion.cleanup, { stackId })
    return null
  },
})

// Each transaction drains one indexed prefix. The remaining rows are the cursor,
// so replaying a job cannot decrement the same model count twice. Limit reads
// even for tables whose individual documents can approach a megabyte.
// A day can read its own body twice (query and delete) plus its workspace evidence.
const batch = 4

async function drain(ctx: MutationCtx, stackId: Id<'stacks'>) {
  const ranges = [
    ...(['cliTokens', 'cliSessions', 'activityEvents', 'leaderboardRollups',
      'measuredInventory', 'measuredMachineOrdinals', 'publishedNameOptIns',
      'keptPrivateNames', 'reconcileDismissals'] as const).map(table =>
      ctx.db.query(table).withIndex('by_stack', q => q.eq('stackId', stackId))),
    ...(['projects', 'stackFlags', 'stackUpvotes'] as const).map(table =>
      ctx.db.query(table).withIndex('by_stackId', q => q.eq('stackId', stackId))),
    ctx.db.query('viewCounters').withIndex('by_target_day',
      q => q.eq('targetKind', 'stack').eq('targetId', stackId)),
    ctx.db.query('viewDedupe').withIndex('by_target_day_hash',
      q => q.eq('targetKind', 'stack').eq('targetId', stackId)),
    ctx.db.query('measuredSyncState').withIndex('by_stack_machine', q => q.eq('stackId', stackId)),
    ctx.db.query('measuredAccountEvidence').withIndex('by_stack_date', q => q.eq('stackId', stackId)),
  ]
  for (const range of ranges) {
    const rows = await range.take(batch)
    if (!rows.length) continue
    for (const row of rows) await ctx.db.delete(row._id)
    return true
  }

  const links = await ctx.db.query('resourceLinks').withIndex('by_owner',
    q => q.eq('ownerKind', 'stack').eq('ownerId', stackId)).take(batch)
  if (links.length) {
    for (const link of links) {
      await ctx.db.delete(link._id)
      const shared = await ctx.db.query('resourceLinks').withIndex('by_resourceId',
        q => q.eq('resourceId', link.resourceId)).first()
      if (!shared && await ctx.db.get(link.resourceId)) await ctx.db.delete(link.resourceId)
    }
    return true
  }

  const days = await ctx.db.query('measuredDays').withIndex('by_stack', q => q.eq('stackId', stackId)).take(batch)
  const changes = new Map<string, number>()
  for (const day of days) {
    countDayChange(changes, day, {})
    if (day.workspaceEvidence) await ctx.db.delete(day.workspaceEvidence)
    await ctx.db.delete(day._id)
    // Each additional day can contribute up to 16 harnesses x 64 model ids.
    if (changes.size >= 512) break
  }
  await applyModelCountChanges(ctx, changes)
  return days.length > 0
}

export const cleanup = internalMutation({
  args,
  returns: v.null(),
  handler: async (ctx, { stackId }) => {
    if (await ctx.db.get(stackId)) throw new Error('Cannot clean up a live stack')
    const pending = await ctx.db.query('pendingStackDeletions')
      .withIndex('by_stack', q => q.eq('stackId', stackId)).unique()
    if (!pending) return null
    if (await drain(ctx, stackId)) {
      await ctx.db.patch(pending._id, { retryAt: Date.now() + stallMs, retries: 0 })
      await ctx.scheduler.runAfter(0, internal.stackDeletion.cleanup, { stackId })
    } else {
      await ctx.db.delete(pending._id)
    }
    return null
  },
})

// A failed batch rolls back its successor and its progress timestamp together.
// Reserve the next retry here, outside the transaction that can fail.
export const resumeStalled = internalMutation({
  args: {},
  returns: v.number(),
  handler: async ctx => {
    const now = Date.now()
    const stalled = await ctx.db.query('pendingStackDeletions')
      .withIndex('by_retryAt', q => q.lte('retryAt', now)).take(20)
    for (const { _id, stackId, retries } of stalled) {
      if (retries > 0) console.error(`Stack cleanup stalled repeatedly for ${stackId}, retry ${retries + 1}`)
      const delay = Math.min(60 * 60_000, stallMs * 2 ** (retries + 1))
      await ctx.db.patch(_id, { retries: retries + 1, retryAt: now + delay })
      await ctx.scheduler.runAfter(0, internal.stackDeletion.cleanup, { stackId })
    }
    return stalled.length
  },
})
