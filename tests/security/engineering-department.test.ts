import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  engageEmergencyKillSwitch,
  resetRuntimeKillSwitchForTest,
} from '../../src/lib/engineering-agent/policy'
import {
  assertBrowserAgentScope,
  assertCodingAgentScope,
  findAgent,
  listAgents,
  registerAgent,
  resetRegistryForTest,
  suspendAgent,
} from '../../src/lib/secure-engineering/registry'
import { evaluateEngineeringAction, APPROVAL_REQUIRED_ACTIONS } from '../../src/lib/secure-engineering/permissions'
import { runSecureCheck } from '../../src/lib/secure-engineering/secure-exec'
import { evaluateCorrectionVerdict } from '../../src/lib/secure-engineering/self-correction'
import { recordEvidence, queryEvidence } from '../../src/lib/secure-engineering/evidence'
import { requestApproval, decideApproval, listPendingApprovals } from '../../src/lib/secure-engineering/approvals'
import { isDeptSmsCommand, runSuperAdminDeptCommand } from '../../src/lib/secure-engineering/sms-commands'

const req = createRequire(import.meta.url)

function setupTestDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dept-'))
  const dbPath = path.join(tmpDir, 'audit.db')
  process.env.DATABASE_URL = `file:${dbPath}`
  resetRuntimeKillSwitchForTest()
  delete process.env.ENGINEERING_AGENT_KILL_SWITCH
  const runtimePath = path.resolve(process.cwd(), 'src/lib/db-runtime.js')
  delete req.cache[runtimePath]
  const { prisma } = req(runtimePath)
  return { tmpDir, db: prisma, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) }
}

const SUPER = { id: 'sa-dept-test-001', role: 'superadmin', username: 'sadepty' }
const ADMIN = { id: 'admin-dept-test-001', role: 'admin', username: 'admindept' }

async function withDb(fn: (db: any) => Promise<void>) {
  const env = setupTestDb()
  process.env.ENGINEERING_AGENT_ENABLED = 'true'
  try {
    await fn(env.db)
  } finally {
    resetRuntimeKillSwitchForTest()
    delete process.env.ENGINEERING_AGENT_ENABLED
    delete process.env.DATABASE_URL
    resetRegistryForTest()
    env.cleanup()
  }
}

test('Permission engine: deny-by-default, approval-required actions, kill switch, out-of-scope alerting', async () => {
  resetRegistryForTest()
  const prevEnabled = process.env.ENGINEERING_AGENT_ENABLED
  process.env.ENGINEERING_AGENT_ENABLED = 'true'
  // Unknown actions denied by default
  const unknown = evaluateEngineeringAction(SUPER, 'terminal.exec_arbitrary_shell')
  assert.equal(unknown.decision, 'deny')
  assert.equal(unknown.alert, true)

  // Every mandate-critical action requires human approval — never auto-allow
  for (const action of APPROVAL_REQUIRED_ACTIONS) {
    const d = evaluateEngineeringAction(SUPER, action)
    assert.equal(d.decision, 'require_approval', `${action} must require approval`)
    assert.equal(d.alert, true)
  }

  // Non-superadmin denied even for innocuous reads
  assert.equal(evaluateEngineeringAction(ADMIN, 'repo.read').decision, 'deny')
  assert.equal(evaluateEngineeringAction({ id: 'jara-ai-system-001', role: 'superadmin', isAI: false }, 'repo.read').decision, 'deny')

  // Kill switch denies everything, including allowlisted checks
  engageEmergencyKillSwitch('test kill')
  const killed = evaluateEngineeringAction(SUPER, 'repo.read')
  assert.equal(killed.decision, 'deny')
  assert.equal(killed.killSwitched, true)
  assert.equal(killed.alert, true)
  resetRuntimeKillSwitchForTest()
  if (prevEnabled === undefined) delete process.env.ENGINEERING_AGENT_ENABLED
  else process.env.ENGINEERING_AGENT_ENABLED = prevEnabled
  resetRegistryForTest()
})

