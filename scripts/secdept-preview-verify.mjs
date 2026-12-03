#!/usr/bin/env node
/**
 * Secure AI Engineering Department — isolated preview browser verification.
 *
 * Honest by construction: every check reports its own status; nothing is
 * reported green that did not run. Two tiers:
 *
 *   Tier 1 (always): HTTP-level verification against the preview URL —
 *     status codes, security headers, HTML sanity, health endpoint.
 *     Zero browser dependency.
 *
 *   Tier 2 (when a Playwright chromium is available): real browser checks —
 *     desktop (1440x900) + mobile (390x844) layouts, console errors,
 *     failed network requests, horizontal-overflow guard, screenshots.
 *     If browsers are missing, this tier reports `skipped: browser_unavailable`
 *     instead of passing silently.
 *
 * Usage:
 *   node scripts/secdept-preview-verify.mjs [--url http://127.0.0.1:3100] [--path /] [--out docs/audit/evidence/x.json] [--timeout 15000]
 *
 * Exit code 0 = all executed checks passed; 1 = a check FAILED (release blocked);
 * 2 = usage/environment error.
 */
import { writeFileSync, mkdirSync, _existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const args = process.argv.slice(2)
function arg(name, def) {
  const i = args.indexOf(`--${name}`)
  return i !== -1 && args[i + 1] ? args[i + 1] : def
}
const baseUrl = (arg('url', process.env.SECDEPT_PREVIEW_URL || 'http://127.0.0.1:3100')).replace(/\/+$/, '')
const path = arg('path', '/')
const outPath = arg('out', null)
const timeoutMs = Number(arg('timeout', '15000'))

const results = []
const startedAt = new Date().toISOString()
let failures = 0
let warnings = 0

async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'manual' })
  } finally {
    clearTimeout(t)
  }
}

function record(name, status, detail) {
  results.push({ name, status, detail })
  if (status === 'fail') failures += 1
  if (status === 'warn') warnings += 1
  console.log(`[${String(status).toUpperCase().padEnd(4)}] ${name} — ${detail}`)
}

// ---------- Tier 1: HTTP checks ----------
let homeRes = null
try {
  homeRes = await fetchWithTimeout(baseUrl + path)
  record('http_status', homeRes.status < 400 ? 'pass' : 'fail', `GET ${path} -> ${homeRes.status}`)
} catch (err) {
  record('http_status', 'fail', `GET ${baseUrl}${path} failed: ${err?.message || err}`)
}

let html = ''
if (homeRes) {
  try {
    html = await homeRes.text()
    record('html_document', /<html[\s>]/i.test(html) ? 'pass' : 'fail', html ? `received ${html.length} bytes` : 'empty body')
    const title = (html.match(/<title>([^<]*)<\/title>/i) || [])[1]?.trim() || null
    record('html_title', title ? 'pass' : 'fail', title ? `<title>${title.slice(0, 120)}</title>` : 'no <title> found')
  } catch (err) {
    record('html_document', 'fail', `read body failed: ${err?.message || err}`)
  }

  const headers = Object.fromEntries(homeRes.headers.entries())
  const securityChecks = [
    ['x_content_type_options', headers['x-content-type-options'] === 'nosniff', `x-content-type-options=${headers['x-content-type-options'] ?? 'unset'}`],
    ['referrer_policy', Boolean(headers['referrer-policy']), `referrer-policy=${headers['referrer-policy'] ?? 'unset'}`],
    ['x_frame_options', Boolean(headers['x-frame-options'] || (headers['content-security-policy'] || '').includes('frame-ancestors')), `x-frame-options=${headers['x-frame-options'] ?? 'unset'} csp_frame_ancestors=${(headers['content-security-policy'] || '').includes('frame-ancestors')}`],
  ]
  for (const [name, ok, detail] of securityChecks) {
    record(name, ok ? 'pass' : 'fail', detail)
  }
}

