import { isMissingCliToken } from './cliTokens'
import { MEASURED_DAY_BATCH_BYTES, SYNC_UPLOAD_PART_BYTES } from '@aistack/workflow-rules'
import type { Infer } from 'convex/values'
import type { PublishForTokenArgs } from './measured'
import { httpAction } from './_generated/server'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { isDisplaySafeName } from './lib/names'
import type { CliTokenScope } from './lib/cliScopes'
import { checkMeasuredDayDates, MEASURED_DAYS_RETENTION, wireRetainsEvidence } from './lib/measuredDays'
import { DEFAULT_MAX_REQUESTS, SHARED_BUCKET_MAX_REQUESTS } from './rateLimit'

const USER_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function generateUserCode(): string {
  let code = ''
  for (let i = 0; i < 6; i++) {
    code += USER_CODE_CHARS[Math.floor(Math.random() * USER_CODE_CHARS.length)]
  }
  return code
}

function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export function getAppUrl(): string {
  return process.env.APP_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3019'
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function invalidTokenResponse() {
  return jsonResponse({ error: 'Invalid or expired token. Run login again to link this machine to a stack.' }, 401)
}

/**
 * Unsalted SHA-256, lowercase hex - the at-rest form of a bearer token (#49).
 *
 * Unsalted is the right primitive, not a shortcut: the token is 256 bits of
 * `crypto.getRandomValues`, so there is no dictionary to attack and a salt
 * defeats nothing. Password stretching would only tax every request.
 *
 * This runs in the `httpAction`, which is the whole point - the plaintext never
 * crosses into the database layer, so a `runQuery` argument log cannot leak one.
 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** The narrow slice of an httpAction ctx these helpers need. */
type TokenLookupCtx = {
  runQuery: (query: any, args: any) => Promise<any>
  runMutation: (mutation: any, args: any) => Promise<any>
}

/**
 * Resolve a raw bearer to its stored row, BY DIGEST AND NOTHING ELSE.
 *
 * The plaintext fallback phase A needed is gone with the column (#52). The
 * digest is computed here, in the action, which is the whole point: the raw
 * bearer never crosses into the database layer, so a `runQuery` argument log
 * cannot leak one.
 */
async function resolveToken(
  ctx: TokenLookupCtx,
  rawToken: string,
): Promise<{
  userId: string
  _id: string
  stackId?: Id<'stacks'>
  scopes: CliTokenScope[]
} | null> {
  return await ctx.runQuery(internal.cliTokens.getByTokenHash, {
    tokenHash: await sha256Hex(rawToken),
  })
}

/**
 * ONE choke point for every authenticated CLI route: identity, scope, budget.
 *
 * SCOPES ARE LATENT. Every token is minted with the full set, so no live
 * request is refused - what exists here is the enforcement point, so a narrower
 * token later needs no server change. An ABSENT `scopes` array is a token
 * minted before the field existed, and those were granted everything; the
 * scopes narrow makes that case unreachable rather than leaving it as a
 * permanent bypass.
 *
 * THE BUDGET KEYS ON THE TOKEN, NOT THE IP (#52). `/api/cli/*` are thin
 * TanStack proxies and the Convex site URL is directly reachable, so an
 * IP-keyed limit here is walked around by talking to Convex directly - while
 * the proxy forwards only `Authorization` and `Content-Type`, so a Convex-side
 * IP limiter would see one address for every user and throttle the world as a
 * single caller. The token id is already in hand at this exact line and
 * behaves identically down both paths.
 *
 * The key uses the token ID rather than its digest deliberately: the digest is
 * the credential-equivalent after phase C, and a rate-limit row is a second
 * place it would sit.
 */
async function validateBearerToken(
  ctx: TokenLookupCtx,
  request: Request,
  requiredScope: CliTokenScope,
): Promise<
  { userId: string; tokenId: string; stackId?: Id<'stacks'> } | Response
> {
  const authHeader = request.headers.get('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const tokenDoc = await resolveToken(ctx, authHeader.slice(7))
  if (!tokenDoc) return invalidTokenResponse()
  if (!tokenDoc.scopes.includes(requiredScope)) {
    // 403, not 401: the credential is good and re-authenticating with the same
    // one changes nothing. Naming the scope keeps the message actionable
    // without disclosing what else the token can reach.
    return jsonResponse(
      { error: `This machine is not allowed to ${requiredScope}. Run login again to re-link it.` },
      403,
    )
  }

  const rl = await ctx.runMutation(internal.rateLimit.checkRateLimit, {
    key: `cli-token:${tokenDoc._id}`,
  })
  if (!rl.allowed) {
    return new Response(
      JSON.stringify({ error: 'Rate limit exceeded', retryAfterSeconds: rl.retryAfterSeconds }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(rl.retryAfterSeconds),
          'RateLimit-Limit': String(rl.limit),
          'RateLimit-Remaining': String(rl.remaining),
          'RateLimit-Reset': String(rl.retryAfterSeconds),
        },
      },
    )
  }

  return {
    userId: tokenDoc.userId,
    tokenId: tokenDoc._id as string,
    stackId: tokenDoc.stackId,
  }
}

/** The header pair the TanStack proxy uses to hand Convex the real caller. */
const CLIENT_IP_HEADER = 'x-aistack-client-ip'
const PROXY_AUTH_HEADER = 'x-aistack-proxy-auth'

/**
 * The rightmost X-Forwarded-For hop.
 *
 * A deliberate duplicate of `ipFromForwardedFor` in
 * `src/routes/api.stacks.$slug.tsx`: Convex functions cannot import from `src`,
 * and this is four lines. Same precondition - the rightmost hop is the real
 * address only because Coolify's Traefik APPENDS it and does not trust a
 * client-supplied header.
 */
function rightmostForwardedHop(xff: string | null): string | null {
  if (!xff) return null
  const hops = xff.split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]?.trim()
    if (hop) return hop
  }
  return null
}

