"use client"

import { useState, useEffect, useCallback } from "react"
import { Avatar } from "./Avatar"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"
import {
  Loader2, Save, Star, UserX, Flag, ShieldCheck, ShieldOff, Copy, Check, KeyRound,
} from "lucide-react"
import { toast } from "sonner"

interface CurrentUser {
  id: string
  name: string
  username: string
  email: string
  avatarUrl?: string | null
  bio?: string | null
  status: string
  twoFactorEnabled?: boolean
}

type SettingsTab = "profile" | "security"

export function SettingsDialog({
  open,
  onOpenChange,
  user,
  onSaved,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  user: CurrentUser
  onSaved: (u: CurrentUser) => void
}) {
  const [tab, setTab] = useState<SettingsTab>("profile")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{tab === "profile" ? "Your profile" : "Privacy & Security"}</DialogTitle>
          <DialogDescription>
            {tab === "profile"
              ? "Update how others see you."
              : "Optional two-factor authentication and account recovery."}
          </DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(v) => setTab(v as SettingsTab)}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="security">Privacy &amp; Security</TabsTrigger>
          </TabsList>
          <TabsContent value="profile" className="mt-4">
            <ProfileSection user={user} onSaved={onSaved} />
          </TabsContent>
          <TabsContent value="security" className="mt-4">
            <PrivacySecuritySection user={user} onSaved={onSaved} />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}

