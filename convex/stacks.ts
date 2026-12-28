import { unpriced } from './lib/stackPricing'
import { followUserLinks } from './lib/userLinks'
import { isDiscoverable, isPublicStack, listsApprovedTool, previewRole, releaseHold } from './lib/stackVisibility'
import { mutation, query } from './_generated/server'
import { MAX_DRAFT_TOOLS, TOOL_LIMIT_MESSAGE } from '../src/lib/toolSubmission'
import { insertPendingTool, submissionBlock, ToolSubmission } from './lib/toolSubmission'
import { ConvexError, v } from 'convex/values'
import { findModelBySlugOrAlias } from './lib/modelLookup'
import type { MutationCtx, QueryCtx } from './_generated/server'
import type { Id } from './_generated/dataModel'
import { type FixedPrice, orderToolsForDisplay, sumNormalizedMonthlyAmounts } from '../src/lib/pricing'
import { slugifyAscii } from '../src/lib/slug'
import { generateUniqueShortId, extractShortId } from './lib/ids'
import { Resource as ResourceValidator, ResourceInput } from './schema'
import { resolveLinkedResources, upsertResourcesForOwner } from './lib/resourceLinks'
import { normalizeProjectUrl } from './projects'
import { assertValidAccentPreset } from './lib/iconUrl'
import { resolveCreatorAvatarUrl } from './lib/avatar'
import { inventoryForStack } from './lib/measuredDays'
import { stackModelList } from './lib/stackModels'
import { findInCatalog, loadModelCatalog } from './lib/modelCatalog'
import { requireStackOwner } from './measured'
import { diffComposition, emitActivityEvent } from './activity'

type ToolSubscriptionLike = {
  price: {
    pricingType: 'fixed' | 'usage' | 'mixed'
    fixed?: FixedPrice
  }
}

type BundleSubscriptionLike = {
  bundleSlug: string
  tierId: string
}

function buildFixedTotal(prices: Array<FixedPrice | undefined>) {
  return {
    currency: 'USD',
    amount: sumNormalizedMonthlyAmounts(prices),
    period: 'month' as const,
  }
}

export function lookupBundle(ctx: QueryCtx, slug: string) {
  return ctx.db.query('bundles').withIndex('by_slug', q => q.eq('slug', slug)).first()
}

export async function calculateStackPricing(
  ctx: QueryCtx,
  toolSubscriptions: ToolSubscriptionLike[],
  bundleSubscriptions: BundleSubscriptionLike[] = [],
  getBundle = (slug: string) => lookupBundle(ctx, slug)
) {
  const fixedPrices: Array<FixedPrice | undefined> = []
  let hasUsageComponent = false

  for (const sub of toolSubscriptions) {
    if (sub.price.fixed) fixedPrices.push(sub.price.fixed)
    if (sub.price.pricingType === 'usage' || sub.price.pricingType === 'mixed') {
      hasUsageComponent = true
    }
  }

  const bundles = await Promise.all(
    bundleSubscriptions.map((bs) =>
      getBundle(bs.bundleSlug).then((bundle) => ({ bs, bundle }))
    )
  )
  for (const { bs, bundle } of bundles) {
    if (!bundle) continue
    const tier = bundle.tiers.find((t) => t.tierId === bs.tierId)
    if (tier?.pricing.fixed) fixedPrices.push(tier.pricing.fixed)
    if (tier?.pricing.pricingType === 'usage' || tier?.pricing.pricingType === 'mixed') {
      hasUsageComponent = true
    }
  }

  return {
    fixedTotal: toolSubscriptions.some(unpriced) ? undefined : buildFixedTotal(fixedPrices),
    hasUsageComponent,
  }
}

const MoneyValidator = v.object({
  currency: v.string(),
  amount: v.number(),
  period: v.union(v.literal('month'), v.literal('year'), v.literal('one_time')),
})

const PriceValidator = v.object({
  pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
  fixed: v.optional(MoneyValidator),
})

const ToolValidator = v.object({
  _id: v.id('tools'),
  name: v.string(),
  slug: v.string(),
  categories: v.array(v.string()),
  iconUrl: v.optional(v.string()),
  websiteUrl: v.optional(v.string()),
  price: PriceValidator,
  originalTierPrice: v.optional(MoneyValidator),
  kind: v.union(v.literal('main'), v.literal('misc')),
  primaryUsageLabel: v.string(),
  tierName: v.string(),
  priceKind: v.union(
    v.literal('regular'),
    v.literal('discounted'),
    v.literal('bundle'),
    v.literal('usage_based'),
    v.literal('sponsored')
  ),
  bundleSlug: v.optional(v.string()),
  description: v.optional(v.string()),
})

const BundleValidator = v.object({
  _id: v.id('bundles'),
  name: v.string(),
  slug: v.string(),
  iconUrl: v.optional(v.string()),
  websiteUrl: v.optional(v.string()),
  tierId: v.string(),
  tierName: v.string(),
  price: PriceValidator,
  description: v.optional(v.string()),
})

const ModelValidator = v.object({
  _id: v.id('models'),
  name: v.string(),
  slug: v.string(),
  provider: v.string(),
  category: v.string(),
  iconUrl: v.optional(v.string()),
  /** Share of the stack's 30-day tokens; null for a manual pick (#338). */
  tokenShare: v.union(v.number(), v.null()),
  measured: v.boolean(),
  description: v.optional(v.string()),
})

const CreatorValidator = v.object({
  _id: v.id('creators'),
  name: v.string(),
  handle: v.string(),
  xHandle: v.optional(v.string()),
  avatarUrl: v.optional(v.string()),
  verified: v.boolean(),
  personalPages: v.array(v.object({ name: v.string(), url: v.string() })),
  projectPages: v.array(v.object({ name: v.string(), url: v.string() })),
})

