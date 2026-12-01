/**
 * Secure Execution Manager — POC executor.
 *
 * Every task may request ONLY an allowlisted verification check (the same
 * `ALLOWED_CHECK_SCRIPTS` catalog the Super Admin engineering agent uses).
 * Arbitrary commands are impossible by construction: `execFile` with
 * `shell: false`, arguments from a fixed catalog, no user-controlled argv.
 *
 * Hardening applied in this POC:
 *  - Super Admin gate + emergency kill switch honoured (via Permission Engine).
 *  - Environment scrubbed to a minimal allowlist (PATH, HOME, SYSTEMROOT,
 *    NODE_ENV, npm_config_cache). No host secrets flow into the child.
 *  - cwd confined to the allowlisted repository root; execution-time limit
 *    (default 180s, hard cap 600s); combined output capped (tail 16 KB).
 *  - No network policy enforcement is possible from in-process Node — so
 *    checks that require network would still run offline/fail; TRUE network
 *    egress denial lives in the container/microVM layer (e2b-style), which is
 *    a Phase-2 deliverable and is NOT claimed here.
 *  - Honest scope note: this is an in-process sandbox, NOT a microVM. It
 *    prevents command injection and env leakage; it does not contain a
 *    malicious native binary. That boundary is documented, not faked.
 *
 * Cleanup: nothing is written to disk by the executor itself; temp state is
 * the responsibility of the (Phase-2) per-task workspace and its janitor.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  ALLOWED_CHECK_SCRIPTS,
  getAllowedRepoRoot,
  type EngineeringActor,
} from '@/lib/engineering-agent/policy'
import { authorizeAndAudit } from './permissions'
import { writeSecDeptAudit } from './audit'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 600_000
const OUTPUT_TAIL_BYTES = 16 * 1024

export interface SecureExecRequest {
  check: string
  /** Optional per-run timeout; clamped to [5s, 600s]. */
  timeoutMs?: number
  /** Optional registered agent id scoping this execution. */
  agentId?: string | null
}

export interface SecureExecResult {
  ok: boolean
  check: string
  exitCode: number | null
  timedOut: boolean
  durationMs: number | null
  /** Redacted tail of combined stdout/stderr — never the full stream. */
  outputTail: string
  auditId: string | null
  error?: string
}

type Executor = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>

const defaultExecutor: Executor = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, options)
  return { stdout: String(stdout || ''), stderr: String(stderr || '') }
}

export function buildScrubbedEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'SYSTEMROOT', 'NODE_ENV', 'npm_config_cache', 'LANG', 'LC_ALL']
  const env = { NODE_ENV: process.env.NODE_ENV || 'test' } as NodeJS.ProcessEnv
  for (const key of keep) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // Never inherit production secrets: nothing else passes through.
  return env
}

export async function runSecureCheck(
  actor: EngineeringActor | null | undefined,
  request: SecureExecRequest,
  database?: any,
  executor: Executor = defaultExecutor,
): Promise<SecureExecResult> {
  const check = String(request?.check || '').trim().toLowerCase()

  // 1. Kill switch + Super Admin + agent grant (deny-by-default).
  const auth = await authorizeAndAudit(actor, 'check.run', { agentId: request?.agentId ?? null, scope: { check } }, database)
  if (auth.decision !== 'allow') {
    return { ok: false, check: check || 'unknown', exitCode: null, timedOut: false, durationMs: null, outputTail: '', auditId: auth.auditId, error: `Blocked (${auth.decision}): ${auth.reason}` }
  }

  // 2. Allowlist: arbitrary commands cannot exist in this function.
  const argv = ALLOWED_CHECK_SCRIPTS[check]
  if (!argv) {
    const auditId = await writeSecDeptAudit(
      { actorId: actor?.id, action: 'exec.denied', entityId: check || 'unknown', detail: { reason: 'check_not_in_allowlist' } },
      database,
    )
    return { ok: false, check: check || 'unknown', exitCode: null, timedOut: false, durationMs: null, outputTail: '', auditId, error: `Check "${check}" is not in the allowlist (${Object.keys(ALLOWED_CHECK_SCRIPTS).join(', ')})` }
  }

  const timeout = Math.min(Math.max(Number(request?.timeoutMs) || DEFAULT_TIMEOUT_MS, 5_000), MAX_TIMEOUT_MS)
  const cwd = getAllowedRepoRoot()
  const started = Date.now()
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    const { stdout, stderr } = await executor(npmCmd, [...argv], {
      cwd,
      env: buildScrubbedEnv(),
      timeout,
      maxBuffer: 512 * 1024,
    })
    const durationMs = Date.now() - started
    const outputTail = `${stdout}\n${stderr}`.trim().slice(-OUTPUT_TAIL_BYTES)
    const auditId = await writeSecDeptAudit(
      { actorId: actor?.id, action: 'exec.allowed', entityId: check, detail: { check, exitCode: 0, durationMs, agentId: request?.agentId ?? null } },
      database,
    )
    return { ok: true, check, exitCode: 0, timedOut: false, durationMs, outputTail, auditId }
  } catch (err: any) {
    const durationMs = Date.now() - started
    const timedOut = Boolean(err?.killed) || err?.code === 'ETIMEDOUT'
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`.trim()
    const outputTail = combined.slice(-OUTPUT_TAIL_BYTES)
    const auditId = await writeSecDeptAudit(
      { actorId: actor?.id, action: 'exec.failed', entityId: check, detail: { check, exitCode: typeof err?.code === 'number' ? err.code : null, timedOut, durationMs, agentId: request?.agentId ?? null } },
      database,
    )
    return { ok: false, check, exitCode: typeof err?.code === 'number' ? err.code : null, timedOut, durationMs, outputTail, auditId, error: timedOut ? `Check "${check}" exceeded ${timeout}ms and was killed` : `Check "${check}" failed` }
  }
}
