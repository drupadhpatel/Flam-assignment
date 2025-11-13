const fs = require('fs');
const dayjs = require('dayjs');
const { WORKER_STATE_FILE, ensureDirectories } = require('./env');

// Read worker registry from disk
function readState() {
  ensureDirectories();
  if (!fs.existsSync(WORKER_STATE_FILE)) {
    return { workers: [] };
  }
  try {
    const raw = fs.readFileSync(WORKER_STATE_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    // If file is corrupted, return empty state
    return { workers: [] };
  }
}

// Write worker registry to disk
function writeState(state) {
  ensureDirectories();
  const json = JSON.stringify(state, null, 2);
  fs.writeFileSync(WORKER_STATE_FILE, json, 'utf8');
}

// Register or update a worker in the registry
function registerWorker({ workerId, pid, commandArgs }) {
  const state = readState();
  const existing = state.workers.find((w) => w.workerId === workerId);
  
  if (existing) {
    // Update existing worker
    existing.pid = pid;
    if (!existing.started_at) {
      existing.started_at = dayjs().toISOString();
    }
    existing.commandArgs = commandArgs;
    existing.status = 'running';
  } else {
    // Add new worker
    state.workers.push({
      workerId,
      pid,
      status: 'running',
      started_at: dayjs().toISOString(),
      commandArgs,
    });
  }
  writeState(state);
}

// Remove a worker from the registry
function unregisterWorker(workerId) {
  const state = readState();
  const filtered = state.workers.filter((w) => w.workerId !== workerId);
  writeState({ workers: filtered });
}

// Get list of all registered workers
function listWorkers() {
  const state = readState();
  return state.workers;
}

// Update worker status
function markWorkerStatus(workerId, status) {
  const state = readState();
  const worker = state.workers.find((w) => w.workerId === workerId);
  if (worker) {
    worker.status = status;
    worker.updated_at = dayjs().toISOString();
    writeState(state);
  }
}

// Mark a worker as stopped
function markWorkerStopped(workerId) {
  const state = readState();
  const worker = state.workers.find((w) => w.workerId === workerId);
  if (worker) {
    worker.status = 'stopped';
    const stoppedAt = dayjs().toISOString();
    worker.stopped_at = stoppedAt;
    worker.updated_at = stoppedAt;
    writeState(state);
  }
}

module.exports = {
  registerWorker,
  unregisterWorker,
  listWorkers,
  markWorkerStatus,
  markWorkerStopped,
};

