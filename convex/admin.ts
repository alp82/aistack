import { awaitingReview, isPublicStack, releaseHold } from './lib/stackVisibility'
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { ConvexError, getDocumentSize, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
// @ts-ignore - components will be generated after convex dev restarts
import { components } from './_generated/api'
import { stripTags } from './lib/feed'
import { resolveCreatorAvatarUrl } from './lib/avatar'
import { calculateStackPricing, lookupBundle } from './stacks'
import { isAdmin } from './lib/admin'
import { clearStackReports } from './lib/stackReports'
import { assertValidIconUrl } from './lib/iconUrl'
import { buildTiers } from './lib/tiers'

type SubmitterInfo = {
  name?: string
  email?: string
  image?: string
}

function submitterId(subjectOrTokenId: string | undefined) {
  return subjectOrTokenId?.split('|')[1] ?? subjectOrTokenId
}

async function getUserInfo(
  ctx: QueryCtx,
  subjectOrTokenId: string | undefined,
): Promise<SubmitterInfo | null> {
  const userId = submitterId(subjectOrTokenId)
  if (!userId) return null
  try {
    const user = await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: 'user',
      where: [{ field: '_id', value: userId }],
    })
    if (user) {
      return {
        name: user.name,
        email: user.email,
        image: user.image,
      }
    }
  } catch {
    // Fallback if user lookup fails
  }
  return null
}

async function loadToolSubmitters(
  ctx: QueryCtx,
  userIds: string[],
): Promise<Map<string, (SubmitterInfo & { profileSlug?: string }) | null>> {
  if (userIds.length === 0) return new Map()

  const authUsers = async () => {
    try {
      const { page }: { page: Array<SubmitterInfo & { _id: string }> } =
        await ctx.runQuery(components.betterAuth.adapter.findMany, {
          model: 'user',
          where: [{ field: '_id', operator: 'in', value: userIds }],
          paginationOpts: { numItems: userIds.length, cursor: null },
        })
      return new Map(page.map((user) => [user._id, user]))
    } catch {
      // A malformed historical ID can fail the batch lookup.
      return new Map(await Promise.all(userIds.map(async (userId) =>
        [userId, await getUserInfo(ctx, userId)] as const
      )))
    }
  }

  const [users, profiles] = await Promise.all([
    authUsers(),
    Promise.all(userIds.map((userId) => ctx.db.query('creators')
      .withIndex('by_userId', (q) => q.eq('userId', userId))
      .first())),
  ])
  return new Map(userIds.map((userId, index) => {
    const user = users.get(userId)
    const profile = profiles[index]
    return [userId, user || profile ? {
      name: user?.name || profile?.name,
      email: user?.email,
      image: user?.image || profile?.avatarUrl,
      profileSlug: profile?.slug,
    } : null] as const
  }))
}

export const getPendingReviewCount = query({
  args: {},
  returns: v.union(v.number(), v.null()),
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      return null
    }

    const tools = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    const bundles = await ctx.db
      .query('bundles')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    const models = await ctx.db
      .query('models')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    const editSuggestions = await ctx.db
      .query('toolEditSuggestions')
      .withIndex('by_status', (q) => q.eq('status', 'pending'))
      .collect()

    // Count stacks with flags that haven't been marked low quality yet
    const allFlags = await ctx.db.query('stackFlags').collect()
    const flaggedStackIds = new Set(allFlags.map((f) => f.stackId))
    let pendingFlaggedStacks = 0
    for (const stackId of flaggedStackIds) {
      const stack = await ctx.db.get(stackId)
      if (stack && !stack.isLowQuality) pendingFlaggedStacks++
    }

    return tools.length + bundles.length + models.length + editSuggestions.length + pendingFlaggedStacks + (await awaitingReview(ctx)).length
  },
})

export const getReviewTabCount = query({
  args: {},
  returns: v.union(v.number(), v.null()),
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null

    const tools = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    const bundles = await ctx.db
      .query('bundles')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    const models = await ctx.db
      .query('models')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    const editSuggestions = await ctx.db
      .query('toolEditSuggestions')
      .withIndex('by_status', (q) => q.eq('status', 'pending'))
      .collect()

    return tools.length + bundles.length + models.length + editSuggestions.length
  },
})

