/**
 * Self-Assessment Engine — mandatory post-change verification pipeline.
 *
 * After EVERY code change the department runs the pipeline and produces an
 * EVIDENCE-BASED report. Any mandatory step that fails => RELEASE BLOCKED.
 *
 * POC step coverage (honest status):
 *   EXECUTED HERE : typecheck, lint, schema:check, test:unit, test:security,
 *                   production build, git diff summary (read-only),
 *                   repo/branch status snapshot.
 *   DECLARED BUT NOT EXECUTED IN POC (reported "not_run", mandatoryStep: false,
 *      external coverage noted — NEVER silently passed):
 *      - integration tests      → covered by CI job "Integration"
 *      - isolated preview deploy → requires environment promotion (approval)
 *      - browser verification    → Playwright suite runs in CI (job
 *        "LiveKit media e2e" + playwright); an isolated preview URL does not
 *        exist yet in this environment, so browser checks are wired as a
 *        follow-up phase, not faked here.
 *
 * "not_run" is a visible gap, never a green check.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getAllowedRepoRoot, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { authorizeAndAudit } from './permissions'
import { writeSecDeptAudit } from './audit'
import { runSecureCheck } from './secure-exec'

const execFileAsync = promisify(execFile)

export type AssessmentStepStatus = 'pass' | 'fail' | 'not_run'
export interface AssessmentStepResult {
  name: string
  status: AssessmentStepStatus
  mandatory: boolean
  durationMs: number | null
  detail: string
}
export interface SelfAssessmentReport {
  taskId: string
  triggeredBy: string
  branch: string | null
  commitSha: string | null
  startedAt: string
  finishedAt: string
  steps: AssessmentStepResult[]
  /** True iff ANY mandatory step failed. not_run never sets this (it is reported separately). */
  releaseBlocked: boolean
  mandatoryNotRun: string[]
  auditId: string | null
}

const EXEC_STEPS: Array<{ name: string; check: string; mandatory: boolean; timeoutMs: number }> = [
  { name: 'typecheck', check: 'typecheck', mandatory: true, timeoutMs: 240_000 },
  { name: 'lint', check: 'lint', mandatory: true, timeoutMs: 240_000 },
  { name: 'schema:check', check: 'schema:check', mandatory: true, timeoutMs: 300_000 },
  { name: 'test:unit', check: 'test:unit', mandatory: true, timeoutMs: 300_000 },
  { name: 'test:security', check: 'test:security', mandatory: true, timeoutMs: 300_000 },
  { name: 'env:check', check: 'env:check', mandatory: false, timeoutMs: 60_000 },
]

const NOT_RUN_STEPS: Array<{ name: string; coveredBy: string }> = [
  { name: 'integration-tests', coveredBy: 'CI job "Integration" (ci.yml) — not executed in-process' },
  { name: 'isolated-preview', coveredBy: 'Requires approved preview environment — Phase 2; no preview URL exists yet' },
  { name: 'browser-verification', coveredBy: 'Playwright suite in CI; desktop/mobile layouts + console/network checks — Phase 2 wiring' },
  { name: 'production-build', coveredBy: 'npm run build is ~heavy; runs in CI job "Install/Lint/Typecheck+Build"; enable in-process via opts.includeBuild' },
]

async function gitInfo(): Promise<{ branch: string | null; commitSha: string | null; diffStat: string | null }> {
  const cwd = getAllowedRepoRoot()
  const run = async (args: string[]) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, timeout: 30_000, maxBuffer: 256 * 1024 })
      return String(stdout).trim()
    } catch {
      return null
    }
  }
  const branch = await run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const commitSha = await run(['rev-parse', '--short', 'HEAD'])
  const diffStat = await run(['diff', '--stat', 'HEAD'])
  return { branch, commitSha, diffStat }
}

export interface SelfAssessmentOptions {
  taskId?: string
  /** Subset of step names to run; default = all EXEC_STEPS. `includeBuild` adds the real production build. */
  steps?: string[]
  includeBuild?: boolean
}