function ProfileSection({ user, onSaved }: { user: CurrentUser; onSaved: (u: CurrentUser) => void }) {
  const [name, setName] = useState(user.name)
  const [bio, setBio] = useState(user.bio || "")
  const [status, setStatus] = useState(user.status || "")
  const [avatarUrl, setAvatarUrl] = useState(user.avatarUrl || "")
  const [saving, setSaving] = useState(false)
  const [starred, setStarred] = useState<any[]>([])

  const loadStarred = useCallback(async () => {
    try {
      const r = await fetch("/api/messages/starred")
      const body = await r.json()
      setStarred(body.starred || [])
    } catch {
      setStarred([])
    }
  }, [])

  useEffect(() => {
    setName(user.name)
    setBio(user.bio || "")
    setStatus(user.status || "")
    setAvatarUrl(user.avatarUrl || "")
    loadStarred()
  }, [user, loadStarred])

  async function handleSave() {
    setSaving(true)
    try {
      const r = await fetch("/api/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          bio: bio.trim(),
          status: status.trim(),
          avatarUrl: avatarUrl.trim() || null,
        }),
      })
      const body = await r.json()
      if (!r.ok) throw new Error(body?.error || "Failed")
      toast.success("Profile saved")
      onSaved(body.user)
    } catch (e: any) {
      toast.error(e.message || "Failed")
    } finally {
      setSaving(false)
    }
  }

  async function handleUploadAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append("file", file)
    try {
      const r = await fetch("/api/files/upload", { method: "POST", body: fd })
      const body = await r.json()
      if (!r.ok) throw new Error(body?.error || "Upload failed")
      setAvatarUrl(body.attachment?.url || body.file?.url || "")
    } catch (e: any) {
      toast.error(e.message || "Upload failed")
    }
  }

  return (
    <div className="space-y-4">
      {/* Avatar */}
      <div className="flex items-center gap-3">
        <Avatar name={name || "?"} src={avatarUrl || null} size={64} />
        <div>
          <label className="cursor-pointer">
            <span className="inline-flex items-center justify-center bg-background border border-border hover:bg-muted rounded-md px-3 py-1.5 text-sm">
              Change avatar
            </span>
            <input type="file" accept="image/*" className="hidden" onChange={handleUploadAvatar} />
          </label>
          {avatarUrl && (
            <button
              className="ml-2 text-xs text-rose-600 hover:underline"
              onClick={() => setAvatarUrl("")}
            >
              Remove
            </button>
          )}
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="name">Display name</Label>
        <Input id="name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>

      <div className="space-y-1">
        <Label htmlFor="username">Username</Label>
        <Input id="username" value={user.username} disabled className="bg-muted" />
        <p className="text-xs text-muted-foreground">Username cannot be changed.</p>
      </div>

      <div className="space-y-1">
        <Label htmlFor="email">Email</Label>
        <Input id="email" value={user.email} disabled className="bg-muted" />
      </div>

      <div className="space-y-1">
        <Label htmlFor="status">Status</Label>
        <Input id="status" value={status} onChange={(e) => setStatus(e.target.value)} placeholder="Available" maxLength={120} />
      </div>

      <div className="space-y-1">
        <Label htmlFor="bio">Bio</Label>
        <Textarea id="bio" value={bio} onChange={(e) => setBio(e.target.value)} placeholder="Tell people about yourself" maxLength={200} rows={3} />
      </div>

      <Button
        onClick={handleSave}
        disabled={saving || !name.trim()}
        className="w-full bg-emerald-500 hover:bg-emerald-600 text-white"
      >
        {saving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Save className="w-4 h-4 mr-2" />}
        Save changes
      </Button>

      {/* Starred messages */}
      {starred.length > 0 && (
        <div>
          <div className="text-sm font-medium mb-2 flex items-center gap-1">
            <Star className="w-4 h-4 text-amber-500" /> Starred messages ({starred.length})
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {starred.map((s) => (
              <div key={s.id} className="text-xs p-2 bg-muted rounded-md">
                <div className="text-muted-foreground">
                  {s.senderName || s.message?.sender?.name || "User"} ·{" "}
                  {s.createdAt ? new Date(s.createdAt).toLocaleDateString() : ""}
                </div>
                <div className="truncate">{s.content || s.message?.content || "[attachment]"}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="pt-2 border-t text-xs text-muted-foreground">
        <p className="flex items-center gap-1"><UserX className="w-3 h-3" /> Manage blocked users from conversation menus.</p>
        <p className="flex items-center gap-1 mt-1"><Flag className="w-3 h-3" /> Report abuse from any conversation.</p>
      </div>
    </div>
  )
}

type SetupData = {
  uri: string
  secret: string
  digits: number
  period: number
}

function PrivacySecuritySection({
  user,
  onSaved,
}: {
  user: CurrentUser
  onSaved: (u: CurrentUser) => void
}) {
  const enabled = Boolean(user.twoFactorEnabled)
  const [busy, setBusy] = useState(false)
  const [setup, setSetup] = useState<SetupData | null>(null)
  const [code, setCode] = useState("")
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null)
  const [copied, setCopied] = useState(false)
  const [confirmDisable, setConfirmDisable] = useState(false)
  const [password, setPassword] = useState("")
  const [disableCode, setDisableCode] = useState("")
  const [error, setError] = useState("")

  function resetSetup() {
    setSetup(null)
    setCode("")
    setError("")
  }

  async function startSetup() {
    setBusy(true)
    setError("")
    try {
      const r = await fetch("/api/2fa/setup", { method: "POST" })
      const body = await r.json()
      if (!r.ok) throw new Error(body?.error || "Could not start setup")
      setSetup({ uri: body.uri, secret: body.secret, digits: body.digits ?? 6, period: body.period ?? 30 })
      setCode("")
    } catch (e: any) {
      toast.error(e.message || "Could not start setup")
    } finally {
      setBusy(false)
    }
  }

  async function cancelSetup() {
    // Clear the pending (unconfirmed) secret. Cancelling never affects the
    // ability to sign in: only a confirmed enrolment enables 2FA.
    try {
      await fetch("/api/2fa/cancel", { method: "POST" })
    } catch {
      // Best effort; a stale pending secret is inert.
    }
    resetSetup()
    toast.message("Two-factor setup cancelled. Your account still uses just your password.")
  }

  async function confirmSetup() {
    if (!setup) return
    setBusy(true)
    setError("")
    try {
      const r = await fetch("/api/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim() }),
      })
      const body = await r.json()
      if (!r.ok) throw new Error(body?.error || "Could not verify the code")
      setBackupCodes(body.backupCodes || [])
      onSaved({ ...user, twoFactorEnabled: true })
      toast.success("Two-factor authentication enabled")
    } catch (e: any) {
      setError(e.message || "Could not verify the code")
    } finally {
      setBusy(false)
    }
  }

  async function disable() {
    setBusy(true)
    setError("")
    try {
      const r = await fetch("/api/2fa/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, code: disableCode.trim() }),
      })
      const body = await r.json()
      if (!r.ok) throw new Error(body?.error || "Could not disable two-factor authentication")
      onSaved({ ...user, twoFactorEnabled: false })
      setConfirmDisable(false)
      setPassword("")
      setDisableCode("")
      toast.success("Two-factor authentication disabled")
    } catch (e: any) {
      setError(e.message || "Could not disable two-factor authentication")
    } finally {
      setBusy(false)
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast.success(`${label} copied`)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error("Copy failed — select and copy it manually")
    }
  }

  if (backupCodes) {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium text-emerald-600">
          <ShieldCheck className="w-4 h-4" /> Two-factor authentication is on
        </div>
        <p className="text-sm text-muted-foreground">
          Save these backup codes somewhere safe. Each works once if you cannot reach your authenticator.
          They are shown only this once.
        </p>
        <pre className="text-xs bg-muted rounded-md p-3 whitespace-pre-wrap break-all select-all">
          {backupCodes.join("\n")}
        </pre>
        <Button variant="outline" className="w-full" onClick={() => copy(backupCodes.join("\n"), "Backup codes")}>
          {copied ? <Check className="w-4 h-4 mr-2" /> : <Copy className="w-4 h-4 mr-2" />}
          {copied ? "Copied" : "Copy backup codes"}
        </Button>
        <Button variant="ghost" className="w-full text-xs" onClick={() => setBackupCodes(null)}>
          I&apos;ve saved my codes
        </Button>
      </div>
    )
  }

  if (setup) {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <KeyRound className="w-4 h-4" /> Set up two-factor authentication
        </div>
        <ol className="text-xs text-muted-foreground space-y-1 list-decimal list-inside">
          <li>Open your authenticator app and choose “Enter a setup key”.</li>
          <li>Enter this account: <span className="font-medium text-foreground">{user.email}</span></li>
          <li>Paste the secret below, then enter the 6-digit code the app shows.</li>
        </ol>
        <div className="space-y-1">
          <Label htmlFor="twofa-secret">Authenticator secret</Label>
          <div className="flex gap-2">
            <Input id="twofa-secret" readOnly value={setup.secret} className="font-mono text-xs" />
            <Button type="button" variant="outline" size="icon" onClick={() => copy(setup.secret, "Secret")}>
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            </Button>
          </div>
        </div>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Show the otpauth:// link instead</summary>
          <p className="mt-1 break-all font-mono">{setup.uri}</p>
        </details>
        <div className="space-y-1">
          <Label htmlFor="twofa-code">6-digit code</Label>
          <Input
            id="twofa-code"
            data-testid="twofa-setup-code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            inputMode="numeric"
            autoComplete="one-time-code"
          />
        </div>
        {error && <p className="text-xs text-rose-600">{error}</p>}
        <div className="flex gap-2">
          <Button
            className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white"
            disabled={busy || code.length !== 6}
            onClick={confirmSetup}
          >
            {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            Enable
          </Button>
          <Button type="button" variant="outline" className="flex-1" disabled={busy} onClick={cancelSetup}>
            Cancel
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Optional — you can cancel now and finish later. Cancelling does not lock you out; your account keeps
          working with just your password.
        </p>
      </div>
    )
  }

  if (enabled) {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium text-emerald-600">
          <ShieldCheck className="w-4 h-4" /> Two-factor authentication is on
        </div>
        <p className="text-xs text-muted-foreground">
          Signing in requires your password and a current authenticator code or an unused backup code.
        </p>

        {!confirmDisable ? (
          <Button variant="outline" className="w-full" onClick={() => setConfirmDisable(true)}>
            <ShieldOff className="w-4 h-4 mr-2" /> Disable two-factor authentication
          </Button>
        ) : (
          <div className="space-y-3 border border-border rounded-md p-3">
            <p className="text-xs text-muted-foreground">
              Confirm both factors to disable 2FA. This prevents a stolen session from turning off your second factor.
            </p>
            <div className="space-y-1">
              <Label htmlFor="disable-password">Password</Label>
              <Input
                id="disable-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="disable-code">Authenticator or backup code</Label>
              <Input
                id="disable-code"
                value={disableCode}
                onChange={(e) => setDisableCode(e.target.value)}
                placeholder="6-digit code or backup code"
                autoComplete="one-time-code"
              />
            </div>
            {error && <p className="text-xs text-rose-600">{error}</p>}
            <div className="flex gap-2">
              <Button className="flex-1 bg-rose-600 hover:bg-rose-700 text-white" disabled={busy || !password || !disableCode.trim()} onClick={disable}>
                {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Disable
              </Button>
              <Button type="button" variant="ghost" className="flex-1" disabled={busy} onClick={() => { setConfirmDisable(false); setError("") }}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        <div className="text-xs text-muted-foreground border-t pt-3">
          <p className="font-medium text-foreground">Account recovery</p>
          <p className="mt-1">
            Lost your authenticator and backup codes? Use “Forgot password?” on the sign-in screen. After verifying
            the reset code sent to {user.email}, you can sign in with your new password; the verified reset also
            clears 2FA so you can set it up again. All other sessions are signed out.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldCheck className="w-4 h-4" /> Two-factor authentication is off
      </div>
      <p className="text-xs text-muted-foreground">
        Your account currently signs in with just your password. You can add an authenticator app for a second
        factor — it is entirely optional and you can cancel at any time.
      </p>
      <Button variant="outline" className="w-full" disabled={busy} onClick={startSetup}>
        {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 mr-2" />}
        Set up two-factor authentication
      </Button>
      <p className="text-xs text-muted-foreground">
        Setup is optional. Skipping it never restricts access to your account.
      </p>
    </div>
  )
}