export const getQualityTabCount = query({
  args: {},
  returns: v.union(v.number(), v.null()),
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null

    const allFlags = await ctx.db.query('stackFlags').collect()
    const flaggedStackIds = new Set(allFlags.map((f) => f.stackId))
    let count = 0
    for (const stackId of flaggedStackIds) {
      const stack = await ctx.db.get(stackId)
      if (stack && !stack.isLowQuality) count++
    }
    return count + (await awaitingReview(ctx)).length
  },
})

export const getPendingTools = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      return null
    }

    const tools = await ctx.db
      .query('tools')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    if (tools.length === 0) return []

    const userIds = [...new Set(tools.map((tool) => submitterId(tool.createdBy))
      .filter((id): id is string => Boolean(id)))]
    const [submitters, stacks] = await Promise.all([
      loadToolSubmitters(ctx, userIds),
      ctx.db.query('stacks').order('desc').collect(),
    ])
    const stacksByTool = new Map<string, Array<{ slug: string; name: string; held: boolean }>>(
      tools.map((tool) => [tool.slug, []]),
    )
    for (const stack of stacks) {
      const toolSlugs = new Set(stack.toolSubscriptions.map((sub) => sub.toolSlug))
      for (const slug of toolSlugs) {
        stacksByTool.get(slug)?.push({
          held: !isPublicStack(stack) && !stack.isLowQuality,
          slug: `${stack.slug}-${stack.shortId}`,
          name: stack.name,
        })
      }
    }

    const toolsWithUserInfo = await Promise.all(
      tools.map(async (tool) => {
        const userId = submitterId(tool.createdBy)
        const resolvedUrl = tool.iconStorageId
          ? await ctx.storage.getUrl(tool.iconStorageId)
          : null
        return {
          _id: tool._id,
          _creationTime: tool._creationTime,
          name: tool.name,
          slug: tool.slug,
          shortId: tool.shortId,
          aliases: tool.aliases,
          categories: tool.categories,
          iconStorageId: tool.iconStorageId,
          iconUrl: resolvedUrl ?? tool.iconUrl,
          websiteUrl: tool.websiteUrl,
          affiliateUrl: tool.affiliateUrl,
          tiers: tool.tiers,
          reviewStatus: tool.reviewStatus,
          createdBy: tool.createdBy,
          createdAt: tool.createdAt,
          updatedAt: tool.updatedAt,
          submitterInfo: (userId ? submitters.get(userId) : null) ?? null,
          stacks: stacksByTool.get(tool.slug) ?? [],
        }
      })
    )

    return toolsWithUserInfo
  },
})