/**
 * The signed-in creator's stacks.
 *
 * Added for the CLI approval page's stack selector (#38): binding the sync
 * target at link time (#33 decision 7) requires the user to see and pick from
 * their stacks. Returns [] rather than throwing when signed out, so the page can
 * render its own auth redirect without a query error first.
 */
export const listMine = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('stacks'),
      name: v.string(),
      slug: v.string(),
      shortId: v.string(),
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) return []
    const userId = user.tokenIdentifier.split('|')[1]

    const creator = await ctx.db
      .query('creators')
      .withIndex('by_userId', (q) => q.eq('userId', userId))
      .first()
    if (!creator) return []

    const stacks = await ctx.db
      .query('stacks')
      .withIndex('by_creatorId', (q) => q.eq('creatorId', creator._id))
      .collect()

    return stacks
      .map((s) => ({
        _id: s._id,
        name: s.name,
        slug: s.slug,
        shortId: s.shortId,
        updatedAt: s.updatedAt,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  },
})

/** Canonical public page identifiers, without hydrating directory cards. */
export const listSitemapEntries = query({
  args: {},
  returns: v.object({ stackSlugs: v.array(v.string()), creatorHandles: v.array(v.string()) }),
  handler: async (ctx) => {
    const [creators, stacks] = await Promise.all([
      ctx.db.query('creators').collect(),
      ctx.db.query('stacks').collect(),
    ])
    const creatorIds = new Set(creators.map((creator) => creator._id))
    const indexable = stacks.filter((stack) => isDiscoverable(stack) && creatorIds.has(stack.creatorId))
    const indexedCreators = new Set(indexable.map((stack) => stack.creatorId))
    return {
      stackSlugs: indexable.map((stack) => `${stack.slug}-${stack.shortId}`),
      creatorHandles: creators
        .filter((creator) => indexedCreators.has(creator._id))
        .map((creator) => creator.slug),
    }
  },
})

export const listPublic = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('stacks'),
      _creationTime: v.number(),
      name: v.string(),
      slug: v.string(),
      oneLiner: v.string(),
      teamSize: v.optional(v.number()),
      fixedTotal: v.optional(MoneyValidator),
      hasUsageComponent: v.boolean(),
      usageTotalNotes: v.optional(v.string()),

      creator: CreatorValidator,
      tools: v.array(ToolValidator),
      upvoteCount: v.number(),
      isLowQuality: v.optional(v.boolean()),
      // Newest activity of ANY kind: authored edits (stack.updatedAt) or a
      // measured sync (inventory receivedAt - server clock, since capturedAt
      // is client-controlled). Syncs never bump stack.updatedAt, so the merge
      // happens here.
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx) => {
    const stacks = (await ctx.db.query('stacks').collect()).filter(isPublicStack)

    const maybeResults = await Promise.all(
      stacks.map(async (stack) => {
        const creator = await ctx.db.get(stack.creatorId)
        if (!creator) return null
        const pricing = await calculateStackPricing(ctx, stack.toolSubscriptions, stack.bundleSubscriptions ?? [])

        const toolEntries = await Promise.all(
          stack.toolSubscriptions.map(async (sub) => {
            const tool = await ctx.db
              .query('tools')
              .withIndex('by_slug', (q) => q.eq('slug', sub.toolSlug))
              .first()
            if (!tool) return null
            const tier = sub.tierId ? tool.tiers.find((t) => t.tierId === sub.tierId) : undefined
            const resolvedToolUrl = tool.iconStorageId
              ? await ctx.storage.getUrl(tool.iconStorageId)
              : null
            return {
              _id: tool._id,
              name: tool.name,
              slug: tool.slug,
              categories: tool.categories,
              iconUrl: resolvedToolUrl ?? tool.iconUrl,
              websiteUrl: tool.reviewStatus === 'approved' ? tool.websiteUrl : undefined,
              price: sub.price,
              originalTierPrice: tier?.pricing.fixed,
              kind: sub.kind,
              primaryUsageLabel: sub.primaryUsageLabel,
              tierName: tier?.name ?? sub.tierId ?? '',
              priceKind: sub.priceKind,
              bundleSlug: sub.bundleSlug,
              description: sub.description,
            }
          })
        )
        const tools = toolEntries.filter((t): t is NonNullable<typeof t> => t !== null)

        const upvotes = await ctx.db
          .query('stackUpvotes')
          .withIndex('by_stackId', (q) => q.eq('stackId', stack._id))
          .collect()

        const resolvedAvatar = await resolveCreatorAvatarUrl(ctx, creator)

        const lastSyncAt = (await inventoryForStack(ctx, stack._id)).reduce(
          (max, row) => Math.max(max, row.receivedAt),
          0
        )

        return {
          _id: stack._id,
          _creationTime: stack._creationTime,
          name: stack.name,
          slug: `${stack.slug}-${stack.shortId}`,
          oneLiner: stack.oneLiner,
          teamSize: stack.teamSize,
          fixedTotal: pricing.fixedTotal,
          hasUsageComponent: pricing.hasUsageComponent,
          usageTotalNotes: stack.usageTotalNotes,

          creator: {
            _id: creator._id,
            name: creator.name,
            handle: creator.slug,
            xHandle: creator.xHandle,
            avatarUrl: resolvedAvatar,
            verified: creator.verified,
            personalPages: creator.personalPages,
            projectPages: creator.projectPages,
          },
          tools,
          upvoteCount: upvotes.length,
          isLowQuality: stack.isLowQuality,
          updatedAt: Math.max(stack.updatedAt, lastSyncAt),
        }
      })
    )

    return maybeResults.filter((r): r is NonNullable<typeof r> => r !== null)
  },
})

