import { MARKED_STACK_MESSAGE, websiteKey } from '../../src/lib/toolSubmission'
import { isAdmin } from './admin'
import { hasMeasuredUsage } from './userLinks'
import { toolTiers } from '../../src/lib/toolTiers'
import { ConvexError, type Infer, v } from 'convex/values'
import type { MutationCtx, QueryCtx } from '../_generated/server'
import { slugifyAscii } from '../../src/lib/slug'
import { generateUniqueShortId } from './ids'

export const ToolSubmission = v.object({
  name: v.string(),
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

// Check only saved evidence. The stack being created cannot qualify itself.
export async function submissionBlock(ctx: QueryCtx, userId: string, path: 'standalone' | 'draft') {
  if (await isAdmin(ctx)) return null
  const creator = userId && await ctx.db.query('creators')
    .withIndex('by_userId', (q) => q.eq('userId', userId)).first()
  if (creator && creator.deletedMarkedStack) return MARKED_STACK_MESSAGE
  const stacks = creator ? await ctx.db.query('stacks')
    .withIndex('by_creatorId', (q) => q.eq('creatorId', creator._id)).collect() : []
  if (!stacks.length) return path === 'draft' ? null : 'Create a stack before submitting a new tool.'
  if (!stacks.some(stack => stack.isLowQuality)) return null
  return (await hasMeasuredUsage(ctx, stacks.filter(stack => !stack.isLowQuality))) ? null : MARKED_STACK_MESSAGE
}

function validWebsite(url: string) {
  if (!/^https?:\/\/[^/\s]/i.test(url) || /[\s\\]/.test(url)) return false
  try {
    return Boolean(new URL(url).hostname)
  } catch {
    return false
  }
}

export async function submissionProblem(ctx: QueryCtx, args: Infer<typeof ToolSubmission>) {
  const name = args.name.trim()
  if (!name || Array.from(name).length > 80) return 'Enter a tool name between 1 and 80 characters.'
  const url = args.websiteUrl?.trim()
  if (url !== undefined && !validWebsite(url)) {
    return 'Enter a valid website URL starting with http:// or https://.'
  }
  const key = url && websiteKey(url)
  const tools = await ctx.db.query('tools').collect()
  const matches = tools.filter(tool => tool.name.trim().toLowerCase() === name.toLowerCase() ||
    (key && tool.websiteUrl && websiteKey(tool.websiteUrl) === key))
  if (matches.some(tool => tool.reviewStatus === 'rejected')) return 'This tool is not accepted.'
  if (matches.some(tool => tool.reviewStatus === 'approved')) return 'This tool already exists. Select it from the catalog.'
  return matches.length ? 'This tool already exists.' : null
}

// Repeat the draft check at insertion because the catalog may have changed.
export async function insertPendingTool(ctx: MutationCtx, createdBy: string, args: Infer<typeof ToolSubmission>) {
  const problem = await submissionProblem(ctx, args)
  if (problem) throw new ConvexError(problem)

  const baseSlug = slugifyAscii(args.name.trim(), 'tool')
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
    name: args.name.trim(),
    slug,
    shortId,
    categories: args.categories,
    websiteUrl: args.websiteUrl?.trim(),
    tiers,
    reviewStatus: 'pending',
    createdBy,
    createdAt: now,
    updatedAt: now,
  })
  return { id, slug }
}
