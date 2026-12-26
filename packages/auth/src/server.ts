import { AsyncLocalStorage } from 'node:async_hooks'
import { betterAuth } from 'better-auth'
import { createAuthMiddleware } from 'better-auth/api'
import { magicLink } from 'better-auth/plugins'
import { nextCookies } from 'better-auth/next-js'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { PRODUCT_NAME } from '@beaconhs/safeops-brand'
import { tenants, tenantUsers } from '@beaconhs/db/schema'
import {
  DEFAULT_LOCALE,
  localeFromAcceptLanguage,
  parseAppLocale,
  resolveLocale,
  type AppLocale,
} from '@beaconhs/i18n'
import { createSystemTranslator } from '@beaconhs/i18n/messages'
import {
  acceptInviteAfterMagicLink,
  inviteGrantFromCallbackURL,
  verifyInviteGrant,
} from './invites'
import { verifyLegacyOrCurrentPassword } from './legacy-password'

export type AuthEmailContext = {
  tenantId: string
  userId?: string
}

const authEmailContext = new AsyncLocalStorage<AuthEmailContext>()
const SIGN_IN_LINK_TTL_SECONDS = 15 * 60
// Mirrors apps/web/src/i18n/public-locale-cookie.ts; packages/auth cannot import from apps/web.
const PUBLIC_LOCALE_COOKIE = 'safeops-locale'
let authPool: Pool | undefined

function localeFromRequest(request?: Request | null): AppLocale {
  if (!request) return DEFAULT_LOCALE
  const cookies = request.headers?.get('cookie')
  if (cookies) {
    for (const entry of cookies.split(';')) {
      const [name, ...value] = entry.trim().split('=')
      if (name === PUBLIC_LOCALE_COOKIE) {
        let raw = value.join('=')
        try {
          raw = decodeURIComponent(raw)
        } catch {
          // a malformed cookie must not stop the email; fall through to Accept-Language
        }
        const parsed = parseAppLocale(raw)
        if (parsed) return parsed
      }
    }
  }
  return localeFromAcceptLanguage(request.headers?.get('accept-language'))
}

/** The recipient's membership locale, or null when they have no usable membership. */
async function membershipLocale(userId: string, tenantId?: string): Promise<AppLocale | null> {
  if (!authPool) return null
  try {
    const [row] = await drizzle(authPool)
      .select({
        localeOverride: tenantUsers.localeOverride,
        defaultLanguage: tenants.defaultLanguage,
        enabledLanguages: tenants.enabledLanguages,
      })
      .from(tenantUsers)
      .innerJoin(tenants, eq(tenants.id, tenantUsers.tenantId))
      .where(
        and(
          eq(tenantUsers.userId, userId),
          eq(tenantUsers.status, 'active'),
          tenantId ? eq(tenantUsers.tenantId, tenantId) : undefined,
        ),
      )
      .orderBy(asc(tenantUsers.createdAt))
      .limit(1)
    if (!row) return null
    return resolveLocale({
      defaultLocale: row.defaultLanguage,
      enabledLocales: row.enabledLanguages,
      userLocale: row.localeOverride,
    })
  } catch (error) {
    // Email delivery must not fail because a locale preference could not be read.
    console.warn('[auth] membership locale lookup failed; using the request locale', error)
    return null
  }
}

async function authEmailLocale(
  userId: string | undefined,
  request?: Request | null,
): Promise<AppLocale> {
  const context = authEmailContext.getStore()
  if (context?.tenantId && context.userId) {
    const locale = await membershipLocale(context.userId, context.tenantId)
    if (locale) return locale
  }
  const candidate = context?.userId ?? userId
  if (candidate) {
    const locale = await membershipLocale(candidate)
    if (locale) return locale
  }
  return localeFromRequest(request)
}

function invitationExpiry(callbackURL: unknown, baseURL: string): Date | null {
  const context = authEmailContext.getStore()
  if (!context?.userId) return null
  const grant = inviteGrantFromCallbackURL(callbackURL, baseURL)
  if (!grant) return null
  const verified = verifyInviteGrant(grant)
  if (
    !verified.ok ||
    verified.payload.tenantId !== context.tenantId ||
    verified.payload.userId !== context.userId
  ) {
    return null
  }
  return new Date(verified.payload.expiresAt)
}

/**
 * Attribute an auth email to the tenant action that requested it.
 *
 * Better Auth invokes its mail callback inside the API call but does not pass
 * application tenant context to that callback. Async-local state keeps the
 * attribution request-scoped without trusting spoofable browser headers or
 * mutating the process-wide auth singleton.
 */
export function withAuthEmailContext<T>(
  context: AuthEmailContext,
  operation: () => Promise<T>,
): Promise<T> {
  return authEmailContext.run(context, operation)
}

