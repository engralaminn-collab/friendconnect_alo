"use client"

import { useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { CreativeStudio } from "./CreativeStudio"
import type { ConversationData } from "./ChatView"

type Section = "messages" | "calls" | "sms" | "studio"
type CallRecord = { id: string; type: string; status: string; direction: string; peerName: string; startedAt: string }
type SmsRecord = { id: string; direction: string; fromNumber: string | null; toNumber: string | null; body: string; status: string; createdAt: string }

export function CommunicationsWorkspace({ conversations, canManageSms, onOpenConversation, onOpenSmsSettings }: {
  conversations: ConversationData[]
  canManageSms: boolean
  onOpenConversation: (id: string) => void
  onOpenSmsSettings: () => void
}) {
  const [section, setSection] = useState<Section>("messages")
  const [calls, setCalls] = useState<CallRecord[]>([])
  const [sms, setSms] = useState<SmsRecord[]>([])
  const [smsCapability, setSmsCapability] = useState<{ provider?: string; outboundReady?: boolean } | null>(null)
  const [callsError, setCallsError] = useState<string | null>(null)
  const [smsError, setSmsError] = useState<string | null>(null)
  const [callsLoaded, setCallsLoaded] = useState(false)
  const [smsLoaded, setSmsLoaded] = useState(false)
  const [search, setSearch] = useState("")

  const refresh = useCallback(async () => {
    setCallsLoaded(false)
    setCallsError(null)
    try {
      const r = await fetch("/api/calls", { cache: "no-store" })
      if (!r.ok) throw new Error(`Call history unavailable (HTTP ${r.status}).`)
      const body = await r.json()
      setCalls(Array.isArray(body.calls) ? body.calls : [])
    } catch (err) { setCallsError(err instanceof Error ? err.message : "Call history unavailable.") }
    finally { setCallsLoaded(true) }
    if (!canManageSms) return
    setSmsLoaded(false)
    setSmsError(null)
    try {
      // Existing endpoint remains Super Admin protected and redacts secrets.
      const r = await fetch("/api/jara/sms", { cache: "no-store" })
      if (!r.ok) throw new Error(`SMS workspace unavailable (HTTP ${r.status}).`)
      const body = await r.json()
      setSms(Array.isArray(body.messages) ? body.messages : [])
      setSmsCapability(body.capability || null)
    } catch (err) { setSmsError(err instanceof Error ? err.message : "SMS workspace unavailable.") }
    finally { setSmsLoaded(true) }
  }, [canManageSms])

  useEffect(() => { void refresh() }, [refresh])
  const needle = search.trim().toLocaleLowerCase()
  const visibleConversations = conversations.filter((c) => `${c.title} ${c.lastMessage?.content || ""}`.toLocaleLowerCase().includes(needle))
  const visibleCalls = calls.filter((c) => `${c.peerName} ${c.status} ${c.type}`.toLocaleLowerCase().includes(needle))
  const visibleSms = sms.filter((m) => `${m.fromNumber || ""} ${m.toNumber || ""} ${m.body || ""}`.toLocaleLowerCase().includes(needle))
  const tabs: { id: Section; name: string }[] = [
    { id: "messages", name: "Messages" }, { id: "calls", name: "Calls" },
    { id: "sms", name: "SMS" }, { id: "studio", name: "Video studio" },
  ]
  return (
    <div className="space-y-4" data-testid="communications-workspace">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">FriendConnect conversations and calls, owner-managed SMS, and a local creative studio.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>Refresh</Button>
      </div>
      <nav aria-label="Workspace sections" className="flex flex-wrap gap-2">
        {tabs.map((tab) => <Button key={tab.id} size="sm" variant={section === tab.id ? "default" : "outline"} aria-pressed={section === tab.id} onClick={() => { setSearch(""); setSection(tab.id) }}>{tab.name}</Button>)}
      </nav>
      {section !== "studio" && <label className="block text-sm">Search this section<input className="mt-1 block w-full rounded-md border bg-background px-3 py-2 text-sm" value={search} onChange={(e) => setSearch(e.target.value)} /></label>}
      {section === "messages" && <section aria-label="Your conversations" className="space-y-2">
        <p className="text-xs text-muted-foreground">Only conversations available to your account are shown. Open a conversation to reply.</p>
        {visibleConversations.length === 0 && <p className="text-sm text-muted-foreground">No matching conversations.</p>}
        {visibleConversations.map((c) => <button type="button" key={c.id} onClick={() => onOpenConversation(c.id)} className="w-full rounded-lg border p-3 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-emerald-600"><span className="font-medium">{c.title}</span><span className="ml-2 text-xs text-muted-foreground">{c.type === "group" ? "Group" : "Direct"}</span><p className="truncate text-sm text-muted-foreground">{c.lastMessage?.content || "No messages yet"}</p></button>)}
      </section>}
      {section === "calls" && <section aria-label="Your call history" className="space-y-2">
        <p className="text-xs text-muted-foreground">Most recent 50 FriendConnect direct calls for your account. Group calls and telephone calls are not included in this history.</p>
        <p className="rounded-lg border p-3 text-sm text-muted-foreground">Telephone / SIP calling is not connected. FriendConnect internet calls do not dial ordinary phone numbers; SMS configuration does not enable voice calling.</p>
        {!callsLoaded && <p>Loading call history…</p>}{callsError && <p role="alert">{callsError}</p>}
        {callsLoaded && !callsError && visibleCalls.length === 0 && <p className="text-sm text-muted-foreground">No matching calls.</p>}
        {visibleCalls.map((c) => <div key={c.id} className="rounded-lg border p-3 text-sm"><strong>{c.peerName}</strong><p className="text-muted-foreground">{c.direction} · {c.type} · {c.status} · {formatDate(c.startedAt)}</p></div>)}
      </section>}
      {section === "sms" && <section aria-label="SMS management" className="space-y-2">
        {!canManageSms ? <p className="text-sm text-muted-foreground">SMS is restricted to authorized administrators. Ask an administrator to manage the gateway.</p> : <>
          <p className="text-sm">Provider: <strong>{smsCapability?.provider || "none"}</strong> · {smsCapability?.outboundReady ? "Outbound credentials configured" : "Outbound not ready"}</p>
          <p className="text-xs text-muted-foreground">Recent 50 SMS records only. Provider configuration, sending and approval use the existing restricted Jara settings; this screen does not send automatically.</p>
          <Button type="button" variant="outline" size="sm" onClick={onOpenSmsSettings}>Open SMS settings and approvals</Button>
          {!smsLoaded && <p>Loading SMS…</p>}{smsError && <p role="alert">{smsError}</p>}
          {smsLoaded && !smsError && visibleSms.length === 0 && <p className="text-sm text-muted-foreground">No matching SMS records returned.</p>}
          {visibleSms.map((m) => <div key={m.id} className="rounded-lg border p-3 text-sm"><strong>{m.direction === "inbound" ? m.fromNumber : m.toNumber}</strong><span className="ml-2 text-xs text-muted-foreground">{m.direction} · {m.status} · {formatDate(m.createdAt)}</span><p className="whitespace-pre-wrap break-words">{m.body}</p></div>)}
        </>}
      </section>}
      {section === "studio" && <CreativeStudio canSubmitRender={canManageSms} />}
      <p className="border-t pt-3 text-xs text-muted-foreground">Email, WhatsApp, Telegram, Instagram and Messenger are not connected in this workspace. No external channel is represented as active without an integration.</p>
    </div>
  )
}

function formatDate(value: string): string {
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? "Unknown time" : d.toLocaleString()
}