/**
 * Who to charge for an unauthenticated `authStart`, and how hard (#52).
 *
 * The proxy destroys the client address - it forwards only `Authorization` and
 * `Content-Type` - so Convex is handed it in a custom header AUTHENTICATED BY A
 * SHARED SECRET. Without the secret the header is ignored completely, so a
 * caller hitting `.convex.site` directly cannot claim to be any address it
 * likes.
 *
 * THE FALLBACK MATTERS MORE THAN THE HAPPY PATH. With no secret configured,
 * every proxied login on earth lands in ONE bucket, so it takes a HIGH cap and
 * a SEPARATE key namespace. At 60/min a missing env var would break login for
 * everybody at once - a misconfiguration must degrade, not lock out.
 *
 * The secret is compared as DIGESTS. A plain `===` on strings short-circuits at
 * the first differing byte; comparing SHA-256 output leaks only digest
 * prefixes, which say nothing about the secret.
 */
async function authStartBudget(
  request: Request,
): Promise<{ key: string; limit: number; trusted: boolean }> {
  const secret = process.env.CLI_PROXY_SECRET
  const presented = request.headers.get(PROXY_AUTH_HEADER)
  const claimed = request.headers.get(CLIENT_IP_HEADER)?.trim()

  if (secret && presented && claimed) {
    const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(secret)])
    if (a === b) {
      return { key: `cli-auth-ip:${claimed}`, limit: DEFAULT_MAX_REQUESTS, trusted: true }
    }
  }

  const hop = rightmostForwardedHop(request.headers.get('x-forwarded-for'))
  return {
    key: `cli-auth-hop:${hop ?? 'unknown'}`,
    limit: SHARED_BUCKET_MAX_REQUESTS,
    trusted: false,
  }
}

/**
 * POST /api/cli/auth/start - open a device-code session.
 *
 * The body is OPTIONAL and carries `machineName`, the CLI's proposal for what
 * to call this machine (#49). `machineNameReadOnly` marks an explicit
 * `aistack login --label` value. Automatic hostname proposals stay editable.
 *
 * A name that fails the display bound is DROPPED, not rejected. Refusing the
 * whole login because a hostname carries a control character would break
 * authentication over a cosmetic field, and the user can type a name on the
 * approval page regardless.
 */
