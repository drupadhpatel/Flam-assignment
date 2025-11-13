const Database = require('better-sqlite3');
const dayjs = require('dayjs');
const { DB_PATH, ensureDirectories } = require('./env');

// Keep a single db instance around
let dbInstance = null;

// SQLite settings for better concurrency
const PRAGMAS = [
  "PRAGMA journal_mode = WAL",  // Write-ahead logging for better perf
  "PRAGMA foreign_keys = ON",    // Enforce referential integrity
  "PRAGMA busy_timeout = 5000",  // Wait up to 5s if locked
];

// Schema initialization queries
const INIT_QUERIES = [
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','processing','completed','failed','dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    backoff_base REAL NOT NULL DEFAULT 2,
    priority INTEGER NOT NULL DEFAULT 0,
    run_at TEXT,
    retry_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    locked_by TEXT,
    locked_at TEXT,
    timeout_seconds INTEGER,
    last_error TEXT,
    output_path TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS job_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL,
    FOREIGN KEY(job_id) REFERENCES jobs(id)
  )`,
  `CREATE TABLE IF NOT EXISTS worker_heartbeats (
    worker_id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    status TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    info TEXT
  )`,
];

function getDb() {
  // Return existing instance if we already have one
  if (dbInstance !== null) {
    return dbInstance;
  }

  // Make sure data directory exists
  ensureDirectories();

  // Open the database file
  dbInstance = new Database(DB_PATH);
  
  // Apply pragmas
  PRAGMAS.forEach((pragma) => {
    const pragmaName = pragma.replace('PRAGMA ', '');
    dbInstance.pragma(pragmaName);
  });

  // Initialize schema and defaults in a transaction
  const now = dayjs().toISOString();
  const migrate = dbInstance.transaction(() => {
    // Create tables
    INIT_QUERIES.forEach((sql) => {
      dbInstance.prepare(sql).run();
    });
    
    // Set up default config values if they don't exist
    const defaults = [
      ['max_retries', '3'],
      ['backoff_base', '2'],
      ['poll_interval_ms', '2000'],
      ['lock_stale_seconds', '300'],
      ['default_timeout_seconds', '300'],
    ];
    const upsert = dbInstance.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES (@key, @value, @updated_at)
      ON CONFLICT(key) DO NOTHING
    `);
    defaults.forEach(([key, value]) => {
      upsert.run({ key, value, updated_at: now });
    });
  });
  migrate();

  return dbInstance;
}

module.exports = {
  getDb,
};

