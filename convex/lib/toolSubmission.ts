import { toolTiers } from '../../src/lib/toolTiers'
import { ConvexError, type Infer, v } from 'convex/values'
import type { MutationCtx, QueryCtx } from '../_generated/server'
import { slugifyAscii } from '../../src/lib/slug'
import { generateUniqueShortId } from './ids'

export const ToolSubmission = v.object({
  name: v.string(),
  aliases: v.optional(v.array(v.string())),
  categories: v.array(v.string()),
  websiteUrl: v.optional(v.string()),
  tiers: v.array(
    v.object({
      name: v.string(),
      pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
      fixedAmount: v.optional(v.number()),
      fixedPeriod: v.optional(v.union(v.literal('month'), v.literal('year'), v.literal('one_time'))),
    })
  ),
})

// Public visibility is independent of permission to submit a tool.
export async function hasEligibleStack(ctx: QueryCtx, userId: string) {
  if (!userId) return false
  const creator = await ctx.db.query('creators')
    .withIndex('by_userId', (q) => q.eq('userId', userId)).first()
  if (!creator) return false
  const stack = await ctx.db.query('stacks')
    .withIndex('by_creatorId', (q) => q.eq('creatorId', creator._id))
    .filter((q) => q.neq(q.field('isLowQuality'), true)).first()
  return stack !== null
}

// Call only after checking ownership or inside the stack creation transaction.
export async function insertPendingTool(ctx: MutationCtx, createdBy: string, args: Infer<typeof ToolSubmission>) {
  // Check for existing tool with same name (case-insensitive)
  const allTools = await ctx.db.query('tools').collect()
  const normalizedName = args.name.trim().toLowerCase()
  const existingByName = allTools.find(
    (t) => t.name.trim().toLowerCase() === normalizedName
  )
  if (existingByName) {
    throw new ConvexError(`A tool named "${args.name}" already exists. Select it from the catalog.`)
  }

  // Check for existing tool with same website URL
  if (args.websiteUrl) {
    const normalizedUrl = args.websiteUrl.trim().toLowerCase().replace(/\/$/, '')
    const existingByUrl = allTools.find(
      (t) => t.websiteUrl?.trim().toLowerCase().replace(/\/$/, '') === normalizedUrl
    )
    if (existingByUrl) {
      throw new ConvexError(`A tool with the URL "${args.websiteUrl}" already exists. Check the catalog before submitting "${args.name}".`)
    }
  }

  const baseSlug = slugifyAscii(args.name, 'tool')
  let slug = baseSlug
  let suffix = 2
  while (
    await ctx.db
      .query('tools')
      .withIndex('by_slug', (q) => q.eq('slug', slug))
      .first()
  ) {
    slug = `${baseSlug}-${suffix}`
    suffix++
  }

  const now = Date.now()
  const tiers = toolTiers(args.tiers, now)

  const shortId = await generateUniqueShortId(ctx, 'tools')

  const id = await ctx.db.insert('tools', {
    name: args.name,
    slug,
    shortId,
    categories: args.categories,
    websiteUrl: args.websiteUrl,
    tiers,
    reviewStatus: 'pending',
    createdBy,
    createdAt: now,
    updatedAt: now,
  })
  return { id, slug }
}