export const authStart = httpAction(async (ctx, request) => {
  // The abuse target on this whole surface (#36): unauthenticated, one
  // `cliSessions` row per call. The limit bounds the rate; the hourly cleanup
  // cron bounds the total.
  const budget = await authStartBudget(request)
  const rl = await ctx.runMutation(internal.rateLimit.checkRateLimit, {
    key: budget.key,
    limit: budget.limit,
  })
  if (!rl.allowed) {
    return new Response(
      JSON.stringify({ error: 'Too many login attempts. Try again in a minute.' }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(rl.retryAfterSeconds),
          'RateLimit-Limit': String(rl.limit),
          'RateLimit-Remaining': String(rl.remaining),
          'RateLimit-Reset': String(rl.retryAfterSeconds),
        },
      },
    )
  }

  const userCode = generateUserCode()
  const secretId = crypto.randomUUID()
  const now = Date.now()

  let machineName: string | undefined
  let machineNameReadOnly: boolean | undefined
  let cliVersion: string | undefined
  let destinationRequired: boolean | undefined
  try {
    const body = (await request.json()) as {
      machineName?: unknown
      machineNameReadOnly?: unknown
      cliVersion?: unknown
      destinationRequired?: unknown
    }
    if (typeof body?.machineName === 'string') {
      const trimmed = body.machineName.trim()
      if (isDisplaySafeName(trimmed)) {
        machineName = trimmed
        if (body.machineNameReadOnly === true) machineNameReadOnly = true
      }
    }
    // Carried to the token exchange, where `cli_login_completed` reports it
    // (#77). Bounded and dropped when malformed, like the name above: a version
    // string must never be able to fail a login.
    if (typeof body?.cliVersion === 'string') {
      const trimmed = body.cliVersion.trim()
      if (trimmed.length > 0 && trimmed.length <= 32) cliVersion = trimmed
    }
    if (body?.destinationRequired === true) destinationRequired = true
  } catch {
    // No body, or not JSON - an older CLI. Proceed nameless.
  }

  let replacesTokenId: Id<'cliTokens'> | undefined
  const authHeader = request.headers.get('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const existing = await resolveToken(ctx as any, authHeader.slice(7))
    if (existing) replacesTokenId = existing._id as Id<'cliTokens'>
  }

  await ctx.runMutation(internal.cliSessions.createSession, {
    userCode,
    secretId,
    status: 'pending',
    machineName,
    machineNameReadOnly,
    cliVersion,
    replacesTokenId,
    destinationRequired,
    createdAt: now,
    expiresAt: now + 15 * 60 * 1000,
  })

  const appUrl = getAppUrl()
  return jsonResponse({
    secretId,
    userCode,
    authUrl: `${appUrl}/cli/auth?code=${userCode}`,
  })
})

export const authPoll = httpAction(async (ctx, request) => {
  const url = new URL(request.url)
  const secretId = url.searchParams.get('secretId')
  if (!secretId) {
    return jsonResponse({ error: 'Missing secretId parameter' }, 400)
  }

  const session = await ctx.runQuery(internal.cliSessions.getBySecretId, { secretId })

  if (!session || session.expiresAt <= Date.now()) {
    return jsonResponse({ status: 'expired' })
  }

  if (session.status === 'pending') {
    return jsonResponse({ status: 'pending' })
  }

  if (session.status === 'approved' && session.userId) {
    const token = generateToken()
    const now = Date.now()

    const result = await ctx.runMutation(internal.cliSessions.issueTokenAndDeleteSession, {
      sessionId: session._id,
      // The DIGEST is all the mutation gets (#52). The raw token was generated
      // three lines up and is returned from here, so the plaintext lives in
      // this action's memory and nowhere else on the server.
      tokenHash: await sha256Hex(token),
      userId: session.userId,
      createdAt: now,
      expiresAt: now + 90 * 24 * 60 * 60 * 1000,
      lastUsedAt: now,
    })

    if (!result) {
      return jsonResponse({ status: 'expired' })
    }

    return jsonResponse({
      status: 'approved',
      token,
      userId: session.userId,
    })
  }

  return jsonResponse({ status: 'expired' })
})

/**
 * Drop wire fields the resource contract no longer has (#213).
 *
 * `scope` is the one: resources became stack-only in June 2026 and the field
 * has been ignored ever since, but `ResourceInput` kept tolerating it so that
 * installed CLIs would still publish. Tolerance belongs here rather than in the
 * validator - a validator lists the contract, and a field listed there reads as
 * part of it. Stripping at the edge retires the field from the contract without
 * breaking a single installed client.
 */
export function stripRetiredResourceFields(item: unknown): unknown {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return item
  }
  const { scope: _retired, ...rest } = item as Record<string, unknown>
  return rest
}