export const approveTool = mutation({
  args: {
    toolId: v.id('tools'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const tool = await ctx.db.get(args.toolId)
    if (!tool) throw new Error('Tool not found')
    for (const stack of await awaitingReview(ctx)) {
      if (stack.toolSubscriptions.some((sub) => sub.toolSlug === tool.slug)) {
        await releaseHold(ctx, stack)
      }
    }
    await ctx.db.patch(args.toolId, {
      reviewStatus: 'approved',
      updatedAt: Date.now(),
    })
  },
})

async function rejectCatalogTool(ctx: MutationCtx, toolId: Id<'tools'>) {
  await ctx.db.patch(toolId, { reviewStatus: 'rejected', updatedAt: Date.now() })
}

export const rejectTool = mutation({
  args: {
    toolId: v.id('tools'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    await rejectCatalogTool(ctx, args.toolId)
  },
})

export const updateTool = mutation({
  args: {
    toolId: v.id('tools'),
    name: v.optional(v.string()),
    categories: v.optional(v.array(v.string())),
    websiteUrl: v.optional(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const { toolId, ...updates } = args
    await ctx.db.patch(toolId, {
      ...updates,
      updatedAt: Date.now(),
    })
  },
})

export const updateToolFull = mutation({
  args: {
    toolId: v.id('tools'),
    name: v.string(),
    categories: v.array(v.string()),
    websiteUrl: v.optional(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    tiers: v.array(
      v.object({
        name: v.string(),
        pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
        fixedAmount: v.optional(v.number()),
        fixedPeriod: v.optional(v.union(v.literal('month'), v.literal('year'), v.literal('one_time'))),
      })
    ),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const now = Date.now()
    const tiers = buildTiers(args.tiers, now)

    await ctx.db.patch(args.toolId, {
      name: args.name,
      categories: args.categories,
      websiteUrl: args.websiteUrl,
      iconUrl: args.iconUrl,
      iconStorageId: args.iconStorageId,
      tiers,
      updatedAt: now,
    })
  },
})

export const updateModelFull = mutation({
  args: {
    modelId: v.id('models'),
    name: v.string(),
    provider: v.string(),
    category: v.union(
      v.literal('language'),
      v.literal('coding'),
      v.literal('reasoning'),
      v.literal('vision'),
      v.literal('audio'),
      v.literal('image'),
      v.literal('video'),
      v.literal('embedding'),
      v.literal('other')
    ),
    websiteUrl: v.optional(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    contextWindow: v.optional(v.number()),
    description: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const now = Date.now()
    await ctx.db.patch(args.modelId, {
      name: args.name,
      provider: args.provider,
      category: args.category,
      websiteUrl: args.websiteUrl,
      iconUrl: args.iconUrl,
      iconStorageId: args.iconStorageId,
      contextWindow: args.contextWindow,
      description: args.description,
      updatedAt: now,
    })
  },
})

export const checkIsAdmin = query({
  args: {},
  handler: async (ctx) => {
    return await isAdmin(ctx)
  },
})

export const getPendingBundles = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      return null
    }

    const bundles = await ctx.db
      .query('bundles')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    const bundlesWithUserInfo = await Promise.all(
      bundles.map(async (bundle) => {
        const userInfo = await getUserInfo(ctx, bundle.createdBy)
        const resolvedUrl = bundle.iconStorageId
          ? await ctx.storage.getUrl(bundle.iconStorageId)
          : null
        return {
          _id: bundle._id,
          _creationTime: bundle._creationTime,
          name: bundle.name,
          slug: bundle.slug,
          shortId: bundle.shortId,
          aliases: bundle.aliases,
          description: bundle.description,
          iconStorageId: bundle.iconStorageId,
          iconUrl: resolvedUrl ?? bundle.iconUrl,
          websiteUrl: bundle.websiteUrl,
          toolSlugs: bundle.toolSlugs,
          tiers: bundle.tiers,
          reviewStatus: bundle.reviewStatus,
          createdBy: bundle.createdBy,
          createdAt: bundle.createdAt,
          updatedAt: bundle.updatedAt,
          submitterInfo: userInfo,
        }
      })
    )

    return bundlesWithUserInfo
  },
})

export const updateBundleFull = mutation({
  args: {
    bundleId: v.id('bundles'),
    name: v.string(),
    websiteUrl: v.optional(v.string()),
    iconUrl: v.optional(v.string()),
    iconStorageId: v.optional(v.id('_storage')),
    tiers: v.array(
      v.object({
        name: v.string(),
        pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
        fixedAmount: v.optional(v.number()),
        fixedPeriod: v.optional(v.union(v.literal('month'), v.literal('year'), v.literal('one_time'))),
      })
    ),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const now = Date.now()
    const tiers = buildTiers(args.tiers, now)

    await ctx.db.patch(args.bundleId, {
      name: args.name,
      websiteUrl: args.websiteUrl,
      iconUrl: args.iconUrl,
      iconStorageId: args.iconStorageId,
      tiers,
      updatedAt: now,
    })
  },
})

export const approveBundle = mutation({
  args: {
    bundleId: v.id('bundles'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    await ctx.db.patch(args.bundleId, {
      reviewStatus: 'approved',
      updatedAt: Date.now(),
    })
  },
})

export const rejectBundle = mutation({
  args: {
    bundleId: v.id('bundles'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    await ctx.db.patch(args.bundleId, {
      reviewStatus: 'rejected',
      updatedAt: Date.now(),
    })
  },
})

export const getPendingModels = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      return null
    }

    const models = await ctx.db
      .query('models')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()

    const modelsWithUserInfo = await Promise.all(
      models.map(async (model) => {
        const userInfo = await getUserInfo(ctx, model.createdBy)
        const resolvedUrl = model.iconStorageId
          ? await ctx.storage.getUrl(model.iconStorageId)
          : null
        return {
          _id: model._id,
          _creationTime: model._creationTime,
          name: model.name,
          slug: model.slug,
          shortId: model.shortId,
          aliases: model.aliases,
          provider: model.provider,
          category: model.category,
          iconStorageId: model.iconStorageId,
          iconUrl: resolvedUrl ?? model.iconUrl,
          websiteUrl: model.websiteUrl,
          contextWindow: model.contextWindow,
          description: model.description,
          reviewStatus: model.reviewStatus,
          createdBy: model.createdBy,
          createdAt: model.createdAt,
          updatedAt: model.updatedAt,
          submitterInfo: userInfo,
        }
      })
    )

    return modelsWithUserInfo
  },
})

