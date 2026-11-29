// FriendConnect Service Worker v3 (direct-install standalone PWA, zero private-data caching)
const CACHE = 'friendconnect-v3'
const SHELL = [
  '/',
  '/manifest.json',
  '/friendconnect-icon.svg',
  '/friendconnect-icon-192.png',
  '/friendconnect-icon-512.png',
  '/jara-avatar.svg',
]

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}))
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  )
  self.clients.claim()
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return

  let url
  try {
    url = new URL(req.url)
  } catch {
    return
  }

  // Never cache API calls, auth endpoints, realtime transport, or private authenticated uploads.
  if (
    url.origin !== self.location.origin ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/socket.io') ||
    url.pathname.startsWith('/uploads/')
  ) {
    return
  }

  // Network-first for HTML navigations so auth/session state is always fresh,
  // with app-shell fallback when offline. Never cache responses with Set-Cookie or no-store.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const cc = (res.headers.get('cache-control') || '').toLowerCase()
          const hasCookie = res.headers.has('set-cookie')
          if (res.ok && res.type === 'basic' && !hasCookie && !cc.includes('no-store') && !cc.includes('private')) {
            const copy = res.clone()
            caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => {})
          }
          return res
        })
        .catch(() => caches.match('/'))
    )
    return
  }

  // Cache-first ONLY for immutable public Next.js static chunks & PWA icons.
  if (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname === '/manifest.json' ||
    url.pathname === '/friendconnect-icon.svg' ||
    url.pathname === '/friendconnect-icon-192.png' ||
    url.pathname === '/friendconnect-icon-512.png' ||
    url.pathname === '/jara-avatar.svg'
  ) {
    e.respondWith(
      caches.match(req).then(
        (cached) =>
          cached ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {})
            }
            return res
          })
      )
    )
  }
})

// Push notifications
self.addEventListener('push', (e) => {
  let data = { title: 'FriendConnect', body: 'New message' }
  try {
    if (e.data) data = e.data.json()
  } catch {}
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/friendconnect-icon-192.png',
      badge: '/friendconnect-icon-192.png',
      data,
    })
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((clients) => {
      for (const c of clients) {
        if (c.url.includes('/') && 'focus' in c) return c.focus()
      }
      if (self.clients.openWindow) return self.clients.openWindow('/')
    })
  )
})