export const stackCollect = httpAction(async (ctx, request) => {
  const authResult = await validateBearerToken(ctx as any, request, 'collect')
  if (authResult instanceof Response) return authResult
  const { userId, tokenId, stackId: tokenStackId } = authResult

  let body: { resources: any[] }
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }

  if (!body.resources) {
    return jsonResponse({ error: 'Missing required field: resources' }, 400)
  }

  const creator = await ctx.runQuery(internal.httpCliHelpers.getCreatorByUserId, { userId })
  if (!creator) {
    return jsonResponse({ error: 'Creator profile not found' }, 404)
  }

  // The token's bound stack (#33 decision 7) replaces the old
  // `getFirstStackByCreator` guess, which silently picked whichever stack the
  // by_creatorId index happened to return first - fine while one-stack-per-
  // creator was assumed, wrong the moment a second stack exists.
  if (!tokenStackId) {
    return jsonResponse(
      {
        error:
          'This machine is not linked to a stack. Run `npx @use-aistack/cli@latest login` again to pick one.',
      },
      409,
    )
  }

  const result = await ctx.runMutation(internal.httpCliHelpers.upsertStackResources, {
    creatorId: creator._id,
    stackId: tokenStackId,
    resources: body.resources.map(stripRetiredResourceFields) as any,
  })

  if (!result) return jsonResponse({ error: 'Linked stack no longer exists. Run login again.' }, 409)

  const now = Date.now()
  await ctx.runMutation(internal.cliTokens.refreshToken, {
    id: tokenId as Id<'cliTokens'>,
    lastUsedAt: now,
    expiresAt: now + 90 * 24 * 60 * 60 * 1000,
  })

  const appUrl = getAppUrl()
  return jsonResponse({
    slug: result.slug,
    shortId: result.shortId,
    url: `${appUrl}/stacks/${result.slug}`,
  })
})

/** The shape a client with no resolvable stack gets: every category, no names. */
const EMPTY_OPT_INS = {
  builtinTools: [],
  machines: [],
  mcpServers: [],
  skills: [],
  subagents: [],
  slashCommands: [],
}

/**
 * Read the auto-sync half of a sync body.
 *
 * A malformed value is DROPPED, not rejected. Refusing the whole sync because a
 * telemetry field is the wrong shape would cost the owner the one thing they
 * approved, over a field nothing user-facing reads.
 */
function parseAutoSync(
  raw: unknown,
): { enabled: boolean; frequencyHours: number } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as { enabled?: unknown; frequencyHours?: unknown }
  if (typeof value.enabled !== 'boolean') return undefined
  if (typeof value.frequencyHours !== 'number') return undefined
  if (!Number.isFinite(value.frequencyHours)) return undefined
  return { enabled: value.enabled, frequencyHours: value.frequencyHours }
}

/**
 * Read how the sync fired (#102).
 *
 * ONE UNKNOWN VALUE READS AS MANUAL, exactly like an absent field. A stamp that
 * says "a machine published on its own" is a claim the web switch renders, so
 * anything the server cannot name must not make it - and the sync itself is
 * never refused over the field, for the same reason `parseAutoSync` drops
 * rather than rejects.
 */
function parseTrigger(raw: unknown): 'manual' | 'auto' | undefined {
  return raw === 'manual' || raw === 'auto' ? raw : undefined
}

/**
 * Read the publishing CLI's own version (#213).
 *
 * Dropped rather than rejected, like `parseAutoSync`: it answers an operational
 * question about the fleet, and refusing an approved sync over a malformed
 * version string would trade the measurement for the metadata. Bounded to the
 * same 32 characters the login route uses, so one field has one bound.
 */
/**
 * The workflow section, only when it is the daily wire (#285).
 *
 * A CLI from before the daily rows sends one 30-day section under the same
 * key. The closed validator would refuse it, and with it the whole publish,
 * payloads included. "Old clients keep working and publish no workflow
 * section" (spec, "The wire"), so a section without `days` is dropped here
 * rather than sent on. A daily section still goes to the validator untouched.
 */
export function dailyWorkflowOrUndefined(workflow: unknown): unknown {
  if (typeof workflow !== 'object' || workflow === null) return undefined
  return Array.isArray((workflow as { days?: unknown }).days)
    ? workflow
    : undefined
}

/**
 * The per-day wire (#307), only when it has the day shape. A body that names
 * `measuredDays` but not as an object holding a `days` array is the client's
 * fault, and the publish is refused with 400 before the mutation runs; the
 * blocks themselves go to the closed `MeasuredDayWire` validator untouched.
 */
export function parseMeasuredDays(
  raw: unknown
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'measuredDays must be an object' }
  }
  const wire = raw as { aggregateVersion?: unknown; days?: unknown }
  if (typeof wire.aggregateVersion !== 'string') {
    return { ok: false, error: 'measuredDays.aggregateVersion must be a string' }
  }
  if (!Array.isArray(wire.days)) {
    return { ok: false, error: 'measuredDays.days must be an array' }
  }
  return { ok: true, value: raw }
}

function parseCliVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= 32 ? trimmed : undefined
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const writeRateLimited = (error: unknown) => /too many writes per second/i.test(String(error))

async function withWriteBackoff<T>(run: () => Promise<T>): Promise<T> {
  for (const delay of [1_100, 2_200, 4_400]) {
    try {
      return await run()
    } catch (error) {
      if (!writeRateLimited(error)) throw error
      await pause(delay)
    }
  }
  return await run()
}

/**
 * Keep historical backfills inside each mutation's one-second CPU budget.
 * Validate all input first, then persist independently replaceable days, then
 * commit the inventory and single completion event. The manifest resumes a
 * request interrupted between batches. No CLI protocol change is required.
 */
export async function publishMeasuredSync(
  ctx: Pick<TokenLookupCtx, 'runMutation'>,
  args: Infer<typeof PublishForTokenArgs>,
) {
  const wire = args.measuredDays
  if (wire) checkMeasuredDayDates(wire.days)
  const batches: NonNullable<typeof wire>['days'][] = []
  let batch: NonNullable<typeof wire>['days'] = []
  let bytes = 0
  const encoder = new TextEncoder()
  for (const day of wire?.days ?? []) {
    const size = encoder.encode(JSON.stringify(day)).length
    if (batch.length && (batch.length >= (wireRetainsEvidence(wire) ? 4 : 20) || bytes + size > MEASURED_DAY_BATCH_BYTES)) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(day)
    bytes += size
  }
  if (batch.length) batches.push(batch)
  if (batches.length <= 1 && !args.upload) {
    return await ctx.runMutation(internal.measured.publishForToken, args)
  }

  const batchCount = batches.length
  const mutate = (input: Infer<typeof PublishForTokenArgs>) =>
    ctx.runMutation(internal.measured.publishForToken, input)
  // Validate every batch before writing any in this request.
  for (const [index, days] of (batches.length ? batches : [[]]).entries()) {
    await withWriteBackoff(() => mutate({
      ...args, phase: 'validate', batchCount, batch: index,
      measuredDays: wire ? { ...wire, days } : undefined,
      workflow: index === 0 ? args.workflow : undefined,
    }))
  }
  for (const [index, days] of batches.entries()) {
    const result = await withWriteBackoff(() => mutate({
      ...args, phase: 'days', batch: index, batchCount,
      measuredDays: wire ? { ...wire, days } : undefined,
      workflow: undefined,
    }))
    // Leave room under the 4 MiB/s deployment limit for document overhead,
    // concurrent activity, and sidecars enlarged by a partial merge.
    const writeBytes = result.writeBytes ?? 0
    if (writeBytes > 0 && (batchCount > 1 || args.upload?.parts !== 1)) {
      await pause(Math.ceil(writeBytes * 1000 / (2 * 1024 * 1024)))
    }
  }
  return await withWriteBackoff(() => mutate({
    ...args,
    batchCount,
    phase: args.upload && args.upload.part < args.upload.parts - 1 ? 'checkpoint' : undefined,
    measuredDays: wire ? { ...wire, days: [] } : undefined,
    workflow: wire ? undefined : args.workflow,
  }))
}

/**
 * POST /api/cli/sync - publish one approved measured-layer snapshot.
 *
 * Wayfinder ticket #38 (map #29). The destination is the stack bound to the
 * BEARER TOKEN, never anything in the body: a payload that could name its own
 * target would undo #33 decision 7 and make the approve gate unable to say
 * truthfully where the data is going.
 *
 * The payload is validated against the closed `MeasuredPayload` validator in
 * the mutation. A validation failure is the client's fault, so it surfaces as
 * 400 with the reason rather than an opaque 500.
 */