export const approveModel = mutation({
  args: {
    modelId: v.id('models'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    await ctx.db.patch(args.modelId, {
      reviewStatus: 'approved',
      updatedAt: Date.now(),
    })
  },
})

export const rejectModel = mutation({
  args: {
    modelId: v.id('models'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    await ctx.db.patch(args.modelId, {
      reviewStatus: 'rejected',
      updatedAt: Date.now(),
    })
  },
})

export const getPendingToolEditSuggestions = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      return null
    }

    const suggestions = await ctx.db
      .query('toolEditSuggestions')
      .withIndex('by_status', (q) => q.eq('status', 'pending'))
      .collect()

    const suggestionsWithTools = await Promise.all(
      suggestions.map(async (suggestion) => {
        const tool = await ctx.db.get(suggestion.toolId)
        const userInfo = await getUserInfo(ctx, suggestion.submittedBy)
        const [resolvedUrl, resolvedSuggestedIconUrl] = await Promise.all([
          tool?.iconStorageId
            ? ctx.storage.getUrl(tool.iconStorageId)
            : Promise.resolve(null),
          suggestion.suggestedIconStorageId
            ? ctx.storage.getUrl(suggestion.suggestedIconStorageId)
            : Promise.resolve(null),
        ])
        return {
          ...suggestion,
          suggestedIconUrl:
            resolvedSuggestedIconUrl ?? suggestion.suggestedIconUrl,
          originalTool: tool ? {
            _id: tool._id,
            name: tool.name,
            categories: tool.categories,
            websiteUrl: tool.websiteUrl,
            iconStorageId: tool.iconStorageId,
            iconUrl: resolvedUrl ?? tool.iconUrl,
            tiers: tool.tiers,
          } : null,
          submitterInfo: userInfo,
        }
      })
    )

    return suggestionsWithTools
  },
})

