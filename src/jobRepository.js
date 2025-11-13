const dayjs = require('dayjs');
const { getDb } = require('./database');
const { getNumericConfig } = require('./configStore');

// Convert database row to job object with proper types
function serializeJob(row) {
  if (!row) {
    return null;
  }
  // SQLite returns strings for numbers, so we need to convert
  const job = {
    ...row,
    attempts: Number(row.attempts),
    max_retries: Number(row.max_retries),
    backoff_base: Number(row.backoff_base),
    priority: Number(row.priority),
  };
  // Handle nullable timeout
  if (row.timeout_seconds !== null && row.timeout_seconds !== undefined) {
    job.timeout_seconds = Number(row.timeout_seconds);
  } else {
    job.timeout_seconds = null;
  }
  return job;
}

// Create a new job in the database
function createJob(job) {
  const db = getDb();
  const now = dayjs().toISOString();
  
  // Get defaults from config
  const defaultRetries = getNumericConfig('max_retries', 3);
  const defaultBackoff = getNumericConfig('backoff_base', 2);
  const defaultTimeout = getNumericConfig('default_timeout_seconds', null);

  // Merge job data with defaults
  const jobData = {
    id: job.id,
    command: job.command,
    state: 'pending',
    attempts: 0,
    max_retries: job.max_retries !== undefined ? job.max_retries : defaultRetries,
    backoff_base: job.backoff_base !== undefined ? job.backoff_base : defaultBackoff,
    priority: job.priority !== undefined ? job.priority : 0,
    run_at: job.run_at || null,
    retry_at: null,
    created_at: now,
    updated_at: now,
    locked_by: null,
    locked_at: null,
    timeout_seconds: job.timeout_seconds !== undefined ? job.timeout_seconds : defaultTimeout,
    last_error: null,
    output_path: null,
  };

  // Insert into database
  const stmt = db.prepare(`
    INSERT INTO jobs (
      id, command, state, attempts, max_retries, backoff_base, priority,
      run_at, retry_at, created_at, updated_at, locked_by, locked_at,
      timeout_seconds, last_error, output_path
    ) VALUES (
      @id, @command, @state, @attempts, @max_retries, @backoff_base, @priority,
      @run_at, @retry_at, @created_at, @updated_at, @locked_by, @locked_at,
      @timeout_seconds, @last_error, @output_path
    )
  `);
  stmt.run(jobData);

  return jobData;
}

function listJobsByState(state) {
  const db = getDb();
  if (state === 'all') {
    return db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all().map(serializeJob);
  }
  return db
    .prepare('SELECT * FROM jobs WHERE state = ? ORDER BY created_at DESC')
    .all(state)
    .map(serializeJob);
}

function getJob(id) {
  const db = getDb();
  return serializeJob(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id));
}

function deleteJob(id) {
  const db = getDb();
  db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
}

// Atomically fetch and lock the next available job
function fetchAndLockNextJob(workerId, options = {}) {
  const db = getDb();
  const now = dayjs().toISOString();
  const includeFailedReady = options.includeFailedReady !== false;

  // Build state filter based on options
  let selectStates;
  if (includeFailedReady) {
    selectStates = "('pending','failed')";
  } else {
    selectStates = "('pending')";
  }
  
  // Use a single UPDATE with subquery to atomically lock a job
  // This prevents race conditions when multiple workers are running
  const sql = `
    UPDATE jobs
    SET state = 'processing',
        locked_by = @workerId,
        locked_at = @now,
        updated_at = @now
    WHERE id = (
      SELECT id FROM jobs
      WHERE state IN ${selectStates}
        AND (run_at IS NULL OR run_at <= @now)
        AND (retry_at IS NULL OR retry_at <= @now)
      ORDER BY priority DESC, created_at ASC
      LIMIT 1
    )
    RETURNING *
  `;

  const stmt = db.prepare(sql);
  const row = stmt.get({ workerId, now });
  return serializeJob(row);
}

function markJobCompleted(jobId, outputPath = null) {
  const db = getDb();
  const now = dayjs().toISOString();
  db.prepare(`
    UPDATE jobs
    SET state = 'completed',
        updated_at = @now,
        locked_by = NULL,
        locked_at = NULL,
        output_path = COALESCE(@outputPath, output_path)
    WHERE id = @id
  `).run({ id: jobId, now, outputPath });
}