export const syncPublish = httpAction(async (ctx, request) => {
  const authResult = await validateBearerToken(ctx as any, request, 'sync')
  if (authResult instanceof Response) return authResult
  const { tokenId } = authResult

  let body: {
    payload?: unknown
    payloads?: unknown
    keptPrivate?: unknown
    autoSync?: unknown
    trigger?: unknown
    workflow?: unknown
    measuredDays?: unknown
    cliVersion?: unknown
    upload?: unknown
  }
  let raw: string
  let bytes = 0
  try {
    const reader = request.body?.getReader()
    const decoder = new TextDecoder()
    raw = ''
    if (reader) {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        bytes += chunk.value.byteLength
        if (bytes > 16 * 1024 * 1024) {
          void reader.cancel().catch(() => undefined)
          return jsonResponse({ error: 'Sync request exceeds 16 MiB. Update the CLI and run sync again to upload it in parts.' }, 413)
        }
        raw += decoder.decode(chunk.value, { stream: true })
      }
      raw += decoder.decode()
    }
    body = JSON.parse(raw)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }
  const measuredDays = parseMeasuredDays(body.measuredDays)
  if (!measuredDays.ok) return jsonResponse({ error: measuredDays.error }, 400)
  // `payloads` is the batch a #67 client sends - one per detected harness.
  // The old single `payload` stays accepted for installed CLIs until a wire
  // bump retires it, the way `scope` was retired in #213: strip it at this
  // edge, and leave the contract saying only what it means.
  if (!body.payload && !(Array.isArray(body.payloads) && body.payloads.length > 0)) {
    return jsonResponse({ error: 'Missing required field: payloads' }, 400)
  }

  let result: {
    receivedAt: number
    stackSlug: string
    keptPrivate: { stored: number; machineStored: number; refused: boolean }
  }
  try {
    let upload: Infer<typeof PublishForTokenArgs>['upload']
    if (body.upload !== undefined) {
      const part = body.upload as { id?: unknown; part?: unknown; parts?: unknown } | null
      if (
        typeof part?.id !== 'string' || !/^[a-f0-9]{64}$/.test(part.id) ||
        typeof part.part !== 'number' || !Number.isInteger(part.part) ||
        typeof part.parts !== 'number' || !Number.isInteger(part.parts) ||
        part.parts < 2 || part.parts > 400 || part.part < 0 || part.part >= part.parts
      ) {
        throw new Error('Invalid sync upload part')
      }
      if (bytes > SYNC_UPLOAD_PART_BYTES) {
        throw new Error('Sync upload part exceeds 8 MiB')
      }
      const wire = measuredDays.value as Infer<typeof PublishForTokenArgs>['measuredDays']
      if (!wire?.days.length) throw new Error('Sync upload part must carry measured days')
      checkMeasuredDayDates(wire.days)
      if (wire.days.some((day, index) => index > 0 && wire.days[index - 1].date >= day.date)) {
        throw new Error('Sync upload part must list dates in order')
      }
      const { upload: _upload, measuredDays: _measuredDays, ...metadata } = body
      upload = {
        id: part.id, part: part.part, parts: part.parts,
        digest: await sha256Hex(raw),
        metadataDigest: await sha256Hex(JSON.stringify({ ...metadata, measuredDays: { ...wire, days: [] } })),
        dayCount: wire.days.length,
        from: wire.days[0].date,
        to: wire.days[wire.days.length - 1].date,
      }
    }
    if (!upload) {
      const digest = await sha256Hex(raw)
      upload = {
        id: digest, part: 0, parts: 1, digest, metadataDigest: digest,
        dayCount: 0, from: '', to: '',
      }
    }
    result = await publishMeasuredSync(ctx, {
      tokenId: tokenId as Id<'cliTokens'>,
      expectedStackId: authResult.stackId,
      upload,
      payload: body.payload as any,
      payloads: body.payloads as any,
      keptPrivate: body.keptPrivate as any,
      // Additive and optional (#77): an installed CLI sends nothing here and
      // keeps working, which reads as "this machine has never told us".
      autoSync: parseAutoSync(body.autoSync),
      // Additive and optional (#102): a 0.6.x CLI sends nothing and its syncs
      // read as manual, which is what keeps the switch honest until #103 ships.
      trigger: parseTrigger(body.trigger),
      // Additive and optional (#213). A daily section (#285) is NOT parsed
      // here: it goes to the closed `WorkflowWire` validator in the mutation,
      // exactly like the payloads, and a malformed section is the client's
      // fault and surfaces as a 400. The one thing dropped is a section from
      // before the daily rows, which an installed CLI still sends and which
      // must not take the measurement down with it.
      workflow: dailyWorkflowOrUndefined(body.workflow) as any,
      // The per-day wire (#307). Shape-checked above, bounded in the mutation.
      measuredDays: measuredDays.value as any,
      // Additive and optional (#213), bounded the same way the login route
      // bounds it.
      cliVersion: parseCliVersion(body.cliVersion),
    })
  } catch (err) {
    if (isMissingCliToken(err)) return invalidTokenResponse()
    const message = err instanceof Error ? err.message : String(err)
    // Not-linked, no-longer-authorized and auto-sync-off are all actionable by
    // the user, and all mean "do not retry this payload as-is". The third is
    // the server-side half of the web revoke (#102).
    if (writeRateLimited(err)) {
      return Response.json({ error: 'The write rate is temporarily saturated. Retry this upload part.' }, {
        status: 503, headers: { 'Retry-After': '2' },
      })
    }
    const status = /not linked|no longer|auto-sync is off/i.test(message) ? 409 : 400
    return jsonResponse({ error: message }, status)
  }

  const now = Date.now()
  await ctx.runMutation(internal.cliTokens.refreshToken, {
    id: tokenId as Id<'cliTokens'>,
    lastUsedAt: now,
    expiresAt: now + 90 * 24 * 60 * 60 * 1000,
  })

  const appUrl = getAppUrl()
  return jsonResponse({
    receivedAt: result.receivedAt,
    stackSlug: result.stackSlug,
    url: `${appUrl}/stacks/${result.stackSlug}`,
    // Reported rather than assumed: a client whose config fetch was stale needs
    // to know its staged names went nowhere, and the owner needs the switch to
    // be observably in force.
    keptPrivate: result.keptPrivate,
  })
})

