import type { NextAuthOptions } from "next-auth"
import CredentialsProvider from "next-auth/providers/credentials"
import bcrypt from "bcryptjs"
import { createHash, randomBytes } from "crypto"
import { db } from "@/lib/db"
import {
  isTwoFactorLocked,
  recordTwoFactorFailure,
  clearTwoFactorAttempts,
  verifySecondFactor,
} from "@/lib/two-factor"

const DEV_SECRET = "friendconnect-dev-secret-change-in-production"

/**
 * Resolve the NextAuth signing secret.
 *
 * Refusing to boot in production without a real secret is deliberate: the
 * well-known dev fallback is in the repository, so falling back to it in
 * production would let anyone mint valid session JWTs and WebSocket tokens.
 */
function resolveSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET
  if (secret && secret.length > 0) return secret
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "NEXTAUTH_SECRET is required in production. Generate one with: openssl rand -base64 32"
    )
  }
  return DEV_SECRET
}

/**
 * Create the DB session row that the realtime server authenticates against.
 *
 * `Session.token` is NOT NULL + UNIQUE and the socket server looks sessions up
 * by it, so this must happen on every successful credential login — otherwise
 * /api/auth/token returns 404 and the socket cannot authenticate at all.
 * The DB row is the revocation authority for both API and realtime sessions,
 * so login must fail closed if this row cannot be created.
 */
async function ensureSessionRow(userId: string, userAgent: string): Promise<string> {
  const token = randomBytes(32).toString("hex")
  const tokenDigest = createHash("sha256").update(token, "utf8").digest("hex")
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  await db.session.create({
    data: {
      userId,
      // `Session.token` and `Session.sessionToken` both exist: the first is what
      // the realtime server authenticates against, the second is the legacy
      // column NextAuth-era rows were keyed by. Both are NOT NULL in the
      // canonical schema, so they must be written together.
      token: tokenDigest,
      sessionToken: tokenDigest,
      expiresAt,
      userAgent,
      lastActiveAt: new Date(),
    },
  })
  return token
}

export const authOptions: NextAuthOptions = {
  session: { strategy: "jwt" },
  providers: [
    CredentialsProvider({
      name: "Credentials",
      credentials: {
        identifier: { label: "Email or username", type: "text" },
        password: { label: "Password", type: "password" },
        // Only required when the account has 2FA enabled; the login form
        // re-submits with this field populated after the challenge.
        totp: { label: "Two-factor code", type: "text" },
      },
      async authorize(credentials, req) {
        if (!credentials?.identifier || !credentials?.password) return null
        const ident = credentials.identifier.trim().toLowerCase()
        const user = await db.user.findFirst({
          where: { OR: [{ email: ident }, { username: ident }] },
        })
        if (!user) return null
        const ok = await bcrypt.compare(credentials.password, user.passwordHash)
        if (!ok) return null

        // Enforce 2FA here too: this is the path the UI actually logs in
        // through, so checking it only in /api/auth/login would leave 2FA
        // users able to sign in with a password alone.
        //
        // Errors thrown here are surfaced verbatim by NextAuth's credentials
        // callback (`error=<message>`), so they are the user-facing login
        // errors. They are deliberately specific but only reachable *after*
        // the password has been validated, so they never reveal whether a
        // password was correct. Returning null here would collapse every
        // failure into the generic "CredentialsSignin", which is the
        // misleading message this flow replaces.
        if (user.twoFactorEnabled) {
          const code = String(
            (credentials as Record<string, unknown>).totp ??
              (credentials as Record<string, unknown>).backupCode ??
              ""
          ).trim()
          if (!code) {
            throw new Error("Two-factor authentication required")
          }

          if (await isTwoFactorLocked(user.id)) {
            throw new Error("Too many incorrect codes. Try again in 15 minutes.")
          }

          const second = await verifySecondFactor(user, code)
          if (!second.ok) {
            await recordTwoFactorFailure(user.id)
            throw new Error("Invalid authenticator or backup code")
          }
          await clearTwoFactorAttempts(user.id)
        }

        await db.user.update({
          where: { id: user.id },
          data: { lastSeenAt: new Date() },
        })
        const sessionToken = await ensureSessionRow(
          user.id,
          String((req as { headers?: Record<string, string> })?.headers?.["user-agent"] ?? "")
        )
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
          sessionToken,
        } as any
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = (user as any).id
        token.username = (user as any).username
        token.sessionToken = (user as any).sessionToken
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        ;(session.user as any).id = token.id
        ;(session.user as any).username = token.username
        ;(session.user as any).sessionToken = token.sessionToken
        ;(session.user as any).sessionIssuedAt = token.iat
      }
      return session
    },
  },
  pages: { signIn: "/" },
  // Resolve the signing secret lazily so importing this module (e.g. during
  // `next build` page-data collection) never throws when NEXTAUTH_SECRET is
  // unset in the build environment. The production guard still fires at
  // request time, when NextAuth actually signs/verifies a session.
  get secret() {
    return resolveSecret()
  },
  debug: false,
}


// === Additional auth exports required by API routes ===

// Hash a password with bcrypt (10 rounds)
export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10)
}

// Synchronous version for use in places that can't await (Prisma data objects)
export function hashPasswordSync(plain: string): string {
  return bcrypt.hashSync(plain, 10)
}

// Verify a password against a bcrypt hash
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  try {
    return await bcrypt.compare(plain, hash)
  } catch {
    return false
  }
}

// Check if a hash needs rehashing (bcrypt cost < 10)
export function needsRehash(hash: string): boolean {
  try {
    const rounds = bcrypt.getRounds(hash)
    return rounds < 10
  } catch {
    return true
  }
}

// Validate password strength (min 8 chars, has letter + number)
export function validatePassword(password: string): { valid: boolean; reason?: string } {
  if (!password || password.length < 8) {
    return { valid: false, reason: "Password must be at least 8 characters" }
  }
  if (!/[a-zA-Z]/.test(password)) {
    return { valid: false, reason: "Password must contain at least one letter" }
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, reason: "Password must contain at least one number" }
  }
  return { valid: true }
}

// Generate a 6-digit OTP code.
//
// Kept as a re-export so existing imports keep working, but the implementation
// lives in one-time-code.ts and uses crypto.randomInt. The previous
// Math.random() version (finding #5) is not predictable-safe.
export { generateOtp } from "./one-time-code"

// Extract client IP from request headers (for rate limiting / audit).
// Forwarded headers are only trusted when TRUST_PROXY=true (i.e. behind a
// reverse proxy like Caddy that overwrites X-Real-IP / appends X-Forwarded-For).
// When the app is reachable directly without a trusted proxy, ignoring spoofable
// X-Forwarded-For headers prevents attackers from forging fresh rate-limit buckets.
export function clientIp(req: Request): string {
  const trustProxy = process.env.TRUST_PROXY === "true"
  if (trustProxy) {
    const real = req.headers.get("x-real-ip")?.trim()
    if (real) return real
    const cf = req.headers.get("cf-connecting-ip")?.trim()
    if (cf) return cf
    const forwarded = req.headers.get("x-forwarded-for")
    if (forwarded) {
      // Right-most hop is appended by the trusted proxy; left-most is client-spoofable.
      const hops = forwarded.split(",").map((s) => s.trim()).filter(Boolean)
      if (hops.length > 0) return hops[hops.length - 1]
    }
  }
  return "direct"
}
