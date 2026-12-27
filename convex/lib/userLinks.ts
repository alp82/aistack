import { isDiscoverable } from './stackVisibility'
import type { Doc } from '../_generated/dataModel'
import type { QueryCtx } from '../_generated/server'

// Stack pages pass one stack. A profile qualifies as soon as any owned stack does.
// Workflow-only days do not establish published usage.
export async function followUserLinks(ctx: QueryCtx, stacks: Doc<'stacks'>[]): Promise<boolean> {
  return hasMeasuredUsage(ctx, stacks.filter(isDiscoverable))
}

export async function hasMeasuredUsage(ctx: QueryCtx, stacks: Doc<'stacks'>[]): Promise<boolean> {
  for (const stack of stacks) {
    const day = await ctx.db
      .query('measuredDays')
      .withIndex('by_stack', (q) => q.eq('stackId', stack._id))
      .filter((q) => q.neq(q.field('usage'), undefined))
      .first()
    if (day) return true
  }
  return false
}