/**
 * GET /api/cli/sync-manifest - the days the server holds for this machine
 * (#307, ADR-0010). The CLI hashes its own days the same way and publishes
 * only the dates missing here or hashing differently. Needs `sync`, because
 * the answer names dates a machine published and nothing else may read it.
 */
export const syncManifest = httpAction(async (ctx, request) => {
  const authResult = await validateBearerToken(ctx as any, request, 'sync')
  if (authResult instanceof Response) return authResult
  const { tokenId, stackId } = authResult
  try {
    let cursor: string | null = null
    const now = Date.now()
    const from = new Date(now - (MEASURED_DAYS_RETENTION - 1) * 86_400_000).toISOString().slice(0, 10)
    const to = new Date(now).toISOString().slice(0, 10)
    const days: { date: string; fingerprint: string }[] = []
    for (;;) {
      const manifest: {
        days: { date: string; fingerprint: string }[]
        nextCursor?: string
        retentionDays: number
        aggregateVersion: string
      } = await ctx.runQuery(internal.measured.getDayManifestForToken, {
        tokenId: tokenId as Id<'cliTokens'>,
        expectedStackId: stackId,
        cursor,
        from,
        to,
      })
      days.push(...manifest.days)
      if (!manifest.nextCursor) {
        return jsonResponse({
          retentionDays: manifest.retentionDays,
          aggregateVersion: manifest.aggregateVersion,
          multipartUpload: true,
          syncReplay: true,
          days,
        })
      }
      cursor = manifest.nextCursor
    }
  } catch (err) {
    if (isMissingCliToken(err)) return invalidTokenResponse()
    const message = err instanceof Error ? err.message : String(err)
    const status = /not linked|no longer/i.test(message) ? 409 : 400
    return jsonResponse({ error: message }, status)
  }
})

/**
 * GET /api/cli/sync-config - the client's pre-send fetch (#33 decision 4).
 *
 * The allowlist half is genuinely public: filtering is fail-closed and must run
 * before the send, so a client that cannot authenticate still needs it.
 *
 * `publishCost` is a STACK-level preference, and an unauthenticated caller has
 * not said which stack it means - so the bearer is OPTIONAL here rather than
 * required. With a valid token the response carries the bound stack's
 * preference and name (the gate needs the name to say where the data is going);
 * without one it fails closed to `publishCost: false`, matching the client's
 * bundled default. This is the one place #38's "public, unauthenticated" wording
 * could not be taken literally without making the toggle unresolvable.
 *
 * `optIns` (#42 decision 2, built in #44) is stack-scoped for the same reason
 * and fails closed the same way: no bearer, no ticked names, so every
 * user-chosen name reverts to kept-private. Losing the network publishes LESS.
 */