function createAuth() {
  // Its own login: sessions, credentials and tokens are closed to the app role.
  const databaseUrl = process.env.AUTH_DATABASE_URL
  if (!databaseUrl) {
    throw new Error('[auth] AUTH_DATABASE_URL is required.')
  }

  const baseURL = process.env.BETTER_AUTH_URL ?? 'http://localhost:3000'

  // BETTER_AUTH_SECRET signs sessions AND seals stored provider API keys.
  // Runtime initialization fails closed without it; a Next build merely
  // imports this module and therefore never needs access to runtime secrets.
  const envSecret = process.env.BETTER_AUTH_SECRET
  if (!envSecret && process.env.NODE_ENV !== 'test') {
    throw new Error('[auth] BETTER_AUTH_SECRET must be set.')
  }
  if (envSecret && process.env.NODE_ENV === 'production' && envSecret.length < 32) {
    throw new Error('[auth] BETTER_AUTH_SECRET must contain at least 32 characters in production.')
  }
  const secret = envSecret || 'test-only-secret'

  authPool = new Pool({ connectionString: databaseUrl })
  return betterAuth({
    database: authPool,
    baseURL,
    secret,
    emailAndPassword: {
      enabled: true,
      // BeaconHS is invite-only. Accounts are created by tenant/platform admins;
      // password sign-in and self-service resets remain available afterward.
      disableSignUp: true,
      requireEmailVerification: false,
      // A reset is how someone takes their account back, so it signs out every
      // device. A browser may keep a cached session until `cookieCache` expires.
      revokeSessionsOnPasswordReset: true,
      minPasswordLength: 8,
      autoSignIn: true,
      password: {
        // Accept the bcrypt hashes carried over from the legacy BeaconHS as well
        // as Better-Auth's own scrypt hashes, so migrated users sign in with the
        // password they already have. `hash` is intentionally left at the
        // default: nothing new is ever written as bcrypt.
        verify: verifyLegacyOrCurrentPassword,
      },
      // Self-service password reset. `url` already points at the API callback
      // (`/api/auth/reset-password/<token>?callbackURL=/reset-password`), which
      // validates the token and forwards the user to our /reset-password page.
      sendResetPassword: async ({ user, url }, request) => {
        const t = createSystemTranslator(await authEmailLocale(user.id, request))
        const subject = t('Reset your {value0} password', { value0: PRODUCT_NAME })
        const intro = t('A password reset was requested for your {value0} account.', {
          value0: PRODUCT_NAME,
        })
        const action = t('Set a new password')
        const expiry = t(
          "This link expires in 1 hour. If you didn't request it, ignore this email — your password won't change.",
        )
        const text = `${intro}\n\n${action}:\n\n${url}\n\n${expiry}`
        const html = `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(action)}</a></p><p>${escapeHtml(expiry)}</p>`
        await sendAuthEmail({
          to: user.email,
          subject,
          html,
          text,
          label: 'password-reset',
          userId: user.id,
        })
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: true, maxAge: 60 * 5 },
    },
    // Reset tokens live in the identifier. Rows written before this stay readable.
    verification: { storeIdentifier: 'hashed' },
    databaseHooks: {
      verification: {
        create: {
          before: async (verification, ctx) => {
            if (ctx?.path !== '/sign-in/magic-link') return
            const expiresAt = invitationExpiry(ctx.body?.callbackURL, baseURL)
            if (expiresAt) return { data: { ...verification, expiresAt } }
          },
        },
      },
    },
    plugins: [
      magicLink({
        disableSignUp: true,
        expiresIn: SIGN_IN_LINK_TTL_SECONDS,
        storeToken: 'hashed',
        sendMagicLink: async ({ email, url, metadata }, ctx) => {
          const t = createSystemTranslator(
            await authEmailLocale(undefined, (ctx as { request?: Request } | undefined)?.request),
          )
          const invite = Boolean(
            invitationExpiry(new URL(url).searchParams.get('callbackURL'), baseURL),
          )
          const tenantName =
            typeof metadata?.tenantName === 'string' && metadata.tenantName.trim()
              ? metadata.tenantName.trim()
              : t('your organization')
          const subject = invite
            ? t("You're invited to {value0} in {value1}", {
                value0: tenantName,
                value1: PRODUCT_NAME,
              })
            : t('Sign in to {value0}', { value0: PRODUCT_NAME })
          const invited = t("You've been invited to join {value0} in {value1}.", {
            value0: tenantName,
            value1: PRODUCT_NAME,
          })
          const accept = t('Accept the invitation and sign in')
          const text = invite
            ? `${invited}\n\n${accept}:\n\n${url}\n\n${t("This one-time link expires in 7 days. If you weren't expecting this invitation, ignore this email.")}`
            : `${t('Click this link to sign in to {value0}:', { value0: PRODUCT_NAME })}\n\n${url}\n\n${t("This one-time link expires in 15 minutes. If you didn't request it, ignore this email.")}`
          const html = invite
            ? `<p>${escapeHtml(invited)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(accept)}</a></p><p>${escapeHtml(t('This one-time link expires in 7 days.'))}</p>`
            : `<p><a href="${escapeHtml(url)}">${escapeHtml(subject)}</a></p><p>${escapeHtml(t('This one-time link expires in 15 minutes.'))}</p>`
          await sendAuthEmail({
            to: email,
            subject,
            html,
            text,
            label: invite ? 'invite' : 'magic-link',
          })
        },
      }),
      nextCookies(),
    ],
    hooks: {
      // The cookie cache may answer a session read only. Other endpoints look the
      // session up, so a revoked one cannot act or have its cached copy re-signed.
      before: createAuthMiddleware(async (ctx) => {
        // `/account-info` already looks it up and rejects unknown query keys.
        if (ctx.path === '/get-session' || ctx.path === '/account-info') return
        return { context: { query: { ...ctx.query, disableCookieCache: true } } }
      }),
      after: async (rawCtx) => {
        const ctx = rawCtx as unknown as {
          path?: string
          query?: { callbackURL?: unknown }
          context: { newSession?: { user: { id: string } } | null }
        }
        // Invitation activation is deliberately coupled to successful one-time
        // magic-link verification. A password session, a generic sign-in link,
        // or a direct visit to /invite/accept can never perform this transition.
        if (ctx.path !== '/magic-link/verify') return {}
        const sessionUserId = ctx.context.newSession?.user.id
        if (!sessionUserId) return {}
        const callbackURL = ctx.query?.callbackURL
        const grant = inviteGrantFromCallbackURL(callbackURL, baseURL)
        if (!grant) return {}
        try {
          const state = await acceptInviteAfterMagicLink(grant, sessionUserId)
          if (state !== 'active') {
            console.warn(`[auth] invite acceptance was not completed (${state})`)
          }
        } catch (error) {
          // The auth token is already consumed at this point. Preserve the valid
          // session/callback so the user sees a truthful recovery screen instead
          // of a 500 with a spent link; no membership is activated on failure.
          console.error('[auth] invite acceptance failed', error)
        }
        // Better Auth's global after hook contract requires a result object.
        // Returning undefined makes its dispatcher dereference result.headers
        // after every session lookup, breaking authenticated route prefetches.
        return {}
      },
    },
    trustedOrigins: [baseURL],
  })
}