const ToolSubscriptionInput = v.object({
  toolSlug: v.string(),
  tierId: v.optional(v.string()),
  kind: v.union(v.literal('main'), v.literal('misc')),
  primaryUsageLabel: v.string(),
  price: v.object({
    pricingType: v.union(v.literal('fixed'), v.literal('usage'), v.literal('mixed')),
    fixed: v.optional(MoneyValidator),
  }),
  priceKind: v.union(
    v.literal('regular'),
    v.literal('discounted'),
    v.literal('bundle'),
    v.literal('usage_based'),
    v.literal('sponsored')
  ),
  bundleSlug: v.optional(v.string()),
  description: v.optional(v.string()),
})

const BundleSubscriptionInput = v.object({
  bundleSlug: v.string(),
  tierId: v.string(),
  description: v.optional(v.string()),
})

const ModelSubscriptionInput = v.object({
  modelSlug: v.string(),
  description: v.optional(v.string()),
})

const ProjectInput = v.object({
  name: v.string(),
  description: v.optional(v.string()),
  url: v.optional(v.string()),
  tags: v.optional(v.array(v.string())),
})

/**
 * Insert staged (web-authored) project rows for a freshly created stack.
 * Mirrors projects.createProject's row shape; no `order` field so listByStack
 * falls back to createdAt ordering (parity with the view-page create path).
 */
async function insertProjectsForStack(
  ctx: MutationCtx,
  args: {
    creatorId: Id<'creators'>
    stackId: Id<'stacks'>
    items: Array<{
      name: string
      description?: string
      url?: string
      tags?: string[]
    }>
  },
) {
  const now = Date.now()
  const shortIds = await Promise.all(
    args.items.map(() => generateUniqueShortId(ctx, 'projects'))
  )
  for (let i = 0; i < args.items.length; i++) {
    const item = args.items[i]
    const slug = slugifyAscii(item.name, 'project')
    await ctx.db.insert('projects', {
      name: item.name,
      slug,
      shortId: shortIds[i],
      creatorId: args.creatorId,
      stackId: args.stackId,
      description: item.description,
      url: normalizeProjectUrl(item.url),
      tags: item.tags,
      createdAt: now,
      updatedAt: now,
    })
  }
}

export const create = mutation({
  args: {
    attemptId: v.optional(v.string()),
    expectedStackCount: v.optional(v.number()),
    name: v.string(),
    oneLiner: v.string(),
    description: v.optional(v.string()),
    resources: v.optional(v.array(ResourceInput)),
    teamSize: v.optional(v.number()),
    toolSubscriptions: v.array(ToolSubscriptionInput.extend({ draftTool: v.optional(ToolSubmission) })),
    bundleSubscriptions: v.optional(v.array(BundleSubscriptionInput)),
    modelSubscriptions: v.optional(v.array(ModelSubscriptionInput)),
    accentPreset: v.optional(v.string()),
    projects: v.optional(v.array(ProjectInput)),
  },
  returns: v.object({ _id: v.id('stacks'), slug: v.string() }),
  handler: async (ctx, args) => {
    if (args.accentPreset) assertValidAccentPreset(args.accentPreset)
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const userId = user.tokenIdentifier.split('|')[1]
    if (!userId) throw new Error('Not authenticated')

    const creator = await ctx.db
      .query('creators')
      .withIndex('by_userId', (q) => q.eq('userId', userId))
      .first()
    if (!creator) throw new Error('Creator profile not found. Create one first.')

    const { attemptId } = args
    if (attemptId !== undefined) {
      if (!attemptId || attemptId.length > 128) throw new ConvexError('Invalid creation attempt.')
      const receipt = await ctx.db.query('stackCreationReceipts')
        .withIndex('by_creator_attempt', q => q.eq('creatorId', creator._id).eq('attemptId', attemptId)).unique()
      if (receipt) {
        const result = await ctx.db.get(receipt.stackId)
        if (!result || result.creatorId !== creator._id) {
          throw new ConvexError('This stack was deleted. Start a new stack to save these tools.')
        }
        return { _id: result._id, slug: `${result.slug}-${result.shortId}` }
      }
    } else if (args.expectedStackCount !== undefined) {
      // Older open pickers only send the count.
      const owned = await ctx.db.query('stacks')
        .withIndex('by_creatorId', q => q.eq('creatorId', creator._id)).order('desc').collect()
      const latest = owned[0]
      if (latest && owned.length > args.expectedStackCount) {
        return { _id: latest._id, slug: `${latest.slug}-${latest.shortId}` }
      }
    }

    const draftCount = args.toolSubscriptions.filter(sub => sub.draftTool).length
    if (draftCount > MAX_DRAFT_TOOLS) throw new ConvexError(TOOL_LIMIT_MESSAGE)
    if (draftCount) {
      const block = await submissionBlock(ctx, userId, 'draft')
      if (block) throw new ConvexError(block)
    }

    // Resolve draft keys before pricing. A later error rolls back every pending tool.
    const toolSubscriptions = []
    for (const { draftTool, ...subscription } of args.toolSubscriptions) {
      if (draftTool) {
        subscription.toolSlug = (await insertPendingTool(ctx, user.subject, draftTool)).slug
      }
      toolSubscriptions.push(subscription)
    }

    // Generate slug and shortId
    const slug = slugifyAscii(args.name, `${creator.slug}-stack`)
    const shortId = await generateUniqueShortId(ctx, 'stacks')
    const pricing = await calculateStackPricing(ctx, toolSubscriptions, args.bundleSubscriptions ?? [])

    const now = Date.now()
    const id = await ctx.db.insert('stacks', {
      inheritedQualityMark: creator.deletedMarkedStack,
      isLowQuality: creator.deletedMarkedStack,
      publicationHold: !creator.deletedMarkedStack && await listsApprovedTool(ctx, toolSubscriptions) ? undefined : true,
      name: args.name,
      slug,
      shortId,
      creatorId: creator._id,
      oneLiner: args.oneLiner,
      description: args.description,
      teamSize: args.teamSize,
      toolSubscriptions,
      bundleSubscriptions: args.bundleSubscriptions,
      modelSubscriptions: args.modelSubscriptions,
      accentPreset: args.accentPreset,
      fixedTotal: pricing.fixedTotal,
      hasUsageComponent: pricing.hasUsageComponent,
      createdAt: now,
      updatedAt: now,
    })

    if (attemptId !== undefined) {
      await ctx.db.insert('stackCreationReceipts', { creatorId: creator._id, attemptId, stackId: id })
    }

    await emitActivityEvent(
      ctx,
      id,
      { type: 'stack.created', toolCount: args.toolSubscriptions.length },
      now,
    )

    if (args.resources !== undefined) {
      await upsertResourcesForOwner(ctx, {
        addedBy: creator._id,
        ownerKind: 'stack',
        ownerId: id,
        items: args.resources,
      })
    }

    if (args.projects !== undefined) {
      await insertProjectsForStack(ctx, {
        creatorId: creator._id,
        stackId: id,
        items: args.projects,
      })
    }

    return { _id: id, slug: `${slug}-${shortId}` }
  },
})

