const path = require('path');
const fs = require('fs');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.QUEUECTL_DATA_DIR
  ? path.resolve(process.env.QUEUECTL_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
const LOG_DIR = process.env.QUEUECTL_LOG_DIR
  ? path.resolve(process.env.QUEUECTL_LOG_DIR)
  : path.join(ROOT_DIR, 'logs');
const DB_PATH = path.join(DATA_DIR, 'queue.db');
const WORKER_STATE_FILE = path.join(DATA_DIR, 'workers.json');

function ensureDirectories() {
  [DATA_DIR, LOG_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
}

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  LOG_DIR,
  DB_PATH,
  WORKER_STATE_FILE,
  ensureDirectories,
};