// Mark a job as failed and calculate retry backoff
function markJobFailed(job, errorMessage) {
  const db = getDb();
  const now = dayjs().toISOString();
  
  // Increment attempt counter
  const attempts = job.attempts + 1;
  
  // Calculate exponential backoff: base^attempts seconds
  const backoffBase = job.backoff_base || 2;
  const backoffSeconds = Math.pow(backoffBase, attempts);
  const retryAt = dayjs().add(backoffSeconds, 'second').toISOString();
  
  // Check if we've exceeded max retries
  // Note: max_retries can be 0, so we check for undefined/null explicitly
  const maxRetries = job.max_retries !== undefined && job.max_retries !== null ? job.max_retries : 3;
  const shouldDie = attempts > maxRetries;

  if (shouldDie) {
    // Move to dead letter queue
    const stmt = db.prepare(`
      UPDATE jobs
      SET state = 'dead',
          attempts = @attempts,
          updated_at = @now,
          locked_by = NULL,
          locked_at = NULL,
          retry_at = NULL,
          last_error = @error,
          output_path = COALESCE(@output_path, output_path)
      WHERE id = @id
    `);
    stmt.run({
      id: job.id,
      attempts,
      now,
      error: errorMessage,
      output_path: job.output_path || null,
    });
    return { state: 'dead', attempts };
  }

  // Mark as failed and schedule retry
  const stmt = db.prepare(`
    UPDATE jobs
    SET state = 'failed',
        attempts = @attempts,
        retry_at = @retry_at,
        updated_at = @now,
        locked_by = NULL,
        locked_at = NULL,
        last_error = @error,
        output_path = COALESCE(@output_path, output_path)
    WHERE id = @id
  `);
  stmt.run({
    id: job.id,
    attempts,
    retry_at: retryAt,
    now,
    error: errorMessage,
    output_path: job.output_path || null,
  });

  return { state: 'failed', attempts, retry_at: retryAt };
}

function resetJob(jobId, overrides = {}) {
  const db = getDb();
  const now = dayjs().toISOString();
  db.prepare(`
    UPDATE jobs
    SET state = 'pending',
        attempts = 0,
        retry_at = NULL,
        run_at = COALESCE(@run_at, run_at),
        locked_by = NULL,
        locked_at = NULL,
        updated_at = @now,
        last_error = NULL
    WHERE id = @id
  `).run({
    id: jobId,
    now,
    run_at: overrides.run_at ?? null,
  });
}

function retryDeadJob(jobId) {
  const db = getDb();
  const job = getJob(jobId);
  if (!job) {
    throw new Error(`Job ${jobId} not found`);
  }
  if (job.state !== 'dead') {
    throw new Error(`Job ${jobId} is not in the DLQ`);
  }
  resetJob(jobId);
}

function getStatusSummary() {
  const db = getDb();
  const counts = db
    .prepare(
      `SELECT state, COUNT(*) as count
       FROM jobs
       GROUP BY state`
    )
    .all();
  const summary = counts.reduce(
    (acc, row) => {
      acc[row.state] = Number(row.count);
      acc.total += Number(row.count);
      return acc;
    },
    { total: 0 }
  );
  return summary;
}

function releaseStaleLocks() {
  const db = getDb();
  const staleSeconds = getNumericConfig('lock_stale_seconds', 300);
  const threshold = dayjs().subtract(staleSeconds, 'second').toISOString();
  const now = dayjs().toISOString();
  const result = db.prepare(`
    UPDATE jobs
    SET state = CASE WHEN attempts >= max_retries THEN 'dead' ELSE 'failed' END,
        retry_at = CASE
          WHEN attempts >= max_retries THEN NULL
          ELSE @now
        END,
        locked_by = NULL,
        locked_at = NULL,
        updated_at = @now
    WHERE state = 'processing'
      AND locked_at IS NOT NULL
      AND locked_at <= @threshold
    RETURNING id, attempts, max_retries
  `).all({ threshold, now });
  return result;
}

function searchJobs(filter = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};
  if (filter.state) {
    clauses.push('state = @state');
    params.state = filter.state;
  }
  if (filter.command) {
    clauses.push('command LIKE @command');
    params.command = `%${filter.command}%`;
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT 100`;
  return db.prepare(sql).all(params).map(serializeJob);
}

module.exports = {
  createJob,
  listJobsByState,
  getJob,
  deleteJob,
  fetchAndLockNextJob,
  markJobCompleted,
  markJobFailed,
  resetJob,
  retryDeadJob,
  getStatusSummary,
  releaseStaleLocks,
  searchJobs,
};