export type AuthInstance = ReturnType<typeof createAuth>

let auth: AuthInstance | undefined

/** Materialize the process-wide Better Auth singleton on first runtime use. */
export function getAuth(): AuthInstance {
  auth ??= createAuth()
  return auth
}

export type Session = Awaited<ReturnType<AuthInstance['api']['getSession']>>

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Shared sender for transactional auth emails (magic link, password reset).
// In production the email is durably enqueued on the shared job queue. The
// worker resolves the effective transport per send from the platform/tenant
// email config (Resend, SendGrid, Mailgun, Postmark, or SMTP), so no specific
// provider env var is required here. The direct-SMTP path below is strictly the
// local-dev path that delivers to Mailpit. Queue failures and local SMTP
// failures propagate; production provider acceptance happens later in the
// worker. Secret-bearing auth URLs are never written to application logs.
async function sendAuthEmail(args: {
  to: string
  subject: string
  html: string
  text: string
  label: string
  userId?: string
}) {
  const { to, subject, html, text, label, userId } = args
  if (process.env.NODE_ENV === 'production') {
    const { enqueueEmail } = await import('@beaconhs/jobs')
    const context = authEmailContext.getStore()
    const effectiveUserId = context?.userId ?? userId
    await enqueueEmail({
      to,
      subject,
      html,
      text,
      meta: {
        category: 'auth',
        ...(context?.tenantId ? { tenantId: context.tenantId } : {}),
        ...(effectiveUserId ? { userId: effectiveUserId } : {}),
      },
    })
    return
  }
  if (process.env.NODE_ENV !== 'development') {
    throw new Error('[auth] Direct SMTP delivery is available only in local development.')
  }
  await sendViaSmtp({ to, subject, html, text })
  console.log(`[auth] ${label} accepted by the local SMTP server for ${to}`)
}

// Local Mailpit uses the same tested SMTP transport as production providers so
// multiline replies, fragmented packets, timeouts, MIME encoding and dot
// stuffing are handled by Nodemailer rather than a bespoke protocol client.
async function sendViaSmtp(args: {
  to: string | string[]
  subject: string
  html: string
  text: string
}) {
  const { sendVia } = await import('@beaconhs/emails')
  const host = process.env.SMTP_HOST ?? 'localhost'
  const port = Number(process.env.SMTP_PORT ?? 1025)
  const from = process.env.SMTP_FROM ?? `${PRODUCT_NAME} <noreply@safeops.local>`
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('[auth] SMTP_PORT must be a whole number from 1 to 65535.')
  }
  await sendVia(
    { provider: 'smtp', mode: 'local-dev', host, port, secure: false, from },
    { to: args.to, subject: args.subject, html: args.html, text: args.text },
  )
}
