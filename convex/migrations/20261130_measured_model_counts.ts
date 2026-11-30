import { internalMutation } from '../_generated/server'
import { internal } from '../_generated/api'
import { applyModelCountChanges, countDayChange } from '../lib/measuredModelCounts'

// After the backend deploy, start once with scripts/convex-prod.sh run
// migrations/20261130_measured_model_counts:run. The remaining batches schedule themselves.
// Each transaction marks the rows it counted. A concurrent sync either counts
// the old row here or takes responsibility for its replacement in the writer.
export const run = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const rows = await ctx.db.query('measuredDays')
      .withIndex('by_modelIdsCounted', (q) => q.eq('modelIdsCounted', undefined))
      .take(8)
    const changes = new Map<string, number>()
    for (const row of rows) {
      countDayChange(changes, null, row)
      await ctx.db.patch(row._id, { modelIdsCounted: true })
    }
    await applyModelCountChanges(ctx, changes)
    if (rows.length === 8) {
      await ctx.scheduler.runAfter(1000, internal.migrations['20261130_measured_model_counts'].run, {})
    }
    return rows.length
  },
})
