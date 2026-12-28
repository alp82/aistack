import type { Doc } from '../_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../_generated/server'
import { isAdmin } from './admin'

type Stack = Doc<'stacks'>

// Absence means public, including every stack from before ADR-0015.
// A low-quality mark on a public page retains its existing discovery rules.
export function isPublicStack(stack: Stack): boolean {
  return !stack.publicationHold
}

export function isDiscoverable(stack: Stack): boolean {
  return isPublicStack(stack) && !stack.isLowQuality
}

export async function previewRole(ctx: QueryCtx, creator: Doc<'creators'>): Promise<'owner' | 'admin' | null> {
  const identity = await ctx.auth.getUserIdentity()
  if (!identity) return null
  if (creator.userId && creator.userId === identity.tokenIdentifier.split('|')[1]) return 'owner'
  return await isAdmin(ctx) ? 'admin' : null
}

export async function canReadStack(ctx: QueryCtx, stack: Stack) {
  if (isPublicStack(stack)) return true
  const creator = await ctx.db.get(stack.creatorId)
  return !!creator && (await previewRole(ctx, creator)) !== null
}

export function awaitingReviewQuery(ctx: QueryCtx) {
  return ctx.db.query('stacks')
    .withIndex('by_publicationHold', (q) => q.eq('publicationHold', true))
    .filter((q) => q.neq(q.field('isLowQuality'), true))
    .order('desc')
}

export function awaitingReview(ctx: QueryCtx) {
  return awaitingReviewQuery(ctx).collect()
}

export async function listsApprovedTool(ctx: QueryCtx, subscriptions: { toolSlug: string }[]) {
  for (const { toolSlug } of subscriptions) {
    const tool = await ctx.db.query('tools').withIndex('by_slug', (q) => q.eq('slug', toolSlug)).first()
    if (tool?.reviewStatus === 'approved') return true
  }
  return false
}

// Only creation can set a hold. Release in the same transaction as the evidence.
export async function releaseHold(ctx: MutationCtx, stack: Stack) {
  if (isPublicStack(stack) || stack.isLowQuality) return
  await ctx.db.patch(stack._id, { publicationHold: undefined })
}
