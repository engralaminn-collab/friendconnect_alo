import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  engageEmergencyKillSwitch,
  isStrictSuperAdmin,
  redactSecrets,
  resetRuntimeKillSwitchForTest,
  resolveSafeRepoPath,
} from '../../src/lib/engineering-agent/policy'
import { executeEngineeringAgentTool } from '../../src/lib/engineering-agent/tools'

const req = createRequire(import.meta.url)

test('Engineering agent enforces strict Super Admin isolation (denies user, regular admin, Jara AI, and anonymous)', async () => {
  assert.equal(isStrictSuperAdmin(null), false)
  assert.equal(isStrictSuperAdmin({ id: 'u1', role: 'user' }), false)
  assert.equal(isStrictSuperAdmin({ id: 'u2', role: 'admin' }), false)
  assert.equal(isStrictSuperAdmin({ id: 'jara-ai-system-001', role: 'superadmin', username: 'jara' }), false)
  assert.equal(isStrictSuperAdmin({ id: 'u3', role: 'superadmin', isAI: true }), false)
  assert.equal(isStrictSuperAdmin({ id: 'sa1', role: 'superadmin' }), true)
  assert.equal(isStrictSuperAdmin({ id: 'sa2', role: 'SUPER_ADMIN' }), true)
})

test('Engineering agent blocks secret files, path traversal, .env, .git, and redacts leaked secrets', () => {
  assert.throws(() => resolveSafeRepoPath('../../etc/passwd'), /escapes|restricted|Absolute/i)
  assert.throws(() => resolveSafeRepoPath('/etc/passwd'), /Absolute/i)
  assert.throws(() => resolveSafeRepoPath('.env'), /restricted/i)
  assert.throws(() => resolveSafeRepoPath('.env.production'), /restricted/i)
  assert.throws(() => resolveSafeRepoPath('.git/config'), /restricted/i)
  assert.throws(() => resolveSafeRepoPath('prisma/dev.db'), /restricted/i)
  assert.throws(() => resolveSafeRepoPath('certs/server.pem'), /restricted/i)

  const okPath = resolveSafeRepoPath('package.json')
  assert.ok(okPath.endsWith('package.json'))

  const redacted = redactSecrets('OPENAI_API_KEY=sk-1234567890abcdef1234567890 DATABASE_URL=mysql://root:pass@db/fc')
  assert.ok(!redacted.includes('sk-1234567890abcdef'))
  assert.ok(!redacted.includes('mysql://root:pass'))
  assert.match(redacted, /\[REDACTED\]/)
})

