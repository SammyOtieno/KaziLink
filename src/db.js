'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Uses the SQLite that ships inside Node.js, so there is nothing to compile on any system.
const realEmit = process.emitWarning;
process.emitWarning = (w, ...rest) => (String(w && w.message ? w.message : w).includes('SQLite') ? undefined : realEmit.call(process, w, ...rest));
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  throw new Error('KaziLink needs Node.js 22.13 or newer (you have ' + process.version + '). Install the current LTS from nodejs.org.');
} finally {
  process.emitWarning = realEmit;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL CHECK (role IN ('earner','advertiser','admin')),
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended')),
  id_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('verify','login2fa','reset')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  advertiser_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  instructions TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price > 0),
  budget INTEGER NOT NULL CHECK (budget > 0),
  commission_rate INTEGER NOT NULL CHECK (commission_rate BETWEEN 0 AND 100),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','live','paused','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
  earner_id INTEGER NOT NULL REFERENCES users(id),
  proof TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by INTEGER REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (campaign_id, earner_id)
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  earner_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  destination TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','paid','rejected')),
  provider_ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);

-- Double-entry ledger. Entries sharing a tx_id always sum to zero.
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  account TEXT NOT NULL,
  amount INTEGER NOT NULL,
  kind TEXT NOT NULL,
  campaign_id INTEGER,
  ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ledger_account ON ledger(account);
CREATE INDEX IF NOT EXISTS ledger_kind ON ledger(kind);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- FR-28 and NFR-6: the audit log and the ledger can never be edited or deleted.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is read-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is read-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
`;

const DEFAULT_SETTINGS = {
  commission_rate: '20', // percent, applied to campaigns created from now on
  min_withdrawal: '200', // KSh (BR-8)
  min_price: '20',
  min_campaign_tasks: '10',
};

/** Small wrapper that adds transaction() (with nesting) on top of node:sqlite. */
function wrap(raw) {
  let depth = 0;
  return {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    close: () => raw.close(),
    transaction: (fn) => (...args) => {
      const sp = 'sp' + depth;
      raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : 'SAVEPOINT ' + sp);
      depth++;
      try {
        const result = fn(...args);
        depth--;
        raw.exec(depth === 0 ? 'COMMIT' : 'RELEASE ' + sp);
        return result;
      } catch (err) {
        depth--;
        raw.exec(depth === 0 ? 'ROLLBACK' : 'ROLLBACK TO ' + sp + '; RELEASE ' + sp);
        throw err;
      }
    },
  };
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = wrap(new DatabaseSync(file));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  return db;
}

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? Number(row.value) : null;
}

/** Post a balanced set of ledger entries. Throws if they do not sum to zero. */
function post(db, kind, entries, ctx = {}) {
  const sum = entries.reduce((s, e) => s + e.amount, 0);
  if (sum !== 0) throw new Error('Unbalanced ledger transaction: ' + sum);
  const txId = crypto.randomUUID();
  const stmt = db.prepare('INSERT INTO ledger (tx_id, account, amount, kind, campaign_id, ref) VALUES (?, ?, ?, ?, ?, ?)');
  for (const e of entries) stmt.run(txId, e.account, e.amount, e.kind || kind, ctx.campaignId ?? null, ctx.ref ?? null);
  return txId;
}

function balance(db, account) {
  return db.prepare('SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE account = ?').get(account).b;
}

function audit(db, actorId, action, target, detail) {
  db.prepare('INSERT INTO audit_log (actor_id, action, target, detail) VALUES (?, ?, ?, ?)').run(actorId ?? null, action, target ?? null, detail ?? null);
}

function notify(db, userId, text) {
  db.prepare('INSERT INTO notifications (user_id, text) VALUES (?, ?)').run(userId, text);
}

module.exports = { openDb, getSetting, post, balance, audit, notify };
