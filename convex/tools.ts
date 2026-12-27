import { mutation, query } from './_generated/server'
import { ConvexError, v } from 'convex/values'
import { submissionBlock, submissionProblem, insertPendingTool, ToolSubmission } from './lib/toolSubmission'
import { assertValidIconUrl } from './lib/iconUrl'

export const listAll = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('tools'),
      name: v.string(),
      slug: v.string(),
      shortId: v.optional(v.string()),
      aliases: v.optional(v.array(v.string())),
      categories: v.array(v.string()),
      iconUrl: v.optional(v.string()),
      websiteUrl: v.optional(v.string()),
      tiers: v.array(
        v.object({
          tierId: v.string(),
          name: v.string(),
          pricing: v.object({
            pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
            fixed: v.optional(v.object({
              currency: v.string(),
              amount: v.number(),
              period: v.union(v.literal('month'), v.literal('year'), v.literal('one_time')),
            })),
            usage: v.optional(v.object({
              unit: v.string(),
              pricePerUnit: v.number(),
              currency: v.string(),
              notes: v.optional(v.string()),
            })),
          }),
          isDefault: v.optional(v.boolean()),
          updatedAt: v.optional(v.number()),
        })
      ),
      createdAt: v.number(),
    })
  ),
  handler: async (ctx) => {
    const tools = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'approved'))
      .collect()
    return await Promise.all(
      tools.map(async (t) => {
        const resolvedUrl = t.iconStorageId
          ? await ctx.storage.getUrl(t.iconStorageId)
          : null
        return {
          _id: t._id,
          name: t.name,
          slug: t.slug,
          shortId: t.shortId,
          aliases: t.aliases,
          categories: t.categories,
          iconUrl: resolvedUrl ?? t.iconUrl,
          websiteUrl: t.websiteUrl,
          tiers: t.tiers,
          createdAt: t.createdAt,
        }
      })
    )
  },
})

export const listForEditor = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('tools'),
      name: v.string(),
      slug: v.string(),
      shortId: v.optional(v.string()),
      aliases: v.optional(v.array(v.string())),
      categories: v.array(v.string()),
      iconUrl: v.optional(v.string()),
      websiteUrl: v.optional(v.string()),
      tiers: v.array(
        v.object({
          tierId: v.string(),
          name: v.string(),
          pricing: v.object({
            pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
            fixed: v.optional(v.object({
              currency: v.string(),
              amount: v.number(),
              period: v.union(v.literal('month'), v.literal('year'), v.literal('one_time')),
            })),
            usage: v.optional(v.object({
              unit: v.string(),
              pricePerUnit: v.number(),
              currency: v.string(),
              notes: v.optional(v.string()),
            })),
          }),
          isDefault: v.optional(v.boolean()),
          updatedAt: v.optional(v.number()),
        })
      ),
      createdAt: v.number(),
      reviewStatus: v.optional(v.string()),
    })
  ),
  handler: async (ctx) => {
    const approved = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'approved'))
      .collect()
    const pending = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    const all = [...approved, ...pending]
    return await Promise.all(
      all.map(async (t) => {
        const resolvedUrl = t.iconStorageId
          ? await ctx.storage.getUrl(t.iconStorageId)
          : null
        return {
          _id: t._id,
          name: t.name,
          slug: t.slug,
          shortId: t.shortId,
          aliases: t.aliases,
          categories: t.categories,
          iconUrl: resolvedUrl ?? t.iconUrl,
          websiteUrl: t.websiteUrl,
          tiers: t.tiers,
          createdAt: t.createdAt,
          reviewStatus: t.reviewStatus,
        }
      })
    )
  },
})

export const canSubmit = query({
  args: {},
  returns: v.union(v.boolean(), v.null()),
  handler: async (ctx) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) return null
    return !(await submissionBlock(ctx, user.tokenIdentifier.split('|')[1], 'standalone'))
  },
})

export const checkDraft = query({
  args: ToolSubmission.fields,
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) {
      // The public picker checks names only. Neither URLs nor review status are exposed.
      const problem = await submissionProblem(ctx, { name: args.name, categories: [], tiers: [] })
      return problem ? 'Name unavailable' : null
    }
    const block = await submissionBlock(ctx, user.tokenIdentifier.split('|')[1], 'draft')
    return block ?? await submissionProblem(ctx, args)
  },
})

export const create = mutation({
  args: ToolSubmission.fields,
  returns: v.id('tools'),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const block = await submissionBlock(ctx, user.tokenIdentifier.split('|')[1], 'standalone')
    if (block) throw new ConvexError(block)
    return (await insertPendingTool(ctx, user.subject, args)).id
  },
})

export const suggestEdit = mutation({
  args: {
    toolId: v.id('tools'),
    suggestedName: v.string(),
    suggestedCategories: v.array(v.string()),
    suggestedWebsiteUrl: v.optional(v.string()),
    suggestedIconStorageId: v.optional(v.id('_storage')),
    suggestedIconUrl: v.optional(v.string()),
    suggestedTiers: v.array(
      v.object({
        name: v.string(),
        pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
        fixedAmount: v.optional(v.number()),
        fixedPeriod: v.optional(v.union(v.literal('month'), v.literal('year'), v.literal('one_time'))),
      })
    ),
    reason: v.optional(v.string()),
  },
  returns: v.id('toolEditSuggestions'),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')

    const tool = await ctx.db.get(args.toolId)
    if (!tool) throw new Error('Tool not found')

    if (args.suggestedIconUrl !== undefined && args.suggestedIconUrl !== '') {
      assertValidIconUrl(args.suggestedIconUrl)
    }

    return await ctx.db.insert('toolEditSuggestions', {
      toolId: args.toolId,
      suggestedName: args.suggestedName,
      suggestedCategories: args.suggestedCategories,
      suggestedWebsiteUrl: args.suggestedWebsiteUrl,
      suggestedIconStorageId: args.suggestedIconStorageId,
      suggestedIconUrl: args.suggestedIconUrl,
      suggestedTiers: args.suggestedTiers,
      reason: args.reason,
      status: 'pending',
      submittedBy: user.subject,
      createdAt: Date.now(),
    })
  },
})