test('Engineering agent fail-closes by default, obeys emergency kill switch, rejects disallowed tools, creates human-gated patch proposals, and logs immutable AuditLog records', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-eng-agent-'))
  const dbPath = path.join(tmpDir, 'audit.db')
  const prevDb = process.env.DATABASE_URL
  const prevEnabled = process.env.ENGINEERING_AGENT_ENABLED
  const prevKill = process.env.ENGINEERING_AGENT_KILL_SWITCH

  process.env.DATABASE_URL = `file:${dbPath}`
  delete process.env.ENGINEERING_AGENT_ENABLED
  delete process.env.ENGINEERING_AGENT_KILL_SWITCH
  resetRuntimeKillSwitchForTest()

  const runtimePath = path.resolve(process.cwd(), 'src/lib/db-runtime.js')
  delete req.cache[runtimePath]
  const { prisma: testDb } = req(runtimePath)

  const saRow = await testDb.user.create({
    data: { email: 'sa-eng@test.invalid', username: 'saeng', name: 'Super Owner', role: 'superadmin', passwordHash: 'h' },
  })
  const adminRow = await testDb.user.create({
    data: { email: 'admin-eng@test.invalid', username: 'admineng', name: 'Mod Admin', role: 'admin', passwordHash: 'h' },
  })
  const superAdmin = { id: saRow.id, role: 'superadmin', username: saRow.username }
  const regularAdmin = { id: adminRow.id, role: 'admin', username: adminRow.username }

  try {
    // Regular admin denied
    await assert.rejects(
      executeEngineeringAgentTool(regularAdmin, { tool: 'repo.list_files' }, testDb),
      /Forbidden/,
    )

    // Fail-closed when ENGINEERING_AGENT_ENABLED is unset
    await assert.rejects(
      executeEngineeringAgentTool(superAdmin, { tool: 'repo.list_files' }, testDb),
      /disabled/i,
    )

    // Enable agent
    process.env.ENGINEERING_AGENT_ENABLED = 'true'

    // Unknown / dangerous tools denied
    await assert.rejects(
      executeEngineeringAgentTool(superAdmin, { tool: 'shell.exec', args: { cmd: 'rm -rf /' } }, testDb),
      /not permitted/i,
    )
    await assert.rejects(
      executeEngineeringAgentTool(superAdmin, { tool: 'checks.run_allowlisted', args: { check: 'deploy:prod' } }, testDb),
      /not in allowlist/i,
    )

    // Scoped read-only tools succeed
    const listRes = await executeEngineeringAgentTool(
      superAdmin,
      { tool: 'repo.list_files', args: { dir: 'src/lib/engineering-agent', limit: 20 } },
      testDb,
    )
    assert.equal(listRes.ok, true)
    assert.ok(listRes.auditId)

    const readRes = await executeEngineeringAgentTool(
      superAdmin,
      { tool: 'repo.read_file', args: { path: 'package.json' } },
      testDb,
    )
    assert.equal(readRes.ok, true)
    assert.match(String((readRes.data as any).content), /"name": "friendconnect"/)

    const searchRes = await executeEngineeringAgentTool(
      superAdmin,
      { tool: 'repo.search_code', args: { dir: 'src/lib/engineering-agent', query: 'engageEmergencyKillSwitch' } },
      testDb,
    )
    assert.ok((searchRes.data as any).matchCount >= 1)

    // Patch proposal requires human approval and NEVER mutates files
    const propRes = await executeEngineeringAgentTool(
      superAdmin,
      {
        tool: 'patch.propose',
        args: {
          path: 'README.md',
          summary: 'Clarify runbook step',
          unifiedDiff: '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new',
        },
      },
      testDb,
    )
    assert.equal((propRes.data as any).applied, false)
    assert.equal((propRes.data as any).requiresHumanApproval, true)
    assert.equal((propRes.data as any).status, 'pending_human_approval')

    // Emergency kill switch immediately halts even Super Admin
    engageEmergencyKillSwitch('Suspicious activity detected')
    await assert.rejects(
      executeEngineeringAgentTool(superAdmin, { tool: 'repo.read_file', args: { path: 'package.json' } }, testDb),
      /kill switch/i,
    )

    // Immutable AuditLog records captured every allowed, denied, and kill-switched call
    const logs = await testDb.auditLog.findMany({
      where: { action: { startsWith: 'eng_agent.' } },
    })
    assert.ok(logs.length >= 8, `expected >= 8 audit entries, got ${logs.length}`)
    assert.ok(logs.some((l: any) => l.action.endsWith('.denied')))
    assert.ok(logs.some((l: any) => l.action.endsWith('.allowed')))
    assert.ok(logs.some((l: any) => l.action.endsWith('.kill_switched')))
  } finally {
    resetRuntimeKillSwitchForTest()
    delete req.cache[runtimePath]
    if (prevDb === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDb
    if (prevEnabled === undefined) delete process.env.ENGINEERING_AGENT_ENABLED
    else process.env.ENGINEERING_AGENT_ENABLED = prevEnabled
    if (prevKill === undefined) delete process.env.ENGINEERING_AGENT_KILL_SWITCH
    else process.env.ENGINEERING_AGENT_KILL_SWITCH = prevKill
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