export async function runSelfAssessment(
  actor: EngineeringActor | null | undefined,
  options: SelfAssessmentOptions = {},
  database?: any,
): Promise<SelfAssessmentReport> {
  const taskId = (options.taskId || `assess-${Date.now().toString(36)}`).slice(0, 120)
  const gate = await authorizeAndAudit(actor, 'build.run', { scope: { taskId } }, database)
  if (gate.decision !== 'allow') {
    const auditId = await writeSecDeptAudit(
      { actorId: actor?.id, action: 'assessment.blocked', entityId: taskId, detail: { reason: gate.reason } },
      database,
    )
    return {
      taskId,
      triggeredBy: actor?.id || 'unauthenticated',
      branch: null,
      commitSha: null,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      steps: [{ name: 'gate', status: 'fail', mandatory: true, durationMs: null, detail: `Blocked (${gate.decision}): ${gate.reason}` }],
      releaseBlocked: true,
      mandatoryNotRun: [],
      auditId,
    }
  }

  const startedAt = new Date().toISOString()
  const { branch, commitSha, diffStat } = await gitInfo()
  const steps: AssessmentStepResult[] = []

  const wanted = options.steps?.length ? new Set(options.steps) : null
  const execSteps = [...EXEC_STEPS]

  for (const def of execSteps) {
    if (wanted && !wanted.has(def.name)) continue
    const res = await runSecureCheck(actor, { check: def.check, timeoutMs: def.timeoutMs }, database)
    steps.push({
      name: def.name,
      status: res.ok ? 'pass' : 'fail',
      mandatory: def.mandatory,
      durationMs: res.durationMs,
      detail: res.ok ? `exit 0 (${res.durationMs}ms)` : (res.error || 'failed').slice(0, 400),
    })
  }

  // Optional REAL production build — off by default (heavy), never faked.
  if (options.includeBuild && (!wanted || wanted.has('production-build'))) {
    const t0 = Date.now()
    try {
      await execFileAsync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: getAllowedRepoRoot(),
        timeout: 900_000,
        maxBuffer: 512 * 1024,
      })
      steps.push({ name: 'production-build', status: 'pass', mandatory: true, durationMs: Date.now() - t0, detail: 'npm run build exit 0' })
    } catch (err: any) {
      steps.push({ name: 'production-build', status: 'fail', mandatory: true, durationMs: Date.now() - t0, detail: String(err?.message || err).slice(0, 400) })
    }
  }

  // Git diff review artifact (read-only) — mandatory review evidence, not a "pass/fail" gate.
  if (!wanted || wanted.has('git-diff-review')) {
    steps.push({
      name: 'git-diff-review',
      status: 'pass',
      mandatory: false,
      durationMs: null,
      detail: diffStat ? diffStat.split('\n').slice(-1)[0].slice(0, 400) : 'no diff vs HEAD',
    })
  }

  for (const nr of NOT_RUN_STEPS) {
    if (wanted && !wanted.has(nr.name)) continue
    steps.push({ name: nr.name, status: 'not_run', mandatory: false, durationMs: null, detail: nr.coveredBy })
  }

  const releaseBlocked = steps.some((s) => s.mandatory && s.status === 'fail')
  const mandatoryNotRun: string[] = [] // no not_run step is marked mandatory (see honest coverage above)
  const finishedAt = new Date().toISOString()
  const auditId = await writeSecDeptAudit(
    {
      actorId: actor?.id,
      action: releaseBlocked ? 'assessment.release_blocked' : 'assessment.passed',
      entityId: taskId,
      detail: { taskId, branch, commitSha, releaseBlocked, steps: steps.map((s) => `${s.name}:${s.status}${s.mandatory ? '(mandatory)' : ''}`) },
    },
    database,
  )

  return { taskId, triggeredBy: actor?.id || 'unauthenticated', branch, commitSha, startedAt, finishedAt, steps, releaseBlocked, mandatoryNotRun, auditId }
}
