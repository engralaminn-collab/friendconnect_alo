import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  TYPED_MODEL_COLUMNS,
  typedDb,
  type AuditLogRow,
  type BlockRow,
  type TypedDbClient,
} from '../../src/lib/db-typed'

const req = createRequire(import.meta.url)
const meta = req('../../src/lib/schema-metadata.cjs')

test('TYPED_MODEL_COLUMNS matches canonical schema-metadata.cjs (SQLite/MySQL parity)', () => {
  const models = Object.keys(TYPED_MODEL_COLUMNS) as Array<keyof typeof TYPED_MODEL_COLUMNS>
  assert.ok(models.length >= 21, 'expected at least 21 typed models')

  for (const model of models) {
    const schemaDef = meta.EXPECTED_COLUMNS[model]
    assert.ok(schemaDef, `typed model '${model}' missing from canonical schema-metadata.cjs`)
    const expected = [...schemaDef.columns].sort()
    const declared = [...TYPED_MODEL_COLUMNS[model]].sort()
    assert.deepEqual(
      declared,
      expected,
      `typed column drift detected on model '${model}'`,
    )
  }
})

test('typedDb enforces compile-time column names and rejects unknown fields via tsc', () => {
  // Valid typed queries type-check cleanly
  const validAuditCreate: Parameters<TypedDbClient['auditLog']['create']>[0] = {
    data: { userId: 'u1', action: 'test', entity: 'doc', entityId: 'd1' },
  }
  const validBlockWhere: Parameters<TypedDbClient['block']['findFirst']>[0] = {
    where: { OR: [{ fromId: 'a', toId: 'b' }, { fromId: 'b', toId: 'a' }] },
  }
  assert.equal(validAuditCreate.data.userId, 'u1')
  assert.ok(validBlockWhere?.where?.OR)
  assert.ok(typeof typedDb === 'object')

  // Negative compile-time assertions: incorrect property names MUST fail TypeScript!
  const _badAuditCheck = (row: Pick<AuditLogRow, 'userId' | 'action'>) => {
    // @ts-expect-error AuditLog uses userId, NOT actorId
    return row.actorId
  }
  const _badBlockCheck = (row: Pick<BlockRow, 'fromId' | 'toId'>) => {
    // @ts-expect-error Block uses fromId/toId, NOT blockerId
    return row.blockerId
  }
  assert.equal(typeof _badAuditCheck, 'function')
  assert.equal(typeof _badBlockCheck, 'function')
})