export const update = mutation({
  args: {
    stackId: v.id('stacks'),
    name: v.optional(v.string()),
    oneLiner: v.optional(v.string()),
    description: v.optional(v.string()),
    resources: v.optional(v.array(ResourceInput)),
    teamSize: v.optional(v.union(v.number(), v.null())),
    toolSubscriptions: v.optional(v.array(ToolSubscriptionInput)),
    bundleSubscriptions: v.optional(v.array(BundleSubscriptionInput)),
    modelSubscriptions: v.optional(v.array(ModelSubscriptionInput)),
    accentPreset: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.accentPreset) assertValidAccentPreset(args.accentPreset)
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const userId = user.tokenIdentifier.split('|')[1]

    const stack = await ctx.db.get(args.stackId)
    if (!stack) throw new Error('Stack not found')

    const creator = await ctx.db.get(stack.creatorId)
    if (!creator || creator.userId !== userId) throw new Error('Not authorized')

    const patch: Record<string, unknown> = { updatedAt: Date.now() }
    if (args.name !== undefined) {
      patch.name = args.name
      patch.slug = slugifyAscii(args.name, stack.slug)
    }
    if (args.oneLiner !== undefined) patch.oneLiner = args.oneLiner
    if (args.description !== undefined) patch.description = args.description
    if (args.teamSize !== undefined) patch.teamSize = args.teamSize === null ? undefined : args.teamSize
    const meaningfulChange =
      args.name !== undefined ||
      args.oneLiner !== undefined ||
      args.description !== undefined ||
      args.toolSubscriptions !== undefined ||
      args.bundleSubscriptions !== undefined ||
      args.modelSubscriptions !== undefined
    // Reopens the reports: the mark drops, the flags stay, the admin re-judges.
    if (meaningfulChange && isPublicStack(stack) && stack.isLowQuality) patch.isLowQuality = false

    if (args.toolSubscriptions !== undefined) patch.toolSubscriptions = args.toolSubscriptions
    if (args.bundleSubscriptions !== undefined) patch.bundleSubscriptions = args.bundleSubscriptions
    if (args.modelSubscriptions !== undefined) patch.modelSubscriptions = args.modelSubscriptions
    if (args.accentPreset !== undefined) patch.accentPreset = args.accentPreset || undefined

    const subs = args.toolSubscriptions ?? stack.toolSubscriptions
    const bSubs = args.bundleSubscriptions ?? stack.bundleSubscriptions ?? []
    const pricing = await calculateStackPricing(ctx, subs, bSubs)
    patch.fixedTotal = pricing.fixedTotal
    patch.hasUsageComponent = pricing.hasUsageComponent

    if (!isPublicStack(stack) && args.toolSubscriptions && await listsApprovedTool(ctx, subs)) {
      await releaseHold(ctx, stack)
    }
    await ctx.db.patch(args.stackId, patch)

    // Composition only. Prose edits are excluded, which keeps authoring noise
    // out of a feed that will be thin at launch.
    const { added, removed } = await diffComposition(
      ctx,
      stack,
      {
        toolSubscriptions: subs,
        modelSubscriptions: args.modelSubscriptions ?? stack.modelSubscriptions,
        bundleSubscriptions: bSubs,
      },
    )
    if (added.length > 0 || removed.length > 0) {
      await emitActivityEvent(ctx, args.stackId, {
        type: 'stack.composition_changed',
        added,
        removed,
      })
    }

    if (args.resources !== undefined) {
      await upsertResourcesForOwner(ctx, {
        addedBy: stack.creatorId,
        ownerKind: 'stack',
        ownerId: args.stackId,
        items: args.resources,
      })
    }

    return null
  },
})

