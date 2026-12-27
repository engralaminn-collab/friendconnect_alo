#!/usr/bin/env node
/**
 * FriendConnect — 2FA account audit & safe recovery
 *
 * Read-only by default. Reports accounts whose two-factor state cannot
 * actually be satisfied at sign-in, which is the failure mode that locks an
 * owner out of their own account:
 *
 *   - enabled with a confirmed secret            → healthy (TOTP works)
 *   - enabled with remaining backup codes         → recoverable (backup code works)
 *   - enabled with no confirmed secret and no backup codes → LOCKED OUT
 *
 * `--remediate` flips only the boolean/2FA columns for locked-out accounts
 * (twoFactorEnabled = 0 and clears the 2FA material). It never deletes or
 * rewrites users, messages, conversations, files, or any other row: the
 * account keeps all of its data and goes back to password-only sign-in.
 *
 * Usage:
 *   node scripts/audit-2fa-accounts.mjs [--remediate] [--json]
 *
 * MySQL/MariaDB: this script reads SQLite directly. For a MySQL deployment,
 * print the same report with the SQL emitted below (the app's own Prisma
 * migration already adds every 2FA column).
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { loadEnv } = require('./load-env.cjs')
loadEnv(path.resolve(process.cwd()))

function parseArgs(argv) {
  const opts = { remediate: false, json: false }
  for (const arg of argv) {
    if (arg === '--remediate') opts.remediate = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/audit-2fa-accounts.mjs [--remediate] [--json]')
      process.exit(0)
    } else {
      console.error(`Unknown argument: ${arg}`)
      process.exit(2)
    }
  }
  return opts
}

function normalise(row) {
  const text = (v) => (v == null ? '' : String(v).trim())
  return {
    id: text(row.id),
    username: text(row.username),
    email: text(row.email),
    twoFactorEnabled: Number(row.twoFactorEnabled) === 1,
    hasConfirmedSecret: text(row.twoFactorConfirmedSecret).length > 0,
    hasPendingSecret: text(row.twoFactorSecret).length > 0,
    hasBackupCodes: text(row.twoFactorBackup).length > 0,
    backupUsed: Number(row.twoFactorBackupUsed) || 0,
  }
}

function classify(account) {
  if (!account.twoFactorEnabled) return 'disabled'
  if (account.hasConfirmedSecret) return 'enabled_healthy'
  if (account.hasBackupCodes) return 'enabled_backup_only'
  return 'locked_out'
}

const MYSQL_SQL = `-- Run this read-only query against the MySQL database:
--   SELECT id, username, email, twoFactorEnabled, twoFactorSecret,
--          twoFactorConfirmedSecret, twoFactorBackup, twoFactorBackupUsed
--   FROM User WHERE twoFactorEnabled = 1;
-- An account is LOCKED OUT when twoFactorEnabled = 1 AND
-- twoFactorConfirmedSecret IS NULL AND (twoFactorBackup IS NULL OR twoFactorBackup = '').
-- Safe recovery (no user/message data is touched):
--   UPDATE User SET twoFactorEnabled = 0, twoFactorSecret = NULL,
--     twoFactorConfirmedSecret = NULL, twoFactorBackup = NULL,
--     twoFactorBackupUsed = 0, twoFactorAttempts = 0
--   WHERE id = '<locked-out-user-id>';`

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const url = process.env.DATABASE_URL || ''

  if (/^(mysql|mariadb):\/\//i.test(url)) {
    if (opts.json) console.log(JSON.stringify({ engine: 'mysql', sql: MYSQL_SQL }, null, 2))
    else console.log(MYSQL_SQL)
    return
  }

  const fileMatch = /^file:(.*)$/i.exec(url)
  if (!fileMatch) {
    console.error('DATABASE_URL must be a file: SQLite URL or a mysql:// URL.')
    process.exit(2)
  }
  const dbFile = fileMatch[1]
  if (!fs.existsSync(dbFile)) {
    console.error(`SQLite database not found: ${dbFile}`)
    process.exit(2)
  }

  const Database = require('better-sqlite3')
  const sqlite = new Database(dbFile, { readonly: !opts.remediate })
  try {
    const rows = sqlite
      .prepare(
        'SELECT id, username, email, twoFactorEnabled, twoFactorSecret, twoFactorConfirmedSecret, twoFactorBackup, twoFactorBackupUsed FROM User ORDER BY username',
      )
      .all()
    const accounts = rows.map((row) => ({ ...normalise(row), state: classify(normalise(row)) }))
    const enabled = accounts.filter((a) => a.twoFactorEnabled)
    const lockedOut = accounts.filter((a) => a.state === 'locked_out')

    if (opts.remediate && lockedOut.length > 0) {
      const update = sqlite.prepare(
        `UPDATE User SET twoFactorEnabled = 0, twoFactorSecret = NULL,
           twoFactorConfirmedSecret = NULL, twoFactorBackup = NULL,
           twoFactorBackupUsed = 0, twoFactorAttempts = 0
         WHERE id = ? AND twoFactorEnabled = 1 AND twoFactorConfirmedSecret IS NULL
           AND (twoFactorBackup IS NULL OR TRIM(twoFactorBackup) = '')`,
      )
      const tx = sqlite.transaction((ids) => {
        for (const id of ids) update.run(id)
      })
      tx(lockedOut.map((a) => a.id))
    }

    const summary = {
      engine: 'sqlite',
      database: dbFile,
      totalUsers: accounts.length,
      twoFactorEnabled: enabled.length,
      enabledHealthy: enabled.filter((a) => a.state === 'enabled_healthy').length,
      enabledBackupOnly: enabled.filter((a) => a.state === 'enabled_backup_only').length,
      lockedOut: lockedOut.length,
      remediated: opts.remediate ? lockedOut.length : 0,
      lockedOutAccounts: lockedOut.map((a) => ({ id: a.id, username: a.username, email: a.email })),
    }

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      console.log(`2FA audit — ${dbFile}`)
      console.log(`  users: ${summary.totalUsers}`)
      console.log(`  2FA enabled: ${summary.twoFactorEnabled} (healthy ${summary.enabledHealthy}, backup-only ${summary.enabledBackupOnly})`)
      console.log(`  LOCKED OUT: ${summary.lockedOut}`)
      for (const a of lockedOut) {
        console.log(`    - ${a.username} <${a.email}> (${a.id})`)
      }
      if (opts.remediate) {
        console.log(`  remediated: ${summary.remediated} (2FA disabled; no user data deleted)`)
      } else if (lockedOut.length > 0) {
        console.log('  Run with --remediate to restore password-only sign-in for these accounts.')
      }
    }
  } finally {
    sqlite.close()
  }
}

main().catch((error) => {
  console.error(error?.stack || String(error))
  process.exit(1)
})