export const approveToolEditSuggestion = mutation({
  args: {
    suggestionId: v.id('toolEditSuggestions'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const user = await ctx.auth.getUserIdentity()
    const suggestion = await ctx.db.get(args.suggestionId)
    if (!suggestion) throw new Error('Suggestion not found')

    const tool = await ctx.db.get(suggestion.toolId)
    if (!tool) throw new Error('Tool not found')

    const now = Date.now()
    const tiers = buildTiers(suggestion.suggestedTiers, now)

    const patch: any = {
      name: suggestion.suggestedName,
      categories: suggestion.suggestedCategories,
      websiteUrl: suggestion.suggestedWebsiteUrl,
      tiers,
      updatedAt: now,
    }
    const iconWasProposed =
      suggestion.suggestedIconStorageId !== undefined ||
      suggestion.suggestedIconUrl !== undefined
    if (iconWasProposed) {
      patch.iconStorageId = suggestion.suggestedIconStorageId
      patch.iconUrl = suggestion.suggestedIconUrl
    }
    await ctx.db.patch(suggestion.toolId, patch)

    await ctx.db.patch(args.suggestionId, {
      status: 'approved',
      reviewedAt: now,
      reviewedBy: user?.subject,
    })
  },
})

export const rejectToolEditSuggestion = mutation({
  args: {
    suggestionId: v.id('toolEditSuggestions'),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const user = await ctx.auth.getUserIdentity()

    // Re-fetch the row immediately before delete to mitigate races against
    // concurrent updateToolEditSuggestion calls that swap the icon blob.
    const current = await ctx.db.get(args.suggestionId)
    if (!current) throw new Error('Suggestion not found')

    if (current.suggestedIconStorageId) {
      try {
        await ctx.storage.delete(current.suggestedIconStorageId)
      } catch (e) {
        console.warn('icon blob already gone or deletion failed:', e)
      }
    }

    await ctx.db.patch(args.suggestionId, {
      status: 'rejected',
      reviewedAt: Date.now(),
      reviewedBy: user?.subject,
    })
  },
})

const MAX_TOOLS = 32
const MAX_BUNDLES = 16

// One shared subscription for the entire tab. Count each stack once, including
// indirect subscriptions. Never infer exclusivity from a truncated scan.
async function qualityUsage(ctx: QueryCtx) {
  let bytes = 4 * 1024 * 1024
  let docs = 1500
  let edges = 12000
  const bundles = new Map<string, string[]>()
  const counts = new Map<string, number>()
  for await (const stack of ctx.db.query('stacks')) {
    bytes -= getDocumentSize(stack)
    if (--docs <= 0 || bytes <= 0) return null
    const tools = new Set(stack.toolSubscriptions.map(sub => sub.toolSlug))
    edges -= stack.toolSubscriptions.length
    for (const { bundleSlug } of stack.bundleSubscriptions ?? []) {
      if (!bundles.has(bundleSlug)) {
        const bundle = await lookupBundle(ctx, bundleSlug)
        if (bundle) bytes -= getDocumentSize(bundle)
        if (--docs <= 0 || bytes <= 0 || bundles.size >= 256) return null
        bundles.set(bundleSlug, bundle?.toolSlugs ?? [])
      }
      const members = bundles.get(bundleSlug) ?? []
      edges -= members.length + 1
      if (edges < 0) return null
      for (const slug of members) tools.add(slug)
    }
    if (edges < 0) return null
    for (const slug of tools) {
      if (slug.length > 200) return null
      counts.set(slug, (counts.get(slug) ?? 0) + 1)
      if (counts.size > 2000) return null
    }
  }
  return Array.from(counts, ([slug, count]) => ({ slug, count }))
}

export const getQualityUsage = query({
  args: {},
  handler: async ctx => (await isAdmin(ctx)) ? qualityUsage(ctx) : null,
})

async function visibleTools(ctx: QueryCtx, stack: Doc<'stacks'>) {
  // Bound both the number of lookups (including misses) and the size of
  // catalog documents. Stop after the document that crosses the budget.
  let catalogBytes = 4 * 1024 * 1024
  const tools = []
  const slugs = new Set(stack.toolSubscriptions.map(sub => sub.toolSlug))
  for (const slug of slugs) {
    if (tools.length >= MAX_TOOLS || catalogBytes <= 0) break
    const tool = await ctx.db.query('tools').withIndex('by_slug', q => q.eq('slug', slug)).first()
    if (tool) catalogBytes -= getDocumentSize(tool)
    const icon = tool?.iconStorageId ? await ctx.storage.getUrl(tool.iconStorageId) : null
    tools.push({ toolId: tool?._id, slug, name: tool?.name ?? slug, iconUrl: icon ?? tool?.iconUrl, reviewStatus: tool?.reviewStatus })
  }
  return { tools, slugs, catalogBytes }
}

export const getQualityDetails = query({
  args: { stackId: v.id('stacks') },
  handler: async (ctx, { stackId }) => {
    if (!(await isAdmin(ctx))) return null
    const stack = await ctx.db.get(stackId)
    if (!stack) return null
    const creator = await ctx.db.get(stack.creatorId)

    const { tools, slugs, catalogBytes: remaining } = await visibleTools(ctx, stack)
    let catalogBytes = remaining
    const bundles = new Map<string, Doc<'bundles'> | null>()
    const subscriptions = stack.bundleSubscriptions ?? []
    const bundleSlugs = new Set(subscriptions.map(sub => sub.bundleSlug))
    for (const slug of bundleSlugs) {
      if (bundles.size >= MAX_BUNDLES || catalogBytes <= 0) break
      const bundle = await lookupBundle(ctx, slug)
      if (bundle) catalogBytes -= getDocumentSize(bundle)
      bundles.set(slug, bundle)
    }
    const pricing = await calculateStackPricing(ctx, stack.toolSubscriptions, subscriptions,
      async slug => bundles.get(slug) ?? null)

    let projectBytes = 512 * 1024
    let projectCount = 0
    for await (const project of ctx.db.query('projects').withIndex('by_stackId', q => q.eq('stackId', stackId))) {
      projectCount++
      projectBytes -= getDocumentSize(project)
      if (projectBytes <= 0) break
    }

    return {
      creatorName: creator?.name,
      avatarUrl: creator ? await resolveCreatorAvatarUrl(ctx, creator) : undefined,
      description: stack.description ? stripTags(stack.description) : undefined,
      tools,
      toolsLimited: tools.length < slugs.size,
      ...pricing,
      costPartial: tools.length < slugs.size || bundles.size < bundleSlugs.size,
      projectCount,
      projectCountLimited: projectBytes <= 0,
    }
  },
})

export const getHiddenStacks = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null
    return (await awaitingReview(ctx)).map((stack) => ({
      _id: stack._id,
      _creationTime: stack._creationTime,
      slug: `${stack.slug}-${stack.shortId}`,
      name: stack.name,
      oneLiner: stack.oneLiner,
    }))
  },
})