export const getForEdit = query({
  args: { slug: v.string() },
  returns: v.union(
    v.object({
      _id: v.id('stacks'),
      name: v.string(),
      slug: v.string(),
      oneLiner: v.string(),
      description: v.optional(v.string()),
      resources: v.optional(v.array(ResourceValidator)),
      teamSize: v.optional(v.number()),
      fixedTotal: v.optional(MoneyValidator),
      hasUsageComponent: v.boolean(),
      publishCost: v.optional(v.boolean()),
      accentPreset: v.optional(v.string()),

      toolSubscriptions: v.array(v.object({
        toolSlug: v.string(),
        toolName: v.string(),
        toolCategories: v.array(v.string()),
        toolIconUrl: v.optional(v.string()),
        tierId: v.optional(v.string()),
        kind: v.union(v.literal('main'), v.literal('misc')),
        primaryUsageLabel: v.string(),
        price: PriceValidator,
        originalTierPrice: v.optional(MoneyValidator),
        priceKind: v.union(
          v.literal('regular'),
          v.literal('discounted'),
          v.literal('bundle'),
          v.literal('usage_based'),
          v.literal('sponsored')
        ),
        bundleSlug: v.optional(v.string()),
        description: v.optional(v.string()),
      })),
      bundleSubscriptions: v.array(v.object({
        bundleSlug: v.string(),
        bundleName: v.string(),
        tierId: v.string(),
        tierName: v.string(),
        price: v.optional(PriceValidator),
        description: v.optional(v.string()),
      })),
      modelSubscriptions: v.array(v.object({
        modelSlug: v.string(),
        modelName: v.string(),
        modelProvider: v.string(),
        modelCategory: v.string(),
        modelIconUrl: v.optional(v.string()),
        description: v.optional(v.string()),
      })),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) return null
    const userId = user.tokenIdentifier.split('|')[1]

    const shortId = extractShortId(args.slug)
    const stack = await ctx.db
      .query('stacks')
      .withIndex('by_shortId', (q) => q.eq('shortId', shortId))
      .first()
    if (!stack) return null

    const creator = await ctx.db.get(stack.creatorId)
    if (!creator || creator.userId !== userId) return null

    const toolSubEntries = await Promise.all(
      stack.toolSubscriptions.map(async (sub) => {
        const tool = await ctx.db
          .query('tools')
          .withIndex('by_slug', (q) => q.eq('slug', sub.toolSlug))
          .first()
        if (!tool) return null
        const tier = sub.tierId ? tool.tiers.find((t) => t.tierId === sub.tierId) : undefined
        const resolvedToolUrl = tool.iconStorageId
          ? await ctx.storage.getUrl(tool.iconStorageId)
          : null
        return {
          toolSlug: sub.toolSlug,
          toolName: tool.name,
          toolCategories: tool.categories,
          toolIconUrl: resolvedToolUrl ?? tool.iconUrl,
          tierId: sub.tierId,
          kind: sub.kind,
          primaryUsageLabel: sub.primaryUsageLabel,
          price: sub.price,
          originalTierPrice: tier?.pricing.fixed,
          priceKind: sub.priceKind,
          bundleSlug: sub.bundleSlug,
          description: sub.description,
        }
      })
    )
    const toolSubs = toolSubEntries.filter((s): s is NonNullable<typeof s> => s !== null)

    const bundleSubEntries = await Promise.all(
      (stack.bundleSubscriptions ?? []).map(async (bs) => {
        const bundle = await ctx.db
          .query('bundles')
          .withIndex('by_slug', (q) => q.eq('slug', bs.bundleSlug))
          .first()
        if (!bundle) return null
        const tier = bundle.tiers.find((t) => t.tierId === bs.tierId)
        return {
          bundleSlug: bs.bundleSlug,
          bundleName: bundle.name,
          tierId: bs.tierId,
          tierName: tier?.name ?? bs.tierId,
          price: tier?.pricing ? { pricingType: tier.pricing.pricingType, fixed: tier.pricing.fixed } : undefined,
          description: bs.description,
        }
      })
    )
    const bundleSubs = bundleSubEntries.filter((s): s is NonNullable<typeof s> => s !== null)

    const modelSubEntries = await Promise.all(
      (stack.modelSubscriptions ?? []).map(async (ms) => {
        const model = await findModelBySlugOrAlias(ctx, ms.modelSlug)
        if (!model) return null
        const resolvedModelUrl = model.iconStorageId
          ? await ctx.storage.getUrl(model.iconStorageId)
          : null
        return {
          modelSlug: ms.modelSlug,
          modelName: model.name,
          modelProvider: model.provider,
          modelCategory: model.category,
          modelIconUrl: resolvedModelUrl ?? model.iconUrl,
          description: ms.description,
        }
      })
    )
    const modelSubs = modelSubEntries.filter((s): s is NonNullable<typeof s> => s !== null)

    const pricing = await calculateStackPricing(ctx, stack.toolSubscriptions, stack.bundleSubscriptions ?? [])
    const resources = await resolveLinkedResources(ctx, 'stack', stack._id)

    return {
      _id: stack._id,
      name: stack.name,
      slug: `${stack.slug}-${stack.shortId}`,
      oneLiner: stack.oneLiner,
      description: stack.description,
      resources,
      teamSize: stack.teamSize,
      fixedTotal: pricing.fixedTotal,
      hasUsageComponent: pricing.hasUsageComponent,
      publishCost: stack.publishCost,
      accentPreset: stack.accentPreset,
      toolSubscriptions: toolSubs,
      bundleSubscriptions: bundleSubs,
      modelSubscriptions: modelSubs,
    }
  },
})

export const getLandingStats = query({
  args: {},
  returns: v.object({
    stackCount: v.number(),
    avgCost: v.number(),
    toolCount: v.number(),
  }),
  handler: async (ctx) => {
    const stacks = (await ctx.db.query('stacks').collect()).filter(isPublicStack)

    const toolIds = new Set<string>()
    let totalCost = 0
    let stacksWithCost = 0

    const pricings = await Promise.all(
      stacks.map((stack) =>
        calculateStackPricing(ctx, stack.toolSubscriptions, stack.bundleSubscriptions ?? [])
      )
    )
    for (let i = 0; i < stacks.length; i++) {
      const stack = stacks[i]
      const pricing = pricings[i]
      if (pricing.fixedTotal?.amount) {
        totalCost += pricing.fixedTotal.amount
        stacksWithCost++
      }
      for (const sub of stack.toolSubscriptions) {
        toolIds.add(sub.toolSlug)
      }
    }

    return {
      stackCount: stacks.length,
      avgCost: stacksWithCost > 0 ? Math.round(totalCost / stacksWithCost) : 0,
      toolCount: toolIds.size,
    }
  },
})

export const toggleUpvote = mutation({
  args: {
    stackId: v.id('stacks'),
  },
  returns: v.object({
    upvoted: v.boolean(),
    count: v.number(),
  }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const userId = user.tokenIdentifier.split('|')[1]

    // Prevent users from upvoting their own stack
    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) throw new Error('Stack not found')
    const creator = await ctx.db.get(stack.creatorId)
    if (creator && creator.userId === userId) {
      throw new Error('You cannot upvote your own stack')
    }

    const existing = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId_userId', (q) => 
        q.eq('stackId', args.stackId).eq('userId', userId)
      )
      .first()

    let upvoted: boolean
    if (existing) {
      await ctx.db.delete(existing._id)
      upvoted = false
    } else {
      await ctx.db.insert('stackUpvotes', {
        stackId: args.stackId,
        userId,
        createdAt: Date.now(),
      })
      upvoted = true
    }

    const remaining = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId', (q) => q.eq('stackId', args.stackId))
      .collect()
    return { upvoted, count: remaining.length }
  },
})