export const syncConfig = httpAction(async (ctx, request) => {
  const config = await ctx.runQuery(internal.measured.getPublicSyncConfigInternal, {})
  const anonymous = {
    ...config,
    publishCost: false,
    // Fails closed with the rest of the stack-level half (#48): with no bearer
    // there is no stack to ask, and the direction that transmits LESS is off.
    reviewKeptPrivate: false,
    // And again for the workflow section (#213). The client's bundled default
    // matches, so an unreachable server publishes measurement and no workflow.
    publishWorkflow: false,
    optIns: EMPTY_OPT_INS,
    stack: null,
    // Fails closed too (#102): with no stack in hand there is no permission to
    // publish on a timer, and `sync --auto` reads that as "do not publish".
    autoSync: null,
  }

  const authHeader = request.headers.get('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return jsonResponse(anonymous)
  }

  const tokenDoc = await resolveToken(ctx as any, authHeader.slice(7))
  if (!tokenDoc?.stackId) {
    return jsonResponse(anonymous)
  }
  // NO 401 AND NO 403 ON THIS ROUTE, ever (#52). A token without `sync` gets
  // the anonymous fail-closed body, because refusing it outright would break
  // the pre-send filter for exactly the tokens we most want filtered - and a
  // client that cannot fetch the allowlist publishes nothing it should have
  // held back only if the filter is fail-closed on its own, which it is, but
  // only because it still HAS a list.
  if (!tokenDoc.scopes.includes('sync')) {
    return jsonResponse(anonymous)
  }

  const stackConfig = await ctx.runQuery(internal.measured.getSyncConfigForStack, {
    stackId: tokenDoc.stackId,
  })
  if (!stackConfig) return jsonResponse(anonymous)
  return jsonResponse({
    ...config,
    publishCost: stackConfig.publishCost,
    reviewKeptPrivate: stackConfig.reviewKeptPrivate,
    publishWorkflow: stackConfig.publishWorkflow,
    optIns: stackConfig.optIns,
    stack: { name: stackConfig.stackName, slug: stackConfig.stackSlug },
    // What gates `sync --auto` (#103). Null means the stack has never had a
    // flag, which is the one state a local opt-in may still seed.
    autoSync: stackConfig.autoSync,
  })
})

/**
 * POST /api/cli/auto-sync - a machine sets the permission on its bound stack.
 *
 * Wayfinder ticket #102 (map #76), from #100 decision 2. The destination is the
 * stack bound to the BEARER, never anything in the body - the same rule the
 * publish route follows, and for the same reason.
 *
 * A MALFORMED BODY IS REFUSED HERE, unlike the telemetry fields on a sync. This
 * route changes a standing permission, so a value the server cannot read must
 * not be guessed at: "off" and "on every hour" are both wrong answers to an
 * unreadable one. A sync drops such a field instead, because there the cost of
 * refusing is the measurement the owner already approved.
 */
export const autoSyncSet = httpAction(async (ctx, request) => {
  const authResult = await validateBearerToken(ctx as any, request, 'sync')
  if (authResult instanceof Response) return authResult
  const { tokenId } = authResult

  let body: { enabled?: unknown; frequencyHours?: unknown }
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }
  if (typeof body.enabled !== 'boolean') {
    return jsonResponse({ error: 'Missing required field: enabled' }, 400)
  }
  if (
    body.frequencyHours !== undefined &&
    (typeof body.frequencyHours !== 'number' || !Number.isFinite(body.frequencyHours))
  ) {
    return jsonResponse({ error: 'frequencyHours must be a number' }, 400)
  }

  try {
    const result = await ctx.runMutation(internal.autoSync.setForToken, {
      tokenId: tokenId as Id<'cliTokens'>,
      enabled: body.enabled,
      frequencyHours: body.frequencyHours,
    })
    return jsonResponse(result)
  } catch (err) {
    if (isMissingCliToken(err)) return invalidTokenResponse()
    const message = err instanceof Error ? err.message : String(err)
    const status = /not linked|no longer/i.test(message) ? 409 : 400
    return jsonResponse({ error: message }, status)
  }
})

export const stackGet = httpAction(async (ctx, request) => {
  const authResult = await validateBearerToken(ctx as any, request, 'collect')
  if (authResult instanceof Response) return authResult
  const { userId, stackId } = authResult

  const creator = await ctx.runQuery(internal.httpCliHelpers.getCreatorByUserId, { userId })
  if (!creator) {
    return jsonResponse({ error: 'Creator profile not found' }, 404)
  }

  const stack = await ctx.runQuery(internal.httpCliHelpers.getStackWithResourcesByCreator, {
    creatorId: creator._id,
    stackId,
  })
  if (!stack) {
    if (stackId) return jsonResponse({ error: 'Linked stack no longer available. Run login again.' }, 409)
    return jsonResponse({ error: 'No stack found. Create a stack on aistack.to first.' }, 404)
  }

  return jsonResponse(stack)
})