export const approveStack = mutation({
  args: { stackId: v.id('stacks') },
  handler: async (ctx, { stackId }) => {
    if (!(await isAdmin(ctx))) throw new Error('Unauthorized')
    const stack = await ctx.db.get(stackId)
    if (!stack || isPublicStack(stack) || stack.isLowQuality) throw new Error('Stack is no longer awaiting review')
    await releaseHold(ctx, stack)
  },
})

export const getFlaggedStacks = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null

    const allFlags = await ctx.db.query('stackFlags').collect()

    // Group flags by stackId
    const flagsByStack = new Map<Id<'stacks'>, typeof allFlags>()
    for (const flag of allFlags) {
      const existing = flagsByStack.get(flag.stackId) ?? []
      existing.push(flag)
      flagsByStack.set(flag.stackId, existing)
    }

    const result = []
    for (const [stackId, flags] of flagsByStack) {
      const stack = await ctx.db.get(stackId)
      if (!stack || stack.isLowQuality) continue // already acted on or deleted

      const creator = await ctx.db.get(stack.creatorId)
      result.push({
        _id: stack._id,
        _creationTime: stack._creationTime,
        name: stack.name,
        slug: `${stack.slug}-${stack.shortId}`,
        oneLiner: stack.oneLiner,
        creatorName: creator?.name ?? 'Unknown',
        flagCount: flags.length,
        firstFlaggedAt: Math.min(...flags.map((f) => f.createdAt)),
      })
    }

    return result.sort((a, b) => b.flagCount - a.flagCount)
  },
})

export const markStackLowQuality = mutation({
  args: {
    stackId: v.id('stacks'),
    reject: v.optional(v.array(v.object({
      toolId: v.id('tools'), pending: v.boolean(), others: v.union(v.number(), v.null()),
    }))),
  },
  handler: async (ctx, { stackId, reject = [] }) => {
    if (!(await isAdmin(ctx))) throw new Error('Unauthorized')
    if (reject.length) {
      const changed = () => new ConvexError('Stack or tool usage changed. Check the updated card and try again.')
      if (reject.length > MAX_TOOLS) throw changed()
      const stack = await ctx.db.get(stackId)
      if (!stack || stack.isLowQuality) throw changed()
      const { tools } = await visibleTools(ctx, stack)
      const usage = await qualityUsage(ctx)
      for (const { toolId, pending, others } of reject) {
        const tool = tools.find(t => t.toolId === toolId)
        if (!tool || tool.reviewStatus === 'rejected' || pending !== (tool.reviewStatus === 'pending')) throw changed()
        const count = usage?.find(entry => entry.slug === tool.slug)?.count
        if ((count ? count - 1 : null) !== others) throw changed()
        await rejectCatalogTool(ctx, toolId)
      }
    }
    await ctx.db.patch(stackId, { isLowQuality: true, updatedAt: Date.now() })
  },
})

