import { NextResponse } from "next/server"
import bcrypt from "bcryptjs"
import { z } from "zod"
import { db } from "@/lib/db"
import { clientIp, validatePassword } from "@/lib/auth"
import { rateLimit } from "@/lib/cache"
import { scopedIpLimit } from "@/lib/ip-rate-budget"

const RegisterSchema = z.object({
  name: z.string().trim().min(2).max(60),
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9_]+$/, "Only letters, numbers, underscore"),
  email: z.string().trim().email().max(191),
  password: z.string().min(8, "Password must be at least 8 characters").max(72),
})

const RESERVED_USERNAMES = new Set(["jara", "jara-ai", "jara_ai", "admin", "system", "support", "friendconnect"])

export async function POST(req: Request) {
  try {
    const ip = clientIp(req) || "unknown"
    // Untrusted-proxy mode shares one ceiling across all clients; raise it so it
    // cannot be used to lock out every registration (abuse ceiling, not per-user limit).
    const budget = scopedIpLimit(ip, 30, 900)
    const rl = await rateLimit(`register:ip:${budget.bucket}`, budget.limit, budget.windowSeconds)
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many registration attempts. Please try again later." },
        { status: 429 },
      )
    }

    const body = await req.json().catch(() => null)
    const parsed = RegisterSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid input" },
        { status: 400 },
      )
    }
    const { name, username, email, password } = parsed.data
    const pwCheck = validatePassword(password)
    if (!pwCheck.valid) {
      return NextResponse.json({ error: pwCheck.reason || "Weak password" }, { status: 400 })
    }

    const emailLc = email.toLowerCase()
    const usernameLc = username.toLowerCase()

    // Protect Jara and platform system identities
    if (
      RESERVED_USERNAMES.has(usernameLc) ||
      emailLc === "jara@friendconnect.local" ||
      emailLc.startsWith("jara@")
    ) {
      return NextResponse.json({ error: "Username reserved — cannot impersonate system identity" }, { status: 403 })
    }

    const exists = await db.user.findFirst({
      where: { OR: [{ email: emailLc }, { username: usernameLc }] },
      select: { id: true },
    })
    if (exists) {
      return NextResponse.json({ error: "Email or username already taken" }, { status: 409 })
    }

    const passwordHash = await bcrypt.hash(password, 10)
    const user = await db.user.create({
      data: {
        name,
        username: usernameLc,
        email: emailLc,
        passwordHash,
        // 2FA is strictly opt-in. Setting the flag explicitly (rather than
        // relying on the schema default) makes the guarantee visible at the
        // one place accounts are created and keeps a new account usable with
        // just its password until the owner chooses to enrol.
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorConfirmedSecret: null,
        twoFactorBackup: null,
        twoFactorBackupUsed: 0,
        twoFactorAttempts: 0,
      },
      select: { id: true, username: true, email: true, name: true, twoFactorEnabled: true },
    })

    // Ensure every registered user has an associated Profile row with safe defaults
    await db.profile.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id },
    }).catch(() => {})

    return NextResponse.json({ ok: true, user }, { status: 201 })
  } catch (e: any) {
    console.error("[register] error", e)
    return NextResponse.json({ error: "Server error" }, { status: 500 })
  }
}
