import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { validateVisionImageDataUrl } from '../../src/lib/ai'
import {
  isAgentSmsCommand,
  isAllowedSuperAdminPhone,
  parseAgentSmsCommand,
  runSuperAdminAgentCommand,
} from '../../src/lib/engineering-agent/sms-bridge'
import { resetRuntimeKillSwitchForTest } from '../../src/lib/engineering-agent/policy'

const ROOT = process.cwd()

test('PWA manifest, service worker, layout, and post-login install prompt are properly configured', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/manifest.json'), 'utf8'))
  assert.equal(manifest.id, '/')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.prefer_related_applications, false)
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4)
  assert.ok(manifest.icons.some((i: any) => i.sizes === '192x192' && i.purpose === 'any'))
  assert.ok(manifest.icons.some((i: any) => i.sizes === '192x192' && i.purpose === 'maskable'))
  assert.ok(manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'any'))
  assert.ok(manifest.shortcuts.some((s: any) => s.url === '/?view=jara'))

  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8')
  assert.match(sw, /pathname\.startsWith\('\/api\/'\)/)
  assert.match(sw, /pathname\.startsWith\('\/uploads\/'\)/)
  assert.doesNotMatch(sw, /includes\('\/uploads\/'\)/)

  const layout = fs.readFileSync(path.join(ROOT, 'src/app/layout.tsx'), 'utf8')
  assert.match(layout, /apple:\s*\[\{\s*url:\s*"\/friendconnect-icon-192\.png"/)

  const promptSrc = fs.readFileSync(path.join(ROOT, 'src/components/PWAInstallPrompt.tsx'), 'utf8')
  assert.match(promptSrc, /navigator\.serviceWorker[\s\S]*?\.register\(["']\/sw\.js["']/)
  assert.match(promptSrc, /status !== ["']authenticated["']/)
  assert.match(promptSrc, /beforeinstallprompt/)
})

test('validateVisionImageDataUrl enforces inline image MIME and 2MB size cap (no SSRF)', () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const ok = validateVisionImageDataUrl(tinyPng)
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.mimeType, 'image/png')
    assert.ok(ok.bytes > 0)
  }

  // Must reject external URLs (SSRF prevention)
  assert.equal(validateVisionImageDataUrl('https://169.254.169.254/latest/meta-data/').ok, false)
  // Must reject SVG/XSS MIME
  assert.equal(validateVisionImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').ok, false)
  // Must reject oversized (>2MB) payload
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(3_000_000)
  assert.equal(validateVisionImageDataUrl(huge).ok, false)
})

test('Super Admin SMS phone allowlist fails closed when unset and matches exact E.164 when configured', () => {
  const prev = process.env.JARA_SUPER_ADMIN_SMS_NUMBERS
  try {
    delete process.env.JARA_SUPER_ADMIN_SMS_NUMBERS
    assert.equal(isAllowedSuperAdminPhone('+8801712345678'), false)

    process.env.JARA_SUPER_ADMIN_SMS_NUMBERS = '+8801712345678, +15551234567'
    assert.equal(isAllowedSuperAdminPhone('+8801712345678'), true)
    assert.equal(isAllowedSuperAdminPhone('+880 1712-345678'), true)
    assert.equal(isAllowedSuperAdminPhone('+8801999999999'), false)
    assert.equal(isAllowedSuperAdminPhone('not-a-phone'), false)
  } finally {
    if (prev === undefined) delete process.env.JARA_SUPER_ADMIN_SMS_NUMBERS
    else process.env.JARA_SUPER_ADMIN_SMS_NUMBERS = prev
  }
})

test('Super Admin Coding Agent SMS bridge parses commands and enforces strict Super Admin authorization', async () => {
  const prevEnabled = process.env.ENGINEERING_AGENT_ENABLED
  const prevKill = process.env.ENGINEERING_AGENT_KILL_SWITCH
  try {
    resetRuntimeKillSwitchForTest()
    delete process.env.ENGINEERING_AGENT_ENABLED
    delete process.env.ENGINEERING_AGENT_KILL_SWITCH

    assert.equal(isAgentSmsCommand('/agent status'), true)
    assert.equal(isAgentSmsCommand('AGENT INSPECT src/app/page.tsx'), true)
    assert.equal(isAgentSmsCommand('hello jara'), false)

    assert.deepEqual(parseAgentSmsCommand('/agent status'), { kind: 'tool', tool: 'repo.git_status', args: {} })
    assert.deepEqual(parseAgentSmsCommand('AGENT INSPECT package.json'), {
      kind: 'tool',
      tool: 'repo.read_file',
      args: { path: 'package.json' },
    })
    assert.deepEqual(parseAgentSmsCommand('/agent propose src/app/page.tsx | Polish Jara UI'), {
      kind: 'tool',
      tool: 'patch.propose',
      args: {
        path: 'src/app/page.tsx',
        summary: 'Polish Jara UI',
        unifiedDiff: '--- a/src/app/page.tsx\n+++ b/src/app/page.tsx\n@@ -1 +1 @@\n# Proposal: Polish Jara UI',
      },
    })

    // Fail-closed by default when ENGINEERING_AGENT_ENABLED is unset
    const disabledByDefault = await runSuperAdminAgentCommand(
      { id: 'admin-1', role: 'superadmin', username: 'owner' },
      '/agent inspect package.json',
    )
    assert.equal(disabledByDefault.authorized, true)
    assert.equal(disabledByDefault.ok, false)

    // Enable engineering agent explicitly
    process.env.ENGINEERING_AGENT_ENABLED = 'true'

    // Normal user MUST be denied
    const userDenied = await runSuperAdminAgentCommand({ id: 'u1', role: 'user', username: 'alice' }, '/agent status')
    assert.equal(userDenied.authorized, false)
    assert.equal(userDenied.ok, false)

    // Jara AI system account MUST be denied
    const jaraDenied = await runSuperAdminAgentCommand(
      { id: 'jara-ai-system-001', role: 'superadmin', username: 'jara' },
      '/agent status',
    )
    assert.equal(jaraDenied.authorized, false)
    assert.equal(jaraDenied.ok, false)

    // Real Super Admin executes repo.read_file & patch.propose safely, while .env remains blocked
    const adminOk = await runSuperAdminAgentCommand(
      { id: 'admin-1', role: 'superadmin', username: 'owner' },
      '/agent inspect package.json',
    )
    assert.equal(adminOk.authorized, true)
    assert.equal(adminOk.ok, true)
    assert.match(adminOk.reply, /friendconnect/)

    const propOk = await runSuperAdminAgentCommand(
      { id: 'admin-1', role: 'superadmin', username: 'owner' },
      '/agent propose src/app/page.tsx | Improve Jara presentation',
    )
    assert.equal(propOk.authorized, true)
    assert.equal(propOk.ok, true)
    assert.match(propOk.reply, /Proposal saved \[prop_/)

    const secretBlocked = await runSuperAdminAgentCommand(
      { id: 'admin-1', role: 'superadmin', username: 'owner' },
      '/agent inspect .env',
    )
    assert.equal(secretBlocked.authorized, true)
    assert.equal(secretBlocked.ok, false)
    assert.match(secretBlocked.reply, /blocked|denied|restricted/i)
  } finally {
    if (prevEnabled === undefined) delete process.env.ENGINEERING_AGENT_ENABLED
    else process.env.ENGINEERING_AGENT_ENABLED = prevEnabled
    if (prevKill === undefined) delete process.env.ENGINEERING_AGENT_KILL_SWITCH
    else process.env.ENGINEERING_AGENT_KILL_SWITCH = prevKill
  }
})

test('Jara full-body office video call, call routing, and Coding Agent UI tab are wired end-to-end', () => {
  const pageSrc = fs.readFileSync(path.join(ROOT, 'src/app/page.tsx'), 'utf8')
  assert.match(pageSrc, /peerUserId === ["']jara-ai-system-001["']/)
  assert.match(pageSrc, /setJaraInitialCallMode\(callType\)/)

  const avatarSrc = fs.readFileSync(path.join(ROOT, 'src/components/jara/JaraOfficeAvatar.tsx'), 'utf8')
  assert.match(avatarSrc, /framing = ["']full-body["']/)
  assert.match(avatarSrc, /Office Full-Body/)

  const cfgSrc = fs.readFileSync(path.join(ROOT, 'src/components/jara/JaraConfigCenter.tsx'), 'utf8')
  assert.match(cfgSrc, /value="coding-agent"/)
  assert.match(cfgSrc, /\/api\/admin\/engineering-agent/)
})