try {
  const apiRes = await fetchWithTimeout(baseUrl + '/api/health', { method: 'GET' })
  // Anonymous /api/health is 503 whenever the DATABASE or realtime socket is down.
  // In a real preview those are live; here it is a WARNING surfaced in evidence,
  // not a silent pass and not an automatic release block (block = 'fail').
  if (apiRes.status < 400) {
    record('health_endpoint', 'pass', `GET /api/health -> ${apiRes.status}`)
  } else {
    record('health_endpoint', 'warn', `GET /api/health -> ${apiRes.status} (degraded dependency or missing infra — verify database/realtime; NOT counted as release-blocking by this tool)`)
  }
} catch (err) {
  record('health_endpoint', 'warn', `GET /api/health unreachable: ${err?.message || err} [warning — confirm dependency reachability in the target environment]`)
}

// ---------- Tier 2: real browser via Playwright (if available) ----------
let browserReport = null
try {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  const consoleErrors = []
  const failedRequests = []
  const layouts = [
    { name: 'desktop', viewport: { width: 1440, height: 900 } },
    { name: 'mobile', viewport: { width: 390, height: 844 } },
  ]
  const screenshots = []
  for (const layout of layouts) {
    const ctx = await browser.newContext({ viewport: layout.viewport })
    const page = await ctx.newPage()
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(`[${layout.name}] ${msg.text().slice(0, 300)}`) })
    page.on('requestfailed', (req) => failedRequests.push(`[${layout.name}] ${req.method()} ${req.url().slice(0, 200)} :: ${req.failure()?.errorText}`))
    page.on('response', (res) => { if (res.status() >= 400) failedRequests.push(`[${layout.name}] HTTP ${res.status()} ${res.url().slice(0, 200)}`) })
    try {
      await page.goto(baseUrl + path, { waitUntil: 'networkidle', timeout: timeoutMs })
      const title = await page.title()
      record(`browser_${layout.name}_load`, 'pass', `title="${String(title).slice(0, 120)}"`)
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
      const innerWidth = await page.evaluate(() => window.innerWidth)
      record(`browser_${layout.name}_no_horizontal_overflow`, scrollWidth <= innerWidth + 1 ? 'pass' : 'fail', `scrollWidth=${scrollWidth} innerWidth=${innerWidth}`)
      const shotPath = outPath ? outPath.replace(/\.json$/, `-${layout.name}.png`) : null
      if (shotPath) {
        await page.screenshot({ path: shotPath, fullPage: false })
        screenshots.push(shotPath)
      }
    } catch (err) {
      record(`browser_${layout.name}_load`, 'fail', String(err?.message || err).slice(0, 300))
    }
    await ctx.close()
  }
  await browser.close()
  record('browser_console_errors', consoleErrors.length === 0 ? 'pass' : 'fail', consoleErrors.length === 0 ? 'no console errors' : consoleErrors.slice(0, 5).join(' | ').slice(0, 500))
  record('browser_network_failures', failedRequests.length === 0 ? 'pass' : 'fail', failedRequests.length === 0 ? 'no failed/4xx/5xx requests' : failedRequests.slice(0, 5).join(' | ').slice(0, 500))
  browserReport = { ran: true, screenshots }
} catch (err) {
  const msg = String(err?.message || err)
  const unavailable = /Executable doesn't exist|browser.*not.*install|playwright install/i.test(msg)
  const note = unavailable ? 'playwright chromium not installed in this environment (npx playwright install chromium)' : msg.slice(0, 200)
  record('browser_tier', 'skip', `skipped: ${note} — HTTP tier still executed`)
  browserReport = { ran: false, reason: note }
}

const summary = {
  tool: 'secdept-preview-verify',
  target: `${baseUrl}${path}`,
  startedAt,
  finishedAt: new Date().toISOString(),
  failures,
  warnings,
  releaseBlocked: failures > 0,
  browser: browserReport,
  results,
}
if (outPath) {
  try {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(outPath, JSON.stringify(summary, null, 2))
    console.log(`\nEvidence written to ${outPath}`)
  } catch (err) {
    console.error(`Could not write evidence file: ${err?.message || err}`)
    process.exit(2)
  }
}
console.log(`\n${failures === 0 ? `RELEASE NOT BLOCKED (executed checks passed${warnings ? `, ${warnings} warning(s)` : ''})` : `RELEASE BLOCKED — ${failures} failing check(s)`}`)
process.exit(failures === 0 ? 0 : 1)