test('Registry: deny-by-default allowlists, scope assertions, suspension, model env-name enforcement', async () => {
  resetRegistryForTest()
  await withDb(async (db) => {
    const { agent } = await registerAgent(SUPER, {
      kind: 'coding',
      name: 'Unit Test Coder',
      allowedRepos: ['engralaminn-collab/friendconnect_alo'],
      allowedBranches: ['arena/'],
      allowedFileGlobs: ['src/lib/**', 'tests/**'],
      allowedChecks: ['typecheck'],
    }, db)

    assert.deepEqual(findAgent(agent.id)?.allowedRepos, ['engralaminn-collab/friendconnect_alo'])
    assert.equal(listAgents('coding').length, 1)

    // In-scope
    const inScope = assertCodingAgentScope(agent, { repo: 'engralaminn-collab/friendconnect_alo', branch: 'arena/ab5255d9', filePath: 'src/lib/secure-engineering/registry.ts' })
    assert.equal(inScope.ok, true)

    // Out-of-scope: repo, branch, file glob
    assert.equal(assertCodingAgentScope(agent, { repo: 'someone/else' }).ok, false)
    assert.equal(assertCodingAgentScope(agent, { repo: 'engralaminn-collab/friendconnect_alo', branch: 'main' }).ok, false)
    assert.equal(assertCodingAgentScope(agent, { repo: 'engralaminn-collab/friendconnect_alo', filePath: 'prisma/schema.prisma' }).ok, false)

    // Unregistered agent: zero authority
    assert.equal(assertCodingAgentScope(null, { repo: 'engralaminn-collab/friendconnect_alo' }).ok, false)

    // Raw model keys rejected — only env-var NAMES accepted
    await assert.rejects(
      registerAgent(SUPER, { kind: 'coding', name: 'Bad Key Agent', model: { provider: 'openai', model: 'gpt-5', credentialEnvVar: 'sk-abc1234567890abcdef' } }, db),
      /ENV VAR NAME/,
    )
    const { agent: good } = await registerAgent(SUPER, { kind: 'coding', name: 'Good Agent', model: { provider: 'openai', model: 'gpt-5', credentialEnvVar: 'OPENAI_API_KEY' } }, db)
    assert.equal(good.model?.credentialEnvVar, 'OPENAI_API_KEY')

    // Suspension removes scope
    await suspendAgent(SUPER, agent.id, db)
    assert.equal(assertCodingAgentScope(findAgent(agent.id), { repo: 'engralaminn-collab/friendconnect_alo' }).ok, false)
  })
  resetRegistryForTest()
})

test('Browser agent scope: origin allowlist exact-match; schemes other than http(s) rejected', async () => {
  resetRegistryForTest()
  await withDb(async (db) => {
    const { agent } = await registerAgent(SUPER, {
      kind: 'browser',
      name: 'Preview Verifier',
      allowedUrls: ['https://staging.example.com'],
    }, db)
    assert.equal(assertBrowserAgentScope(agent, 'https://staging.example.com/path?q=1').ok, true)
    assert.equal(assertBrowserAgentScope(agent, 'https://evil-staging.example.com').ok, false)
    assert.equal(assertBrowserAgentScope(agent, 'https://staging.example.com.evil.com').ok, false)
    assert.equal(assertBrowserAgentScope(agent, 'file:///etc/passwd').ok, false)
    assert.equal(assertBrowserAgentScope(agent, 'javascript:alert(1)').ok, false)
  })
  resetRegistryForTest()
})

test('Secure execution: arbitrary commands impossible, allowlist enforced, injected executor invoked for allowlisted checks', async () => {
  await withDb(async (db) => {
    // Non-allowlisted check rejected before any process spawns
    const rejected = await runSecureCheck(SUPER, { check: 'deploy:prod' }, db)
    assert.equal(rejected.ok, false)
    assert.match(String(rejected.error), /not in the allowlist/i)

    // Allowlisted check routed to executor (injected fake — no real npm spawn)
    let seenFile = ''
    let seenArgs: string[] = []
    const fake = async (file: string, args: string[]) => { seenFile = file; seenArgs = args; return { stdout: 'ok out', stderr: '' } }
    const res = await runSecureCheck(SUPER, { check: 'typecheck' }, db, fake as any)
    assert.equal(res.ok, true)
    assert.equal(res.exitCode, 0)
    assert.match(seenFile, /^npm/)
    assert.deepEqual(seenArgs, ['run', 'typecheck'])

    // Kill switch blocks even before allowlist evaluation
    engageEmergencyKillSwitch('exec kill')
    const blocked = await runSecureCheck(SUPER, { check: 'typecheck' }, db, fake as any)
    assert.equal(blocked.ok, false)
    assert.match(String(blocked.error), /Blocked/)
    resetRuntimeKillSwitchForTest()
  })
})

test('Approval workflow: request -> pending -> human decision; decisions immutable and never auto-execute', async () => {
  await withDb(async (db) => {
    const reqRes = await requestApproval(SUPER, { action: 'deploy.production', taskId: 'task-123', summary: 'Promote release candidate to production' }, db)
    assert.equal(reqRes.ok, true)
    const approvalId = reqRes.approvalId!

    const pending = await listPendingApprovals(SUPER, db)
    assert.equal(pending.ok, true)
    assert.ok(pending.pending.some((p: any) => p.approvalId === approvalId))

    // Non-superadmin cannot decide
    const forbidden = await decideApproval(ADMIN, { approvalId, decision: 'granted' }, db)
    assert.equal(forbidden.ok, false)

    // Human grants
    const granted = await decideApproval(SUPER, { approvalId, decision: 'granted', reason: 'release window 01:00 UTC' }, db)
    assert.equal(granted.ok, true)

    // Already decided — second decision rejected
    const twice = await decideApproval(SUPER, { approvalId, decision: 'denied' }, db)
    assert.equal(twice.ok, false)

    // Non-approval-required action cannot become an approval request
    const badReq = await requestApproval(SUPER, { action: 'repo.read', summary: 'nope' }, db)
    assert.equal(badReq.ok, false)

    const pendingAfter = await listPendingApprovals(SUPER, db)
    assert.ok(!pendingAfter.pending.some((p: any) => p.approvalId === approvalId))
  })
})

