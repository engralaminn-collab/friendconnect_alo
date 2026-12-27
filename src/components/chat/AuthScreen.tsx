"use client"

import { useState } from "react"
import { signIn } from "next-auth/react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"
import { Loader2, MessageCircle } from "lucide-react"
import { toast } from "sonner"

type LoginStep = "credentials" | "twofa"

export function AuthScreen({ onAuthed }: { onAuthed: () => void }) {
  const [mode, setMode] = useState<"login" | "register">("login")
  const [loading, setLoading] = useState(false)

  // login fields
  const [identifier, setIdentifier] = useState("")
  const [password, setPassword] = useState("")
  // The second-factor field is mounted only after the server has validated the
  // password and reported that this account voluntarily enabled 2FA.
  const [step, setStep] = useState<LoginStep>("credentials")
  const [totp, setTotp] = useState("")
  // register fields
  const [name, setName] = useState("")
  const [username, setUsername] = useState("")
  const [email, setEmail] = useState("")
  const [regPassword, setRegPassword] = useState("")

  async function finishLogin(
    credentials: { identifier: string; password: string; totp?: string },
    successMessage = "Welcome back!",
  ) {
    const res = await signIn("credentials", { ...credentials, redirect: false })
    if (!res || !res.ok) {
      // NextAuth surfaces the credentials-callback error verbatim. Map the
      // generic marker (no specific message) to something actionable.
      const message = res?.error || "Sign-in failed. Please try again."
      return message === "CredentialsSignin" ? "Invalid email/username or password" : message
    }
    toast.success(successMessage)
    onAuthed()
    return null
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!identifier || !password) return
    setLoading(true)
    try {
      if (step === "twofa") {
        // Second step: the password was already validated by the challenge
        // endpoint, so a failure here is a second-factor failure.
        const err = await finishLogin({ identifier, password, totp: totp.trim() || undefined })
        if (err) {
          toast.error(err === "CredentialsSignin" ? "Invalid authenticator or backup code" : err)
        }
        return
      }

      // First step: validate email/username + password only. The challenge is
      // shown solely when the account has 2FA enabled; there is no 2FA or
      // backup-code field on the default login screen.
      const r = await fetch("/api/auth/login/challenge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier, password }),
      })
      const body = await r.json().catch(() => ({}))
      if (!r.ok) {
        toast.error(body?.error || "Invalid email/username or password")
        return
      }
      if (body?.requires2fa) {
        if (body?.twoFactorConfigured === false) {
          // Enabled with no confirmed secret and no backup codes: no second
          // factor can ever succeed. Point the owner at verified recovery
          // instead of letting them bang on a dead challenge.
          toast.error(
            "Two-factor authentication is enabled but no authenticator is configured. Use “Forgot password?” to recover access.",
          )
        }
        setStep("twofa")
        setTotp("")
        return
      }
      const err = await finishLogin({ identifier, password })
      if (err) {
        toast.error(err === "CredentialsSignin" ? "Invalid email/username or password" : err)
      }
    } finally {
      setLoading(false)
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault()
    if (!name || !username || !email || !regPassword) return
    setLoading(true)
    try {
      const r = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, username, email, password: regPassword }),
      })
      const body = await r.json()
      if (!r.ok) {
        toast.error(body?.error || "Registration failed")
        return
      }
      // A brand-new account has 2FA disabled, so this signs straight in with
      // no authenticator or backup code.
      const err = await finishLogin({ identifier: email, password: regPassword }, "Account created!")
      if (err) {
        toast.error("Account created — please sign in")
        setMode("login")
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-emerald-50 via-rose-50 to-violet-50 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        <div className="flex flex-col items-center gap-2 mb-6">
          <div className="w-14 h-14 rounded-2xl bg-emerald-500 flex items-center justify-center shadow-lg shadow-emerald-500/30">
            <MessageCircle className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">FriendConnect</h1>
          <p className="text-sm text-muted-foreground">Personal messaging, real and private.</p>
        </div>
        <Card className="border-border/60 shadow-xl">
          <CardHeader className="pb-2">
            <Tabs
              value={mode}
              onValueChange={(v) => {
                setMode(v as any)
                setStep("credentials")
                setTotp("")
              }}
            >
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="login">Sign in</TabsTrigger>
                <TabsTrigger value="register">Create account</TabsTrigger>
              </TabsList>
              <TabsContent value="login" className="mt-4">
                <CardTitle className="text-lg">Welcome back</CardTitle>
              </TabsContent>
              <TabsContent value="register" className="mt-4">
                <CardTitle className="text-lg">Join FriendConnect</CardTitle>
              </TabsContent>
            </Tabs>
          </CardHeader>
          <CardContent>
            {mode === "login" ? (
              <form onSubmit={handleLogin} className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="identifier">Email or username</Label>
                  <Input
                    id="identifier"
                    data-testid="auth-identifier"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    required
                    autoFocus
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="password">Password</Label>
                  <Input
                    id="password"
                    type="password"
                    data-testid="auth-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>
                {step === "twofa" ? (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="totp">Two-factor or backup code</Label>
                      <Input
                        id="totp"
                        data-testid="auth-totp"
                        value={totp}
                        onChange={(e) => setTotp(e.target.value)}
                        placeholder="6-digit code or backup code"
                        autoComplete="one-time-code"
                        autoFocus
                      />
                      <p className="text-xs text-muted-foreground">
                        Enter the current code from your authenticator app, or an unused backup code.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-full text-xs"
                      onClick={() => {
                        setStep("credentials")
                        setTotp("")
                      }}
                    >
                      Use a different sign-in method
                    </Button>
                  </>
                ) : null}
                <Button
                  type="submit"
                  data-testid="auth-submit"
                  className="w-full bg-emerald-500 hover:bg-emerald-600 text-white"
                  disabled={loading}
                >
                  {loading && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  {step === "twofa" ? "Verify" : "Sign in"}
                </Button>
              </form>
            ) : (
              <form onSubmit={handleRegister} className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="name">Display name</Label>
                  <Input id="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="username">Username</Label>
                  <Input id="username" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} required placeholder="lowercase, no spaces" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="email">Email</Label>
                  <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="regPassword">Password</Label>
                  <Input id="regPassword" type="password" value={regPassword} onChange={(e) => setRegPassword(e.target.value)} required minLength={8} placeholder="At least 8 chars, letter + number" />
                </div>
                <Button type="submit" className="w-full bg-emerald-500 hover:bg-emerald-600 text-white" disabled={loading}>
                  {loading && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Create account
                </Button>
              </form>
            )}
          </CardContent>
        </Card>
        <p className="text-xs text-muted-foreground text-center mt-4">
          Your messages are stored on this self-hosted instance.
        </p>
      </div>
    </div>
  )
}