export const dismissStackFlags = mutation({
  args: { stackId: v.id('stacks') },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) throw new Error('Unauthorized')
    const flags = await ctx.db
      .query('stackFlags')
      .withIndex('by_stackId', (q) => q.eq('stackId', args.stackId))
      .collect()
    for (const flag of flags) {
      await ctx.db.delete(flag._id)
    }
  },
})

export const unmarkStackLowQuality = mutation({
  args: { stackId: v.id('stacks') },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) throw new Error('Unauthorized')
    // Clears the flags too, so the stack does not reappear in the flagged queue.
    await clearStackReports(ctx, args.stackId)
  },
})

export const getLowQualityStacks = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null

    const stacks = await ctx.db
      .query('stacks')
      .withIndex('by_isLowQuality', (q) => q.eq('isLowQuality', true))
      .order('desc')
      .collect()

    return await Promise.all(
      stacks.map(async (stack) => {
        const creator = await ctx.db.get(stack.creatorId)
        const flagCount = (
          await ctx.db
            .query('stackFlags')
            .withIndex('by_stackId', (q) => q.eq('stackId', stack._id))
            .collect()
        ).length
        return {
          _id: stack._id,
          _creationTime: stack._creationTime,
          publicationHold: stack.publicationHold,
          name: stack.name,
          slug: `${stack.slug}-${stack.shortId}`,
          oneLiner: stack.oneLiner,
          creatorName: creator?.name ?? 'Unknown',
          flagCount,
          updatedAt: stack.updatedAt,
        }
      })
    )
  },
})

export const updateToolEditSuggestion = mutation({
  args: {
    suggestionId: v.id('toolEditSuggestions'),
    suggestedName: v.string(),
    suggestedCategories: v.array(v.string()),
    suggestedWebsiteUrl: v.optional(v.string()),
    iconTouched: v.optional(v.boolean()),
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
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }

    const suggestion = await ctx.db.get(args.suggestionId)
    if (!suggestion) throw new Error('Suggestion not found')

    if (args.suggestedIconUrl !== undefined && args.suggestedIconUrl !== '') {
      assertValidIconUrl(args.suggestedIconUrl)
    }

    const patch: any = {
      suggestedName: args.suggestedName,
      suggestedCategories: args.suggestedCategories,
      suggestedWebsiteUrl: args.suggestedWebsiteUrl,
      suggestedTiers: args.suggestedTiers,
    }
    // Only mutate the icon fields if the admin explicitly touched the icon
    // input. This prevents stale signed URLs (resolved server-side for the
    // diff card) from being persisted into the suggestion row when the admin
    // edited unrelated fields. iconTouched defaults to false when missing
    // (legacy callers).
    if (args.iconTouched) {
      patch.suggestedIconStorageId = args.suggestedIconStorageId
      patch.suggestedIconUrl = args.suggestedIconUrl
    }

    await ctx.db.patch(args.suggestionId, patch)
  },
})

export const getImportTabCount = query({
  args: {},
  returns: v.union(v.number(), v.null()),
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) return null
    const models = await ctx.db
      .query('models')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    return models.length
  },
})

export const approveAllPendingModels = mutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      throw new Error('Unauthorized')
    }
    const models = await ctx.db
      .query('models')
      .withIndex('by_reviewStatus', (q) => q.eq('reviewStatus', 'pending'))
      .collect()
    const now = Date.now()
    for (const model of models) {
      await ctx.db.patch(model._id, { reviewStatus: 'approved', updatedAt: now })
    }
    return models.length
  },
})
