const dayjs = require('dayjs');
const { getDb } = require('./database');

// Get a single config value by key
function getConfig(key) {
  const db = getDb();
  const stmt = db.prepare('SELECT value FROM config WHERE key = ?');
  const row = stmt.get(key);
  if (row) {
    return row.value;
  }
  return null;
}

// Get all config as an object
function getAllConfig() {
  const db = getDb();
  const stmt = db.prepare('SELECT key, value FROM config');
  const rows = stmt.all();
  const result = {};
  rows.forEach((row) => {
    result[row.key] = row.value;
  });
  return result;
}

// Set or update a config value
function setConfig(key, value) {
  const db = getDb();
  const now = dayjs().toISOString();
  const stmt = db.prepare(`
    INSERT INTO config (key, value, updated_at)
    VALUES (@key, @value, @updated_at)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  stmt.run({ key, value, updated_at: now });
}

// Get config as a number, with fallback if missing or invalid
function getNumericConfig(key, fallback) {
  const value = getConfig(key);
  if (value === null || value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  // Check if it's a valid finite number
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return fallback;
}

module.exports = {
  getConfig,
  getAllConfig,
  setConfig,
  getNumericConfig,
};