export const getUpvoteStatus = query({
  args: {
    stackId: v.id('stacks'),
  },
  returns: v.object({
    upvoted: v.boolean(),
    count: v.number(),
    isOwner: v.boolean(),
    currentUserId: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    const userId = user ? user.tokenIdentifier.split('|')[1] : null

    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) {
      return { upvoted: false, count: 0, isOwner: false, currentUserId: userId }
    }
    const upvotes = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId', (q) => q.eq('stackId', args.stackId))
      .collect()

    const upvoted = userId
      ? upvotes.some((u) => u.userId === userId)
      : false

    // Check if user owns this stack
    let isOwner = false
    if (userId) {
      const creator = await ctx.db.get(stack.creatorId)
      isOwner = creator?.userId === userId
    }

    return { upvoted, count: upvotes.length, isOwner, currentUserId: userId }
  },
})

export const getUpvoters = query({
  args: { stackId: v.id('stacks') },
  returns: v.object({
    totalCount: v.number(),
    upvoters: v.array(v.object({
      userId: v.string(),
      name: v.string(),
      avatarUrl: v.union(v.string(), v.null()),
    })),
  }),
  handler: async (ctx, args) => {
    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) return { totalCount: 0, upvoters: [] }
    const allUpvotes = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId', (q) => q.eq('stackId', args.stackId))
      .collect()
    const totalCount = allUpvotes.length
    if (totalCount === 0) return { totalCount: 0, upvoters: [] }
    const top = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId_createdAt', (q) => q.eq('stackId', args.stackId))
      .order('desc')
      .take(30)
    const resolved = await Promise.all(
      top.map(async (u) => {
        const creator = await ctx.db
          .query('creators')
          .withIndex('by_userId', (q) => q.eq('userId', u.userId))
          .first()
        if (!creator) return null
        return {
          userId: u.userId,
          name: creator.name,
          avatarUrl: creator.avatarUrl ?? null,
        }
      }),
    )
    const upvoters = resolved.filter((x): x is NonNullable<typeof x> => x !== null).slice(0, 10)
    return { totalCount, upvoters }
  },
})

export const reportStack = mutation({
  args: { stackId: v.id('stacks') },
  returns: v.object({ reported: v.boolean() }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const userId = user.tokenIdentifier.split('|')[1]

    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) throw new Error('Stack not found')

    const creator = await ctx.db.get(stack.creatorId)
    if (creator && creator.userId === userId) throw new Error('You cannot report your own stack')

    const existing = await ctx.db
      .query('stackFlags')
      .withIndex('by_stackId_userId', (q) => q.eq('stackId', args.stackId).eq('userId', userId))
      .first()
    if (existing) return { reported: true }

    await ctx.db.insert('stackFlags', { stackId: args.stackId, userId, createdAt: Date.now() })
    return { reported: true }
  },
})

export const unreportStack = mutation({
  args: { stackId: v.id('stacks') },
  returns: v.object({ reported: v.boolean() }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    if (!user) throw new Error('Not authenticated')
    const userId = user.tokenIdentifier.split('|')[1]

    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) return { reported: false }
    const existing = await ctx.db
      .query('stackFlags')
      .withIndex('by_stackId_userId', (q) => q.eq('stackId', args.stackId).eq('userId', userId))
      .first()
    if (existing) await ctx.db.delete(existing._id)
    return { reported: false }
  },
})