test('Self-correction: bounded retries, mandatory human triggers win over retry budget', async () => {
  await withDb(async (db) => {
    const retry = await evaluateCorrectionVerdict(SUPER, { signature: 'typecheck:TS2322', step: 'typecheck', repeatedFailureCount: 0, rootCauseEstablished: true }, { maxRetries: 3, taskId: 'task-sc-1' }, db)
    assert.equal(retry.action, 'retry')
    assert.equal(retry.humanInterventionRequired, false)

    const repeated = await evaluateCorrectionVerdict(SUPER, { signature: 'typecheck:TS2322', step: 'typecheck', repeatedFailureCount: 2, rootCauseEstablished: true }, { maxRetries: 3, taskId: 'task-sc-1' }, db)
    assert.equal(repeated.action, 'stop_human_required')
    assert.ok(repeated.triggers.includes('same_failure_repeated'))

    for (const flag of ['affectsProductionData', 'requiresPrivilegedAccess', 'exceedsScope'] as const) {
      const v = await evaluateCorrectionVerdict(SUPER, { signature: 'x', step: 'migration', repeatedFailureCount: 0, rootCauseEstablished: true, [flag]: true } as any, { maxRetries: 3, taskId: 'task-sc-2' }, db)
      assert.equal(v.action, 'stop_human_required')
    }
    const noRoot = await evaluateCorrectionVerdict(SUPER, { signature: 'y', step: 'build', repeatedFailureCount: 0, rootCauseEstablished: false }, { maxRetries: 3, taskId: 'task-sc-3' }, db)
    assert.equal(noRoot.action, 'stop_human_required')
    assert.ok(noRoot.triggers.includes('root_cause_not_established'))
  })
})

test('Evidence centre: records persist with full provenance and are queryable per task; secrets redacted', async () => {
  await withDb(async (db) => {
    const rec = await recordEvidence(SUPER, {
      kind: 'test_result',
      taskId: 'task-ev-1',
      agentId: 'dept-coding-x',
      repo: 'engralaminn-collab/friendconnect_alo',
      branch: 'arena/ab5255d9-friendconnect-alo',
      commitSha: '0cbd74e',
      modifiedFiles: ['src/lib/secure-engineering/secret-leak.txt'],
      commands: ['npm run typecheck'],
      browserUrls: ['https://staging.example.com/home'],
      testResults: [{ name: 'typecheck', status: 'pass' }],
      summary: 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz1234 passed typecheck',
    }, db)
    assert.equal(rec.ok, true)
    assert.ok(rec.evidenceId)

    const res = await queryEvidence(SUPER, { taskId: 'task-ev-1' }, db)
    assert.equal(res.ok, true)
    const found = res.records.find((r: any) => r.id === rec.evidenceId)
    assert.ok(found, 'evidence record must be retrievable')
    assert.equal(found.action, 'secdept.evidence.test_result')
    assert.ok(!JSON.stringify(found).includes('sk-abcdefghijklmnopqrstuvwxyz1234'), 'secret must be redacted from stored evidence')

    // Non-superadmin cannot record or query
    assert.equal((await recordEvidence(ADMIN, { kind: 'test_result', taskId: 't', summary: 'x' }, db)).ok, false)
    assert.equal((await queryEvidence(ADMIN, { taskId: 't' }, db)).ok, false)
  })
})

test('Department SMS bridge: Super Admin-only, read-mostly, deny path audited', async () => {
  assert.equal(isDeptSmsCommand('/dept status'), true)
  assert.equal(isDeptSmsCommand('DEPT agents'), true)
  assert.equal(isDeptSmsCommand('/agent status'), false)

  await withDb(async (_db) => {
    resetRegistryForTest()
    const denied = await runSuperAdminDeptCommand(ADMIN, '/dept status', 'chat', ADMIN.id)
    assert.equal(denied.authorized, false)

    process.env.ENGINEERING_AGENT_ENABLED = 'true'
    const status = await runSuperAdminDeptCommand(SUPER, '/dept status', 'chat', SUPER.id)
    assert.equal(status.authorized, true)
    assert.match(status.reply, /Department status/i)

    const help = await runSuperAdminDeptCommand(SUPER, '/dept help', 'chat', SUPER.id)
    assert.match(help.reply, /Secure Agent Department/)

    const unknown = await runSuperAdminDeptCommand(SUPER, '/dept frobnicate', 'chat', SUPER.id)
    assert.equal(unknown.ok, false)
  })
  resetRegistryForTest()
})
