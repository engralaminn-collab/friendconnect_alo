"use client"

import { useEffect, useState } from "react"
import { useSession } from "next-auth/react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Download, X, Smartphone, Share2, CheckCircle2 } from "lucide-react"

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
}

const DISMISS_KEY = "fc-pwa-install-dismissed"
const INSTALLED_KEY = "fc-pwa-installed"
const DISMISS_TTL = 1000 * 60 * 60 * 24 * 3 // 3 days

function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (window.navigator as any)?.standalone === true
  )
}

function detectPlatform(): "ios" | "android" | "desktop" {
  if (typeof navigator === "undefined") return "desktop"
  const ua = navigator.userAgent || ""
  if (/iPad|iPhone|iPod/.test(ua) && !(window as any).MSStream) return "ios"
  if (/Android/i.test(ua)) return "android"
  return "desktop"
}

export function PWAInstallPrompt() {
  const { status } = useSession()
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null)
  const [visible, setVisible] = useState(false)
  const [installed, setInstalled] = useState(false)
  const [platform, setPlatform] = useState<"ios" | "android" | "desktop">("desktop")

  // 1. Register Service Worker on mount + capture beforeinstallprompt even if it fires before login.
  useEffect(() => {
    if (typeof window === "undefined") return
    setPlatform(detectPlatform())

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/", updateViaCache: "none" })
        .then((reg) => {
          reg.update().catch(() => {})
        })
        .catch(() => {
          // Non-HTTPS non-localhost contexts cannot register SW; fallback instructions still work.
        })
    }

    if (isStandaloneMode()) {
      setInstalled(true)
      return
    }

    const onBeforeInstall = (e: Event) => {
      e.preventDefault()
      setDeferred(e as BeforeInstallPromptEvent)
      // Browser only fires beforeinstallprompt when the PWA is not currently installed;
      // clear any stale installed marker so re-install works smoothly after uninstall.
      setInstalled(false)
      try {
        localStorage.removeItem(INSTALLED_KEY)
      } catch {}
    }
    const onAppInstalled = () => {
      setInstalled(true)
      setVisible(false)
      setDeferred(null)
      try {
        localStorage.setItem(INSTALLED_KEY, "1")
      } catch {}
    }
    const onManualOpen = () => {
      if (!isStandaloneMode()) setVisible(true)
    }

    window.addEventListener("beforeinstallprompt", onBeforeInstall)
    window.addEventListener("appinstalled", onAppInstalled)
    window.addEventListener("fc:open-install-prompt", onManualOpen)
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall)
      window.removeEventListener("appinstalled", onAppInstalled)
      window.removeEventListener("fc:open-install-prompt", onManualOpen)
    }
  }, [])

  // 2. Automatically prompt the user RIGHT AFTER LOGIN on any device (Android, iOS, Desktop)
  //    so the app can be installed directly onto the Home Screen / App Drawer without Play Store.
  useEffect(() => {
    if (status !== "authenticated") return
    if (installed || isStandaloneMode()) return
    let dismissedAt = 0
    try {
      if (localStorage.getItem(INSTALLED_KEY) === "1") return
      dismissedAt = Number(localStorage.getItem(DISMISS_KEY) || 0)
    } catch {}
    if (Date.now() - dismissedAt < DISMISS_TTL) return

    // Brief delay after login shell renders so the browser finishes painting before showing prompt
    const timer = setTimeout(() => {
      setVisible(true)
    }, 900)
    return () => clearTimeout(timer)
  }, [status, installed, deferred])

  async function handleInstall() {
    if (deferred) {
      await deferred.prompt()
      const choice = await deferred.userChoice
      if (choice.outcome === "accepted") {
        setInstalled(true)
        setVisible(false)
        try {
          localStorage.setItem(INSTALLED_KEY, "1")
        } catch {}
      }
      setDeferred(null)
    } else {
      setVisible(false)
    }
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()))
    } catch {}
  }

  function handleDismiss() {
    setVisible(false)
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()))
    } catch {}
  }

  if (!visible || installed) return null

  return (
    <div
      data-testid="pwa-install-prompt"
      role="dialog"
      aria-label="Install FriendConnect App"
      className="fixed top-16 left-3 right-3 md:top-auto md:left-auto md:bottom-20 md:right-4 z-40 md:w-80 pointer-events-auto"
    >
      <Card className="shadow-2xl border-emerald-500/40 bg-background/95 backdrop-blur">
        <CardContent className="p-4 flex items-start gap-3">
          <div className="w-11 h-11 rounded-xl bg-emerald-500 flex items-center justify-center shrink-0 shadow-md">
            <Smartphone className="w-5 h-5 text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-sm flex items-center gap-1.5">
              Install FriendConnect App
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-medium">
                Direct · No Play Store
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
              {deferred ? (
                <>
                  Add FriendConnect straight to your device home screen &amp; app drawer for a full WhatsApp-style private app experience.
                </>
              ) : platform === "ios" ? (
                <>
                  Tap <Share2 className="w-3 h-3 inline mx-0.5" /> <b>Share</b> → <b>Add to Home Screen</b> (হোম স্ক্রিনে যোগ করুন) to install directly on your iPhone/iPad.
                </>
              ) : platform === "android" ? (
                <>
                  Tap your browser menu (<b>⋮</b>) → <b>Install app</b> or <b>Add to Home screen</b> (অ্যাপ ইনস্টল করুন) to add FriendConnect to your phone without Play Store.
                </>
              ) : (
                <>
                  Click the <b>Install</b> icon in your browser address bar or menu → <b>Install FriendConnect</b> to pin it as a standalone desktop app.
                </>
              )}
            </p>
            <div className="flex flex-wrap gap-2 mt-3">
              {deferred ? (
                <Button
                  size="sm"
                  className="bg-emerald-600 hover:bg-emerald-700 text-white h-8 text-xs"
                  onClick={handleInstall}
                >
                  <Download className="w-3.5 h-3.5 mr-1.5" /> Install on Device
                </Button>
              ) : (
                <Button
                  size="sm"
                  className="bg-emerald-600 hover:bg-emerald-700 text-white h-8 text-xs"
                  onClick={handleDismiss}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 mr-1.5" /> Got it
                </Button>
              )}
              <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={handleDismiss}>
                Later
              </Button>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close install prompt"
            onClick={handleDismiss}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="w-4 h-4" />
          </button>
        </CardContent>
      </Card>
    </div>
  )
}