export const getReportStatus = query({
  args: { stackId: v.id('stacks') },
  returns: v.object({ reported: v.boolean(), flagCount: v.number() }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity()
    const userId = user ? user.tokenIdentifier.split('|')[1] : null

    const stack = await ctx.db.get(args.stackId)
    if (!stack || !isPublicStack(stack)) return { reported: false, flagCount: 0 }
    const flags = await ctx.db
      .query('stackFlags')
      .withIndex('by_stackId', (q) => q.eq('stackId', args.stackId))
      .collect()

    const reported = userId ? flags.some((f) => f.userId === userId) : false
    return { reported, flagCount: flags.length }
  },
})

export const getBySlug = query({
  args: { slug: v.string() },
  returns: v.union(
    v.object({
      followUserLinks: v.boolean(),
      _id: v.id('stacks'),
      _creationTime: v.number(),
      updatedAt: v.optional(v.number()),
      name: v.string(),
      slug: v.string(),
      oneLiner: v.string(),
      description: v.optional(v.string()),
      resources: v.optional(v.array(ResourceValidator)),
      teamSize: v.optional(v.number()),
      fixedTotal: v.optional(MoneyValidator),
      hasUsageComponent: v.boolean(),
      usageTotalNotes: v.optional(v.string()),
      accentPreset: v.optional(v.string()),

      creator: CreatorValidator,
      tools: v.array(ToolValidator),
      bundles: v.array(BundleValidator),
      models: v.array(ModelValidator),
      previewAs: v.optional(v.union(v.literal('owner'), v.literal('admin'))),
      isLowQuality: v.optional(v.boolean()),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const shortId = extractShortId(args.slug)
    const stack = await ctx.db
      .query('stacks')
      .withIndex('by_shortId', (q) => q.eq('shortId', shortId))
      .first()

    if (!stack) return null
    const creator = await ctx.db.get(stack.creatorId)
    if (!creator) return null
    const previewAs = isPublicStack(stack) ? undefined : await previewRole(ctx, creator)
    if (previewAs === null) return null

    const toolEntries = await Promise.all(
      stack.toolSubscriptions.map(async (sub) => {
        const tool = await ctx.db
          .query('tools')
          .withIndex('by_slug', (q) => q.eq('slug', sub.toolSlug))
          .first()
        if (!tool) return null
        const toolTier = sub.tierId ? tool.tiers.find((t) => t.tierId === sub.tierId) : undefined
        const resolvedToolUrl = tool.iconStorageId
          ? await ctx.storage.getUrl(tool.iconStorageId)
          : null
        return {
          _id: tool._id,
          name: tool.name,
          slug: tool.slug,
          categories: tool.categories,
          iconUrl: resolvedToolUrl ?? tool.iconUrl,
          websiteUrl: tool.reviewStatus === 'approved' ? tool.websiteUrl : undefined,
          price: sub.price,
          originalTierPrice: toolTier?.pricing.fixed,
          kind: sub.kind,
          primaryUsageLabel: sub.primaryUsageLabel,
          tierName: toolTier?.name ?? sub.tierId ?? '',
          priceKind: sub.priceKind,
          bundleSlug: sub.bundleSlug,
          description: sub.description,
        }
      })
    )
    const tools = toolEntries.filter((t): t is NonNullable<typeof t> => t !== null)

    const bundleEntries = await Promise.all(
      (stack.bundleSubscriptions ?? []).map(async (bs) => {
        const bundle = await ctx.db
          .query('bundles')
          .withIndex('by_slug', (q) => q.eq('slug', bs.bundleSlug))
          .first()
        if (!bundle) return null
        const tier = bundle.tiers.find((t) => t.tierId === bs.tierId)
        if (!tier) return null
        const resolvedBundleUrl = bundle.iconStorageId
          ? await ctx.storage.getUrl(bundle.iconStorageId)
          : null
        return {
          _id: bundle._id,
          name: bundle.name,
          slug: bundle.slug,
          iconUrl: resolvedBundleUrl ?? bundle.iconUrl,
          websiteUrl: bundle.reviewStatus === 'approved' ? bundle.websiteUrl : undefined,
          tierId: bs.tierId,
          tierName: tier.name,
          price: tier.pricing,
          description: bs.description,
        }
      })
    )
    const bundles = bundleEntries.filter((b): b is NonNullable<typeof b> => b !== null)

    // Derived and already ordered (#338): measured by share, then picks. The
    // page renders it as handed and ranks nothing. Hidden models stay out.
    const models = await Promise.all(
      (await stackModelList(ctx, stack))
        .filter((entry) => !entry.hidden)
        .map(async ({ model, ...entry }) => {
          const resolvedModelUrl = model.iconStorageId
            ? await ctx.storage.getUrl(model.iconStorageId)
            : null
          return {
            _id: model._id,
            name: model.name,
            slug: model.slug,
            provider: model.provider,
            category: model.category,
            iconUrl: resolvedModelUrl ?? model.iconUrl,
            tokenShare: entry.tokenShare,
            measured: entry.measured,
            description: entry.description,
          }
        })
    )

    const pricing = await calculateStackPricing(ctx, stack.toolSubscriptions, stack.bundleSubscriptions ?? [])
    const resources = await resolveLinkedResources(ctx, 'stack', stack._id)
    const resolvedAvatar = await resolveCreatorAvatarUrl(ctx, creator)

    return {
      followUserLinks: await followUserLinks(ctx, [stack]),
      _id: stack._id,
      _creationTime: stack._creationTime,
      updatedAt: stack.updatedAt ?? stack._creationTime,
      name: stack.name,
      slug: `${stack.slug}-${stack.shortId}`,
      oneLiner: stack.oneLiner,
      description: stack.description,
      resources,
      teamSize: stack.teamSize,
      fixedTotal: pricing.fixedTotal,
      hasUsageComponent: pricing.hasUsageComponent,
      usageTotalNotes: stack.usageTotalNotes,
      accentPreset: stack.accentPreset,
      creator: {
        _id: creator._id,
        name: creator.name,
        handle: creator.slug,
        xHandle: creator.xHandle,
        avatarUrl: resolvedAvatar,
        verified: creator.verified,
        personalPages: creator.personalPages,
        projectPages: creator.projectPages,
      },
      tools,
      bundles,
      models,
      previewAs: previewAs ?? undefined,
      isLowQuality: stack.isLowQuality,
    }
  },
})

export const getPublicSummary = query({
  args: { slug: v.string() },
  returns: v.union(
    v.object({
      slug: v.string(),
      name: v.string(),
      monthlyCost: v.optional(MoneyValidator),
      toolCount: v.number(),
      bundleCount: v.number(),
      modelCount: v.number(),
      upvoteCount: v.number(),
      tools: v.array(v.string()),
      models: v.array(v.string()),
      bundles: v.array(v.string()),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const shortId = extractShortId(args.slug)
    const stack = await ctx.db
      .query('stacks')
      .withIndex('by_shortId', (q) => q.eq('shortId', shortId))
      .first()

    if (!stack || !isPublicStack(stack)) return null

    const pricing = await calculateStackPricing(ctx, stack.toolSubscriptions, stack.bundleSubscriptions ?? [])

    async function resolveNames<T>(
      items: T[],
      fetchName: (item: T) => Promise<string | null>,
    ): Promise<string[]> {
      const names = await Promise.all(items.map(fetchName))
      return names.filter((name): name is string => name !== null)
    }

    const toolEntries = await Promise.all(
      stack.toolSubscriptions.map(async (sub) => {
        const tool = await ctx.db
          .query('tools')
          .withIndex('by_slug', (q) => q.eq('slug', sub.toolSlug))
          .first()
        if (!tool) return null
        const tier = sub.tierId ? tool.tiers.find((t) => t.tierId === sub.tierId) : undefined
        return {
          name: tool.name,
          kind: sub.kind,
          priceKind: sub.priceKind,
          price: sub.price,
          originalTierPrice: tier?.pricing.fixed,
        }
      })
    )
    const tools = orderToolsForDisplay(
      toolEntries.filter((t): t is NonNullable<typeof t> => t !== null),
    ).map((t) => t.name)

    const models = (await stackModelList(ctx, stack))
      .filter((entry) => !entry.hidden)
      .map((entry) => entry.model.name)

    const bundles = await resolveNames(stack.bundleSubscriptions ?? [], async (bs) => {
      const bundle = await ctx.db
        .query('bundles')
        .withIndex('by_slug', (q) => q.eq('slug', bs.bundleSlug))
        .first()
      return bundle?.name ?? null
    })

    const upvotes = await ctx.db
      .query('stackUpvotes')
      .withIndex('by_stackId', (q) => q.eq('stackId', stack._id))
      .collect()

    return {
      slug: `${stack.slug}-${stack.shortId}`,
      name: stack.name,
      monthlyCost: pricing.fixedTotal,
      toolCount: tools.length,
      bundleCount: bundles.length,
      modelCount: models.length,
      upvoteCount: upvotes.length,
      tools,
      models,
      bundles,
    }
  },
})

/**
 * The owner's view of the derived model list (#338): the measured models with
 * their share and the hidden flag, so the editor can hide and unhide them.
 * Manual picks are not here; the picker owns those.
 */
export const listMeasuredModels = query({
  args: { stackId: v.id('stacks') },
  returns: v.array(
    v.object({
      slug: v.string(),
      name: v.string(),
      provider: v.string(),
      iconUrl: v.optional(v.string()),
      tokenShare: v.number(),
      hidden: v.boolean(),
    })
  ),
  handler: async (ctx, args) => {
    // The editor subscription can refresh before navigation after deletion.
    if (!(await ctx.db.get(args.stackId))) return []
    const stack = await requireStackOwner(ctx, args.stackId)
    const entries = (await stackModelList(ctx, stack)).filter((e) => e.measured)
    return await Promise.all(
      entries.map(async ({ model, ...entry }) => {
        const resolvedUrl = model.iconStorageId
          ? await ctx.storage.getUrl(model.iconStorageId)
          : null
        return {
          slug: model.slug,
          name: model.name,
          provider: model.provider,
          iconUrl: resolvedUrl ?? model.iconUrl,
          tokenShare: entry.tokenShare ?? 0,
          hidden: entry.hidden,
        }
      })
    )
  },
})

/**
 * Hide or unhide one model on the stack page (#338). Display only: the slug
 * leaves the public list and nothing else. Tokens, spend and the leaderboard
 * keep counting it. Idempotent.
 */
export const setModelHidden = mutation({
  args: { stackId: v.id('stacks'), modelSlug: v.string(), hidden: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const stack = await requireStackOwner(ctx, args.stackId)
    const catalog = await loadModelCatalog(ctx)
    const slug = findInCatalog(catalog, args.modelSlug)?.slug
    if (!slug) throw new Error('Model is not in the catalog')
    const current = stack.hiddenModelSlugs ?? []
    const next = args.hidden
      ? current.includes(slug)
        ? current
        : [...current, slug]
      : current.filter((s) => s !== slug)
    if (next.length === current.length && next.every((s, i) => s === current[i])) return null
    await ctx.db.patch(args.stackId, { hiddenModelSlugs: next, updatedAt: Date.now() })
    return null
  },
})
