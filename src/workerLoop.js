const { exec } = require('child_process');
const dayjs = require('dayjs');
const os = require('os');
const { fetchAndLockNextJob, markJobCompleted, markJobFailed, releaseStaleLocks } = require('./jobRepository');
const { appendJobLog, logMessage, jobLogPath } = require('./logger');
const { getNumericConfig } = require('./configStore');
const { getDb } = require('./database');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Execute a shell command and capture output
function execCommand(command, timeoutSeconds) {
  return new Promise((resolve) => {
    const start = dayjs();
    const opts = {
      timeout: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
      windowsHide: true,
      shell: true,
      maxBuffer: 10 * 1024 * 1024, // 10MB max output
    };
    const child = exec(command, opts);
    
    let stdout = '';
    let stderr = '';
    
    // Collect stdout
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
    }
    
    // Collect stderr
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }
    
    // Handle normal completion
    child.on('close', (code, signal) => {
      const duration = dayjs().diff(start, 'millisecond');
      resolve({
        code,
        signal,
        stdout,
        stderr,
        durationMs: duration,
      });
    });
    
    // Handle execution errors (e.g., command not found)
    child.on('error', (err) => {
      const duration = dayjs().diff(start, 'millisecond');
      resolve({
        error: err,
        code: null,
        signal: null,
        stdout,
        stderr,
        durationMs: duration,
      });
    });
  });
}

// Execute a single job
async function runJob(job) {
  const startedAt = dayjs().toISOString();
  logMessage('worker', `Processing job ${job.id}`, { 
    command: job.command, 
    attempts: job.attempts 
  });
  
  // Set up log file
  const logPath = jobLogPath(job.id);
  const logHeader = `[${startedAt}] Starting job ${job.id}\nCommand: ${job.command}\nAttempts: ${job.attempts}\n\n`;
  appendJobLog(job.id, logHeader);
  
  // Run the command
  const result = await execCommand(job.command, job.timeout_seconds);
  
  // Collect output for logging
  const logLines = [];
  if (result.stdout && result.stdout.trim().length > 0) {
    logLines.push(`STDOUT:\n${result.stdout}`);
  }
  if (result.stderr && result.stderr.trim().length > 0) {
    logLines.push(`STDERR:\n${result.stderr}`);
  }

  // Write completion summary
  const finishedAt = dayjs().toISOString();
  const summary = `Finished at ${finishedAt} with code ${result.code} signal ${result.signal} duration ${result.durationMs}ms`;
  const logContent = logLines.length > 0 
    ? `${logLines.join('\n')}\n${summary}\n\n`
    : `${summary}\n\n`;
  appendJobLog(job.id, logContent);

  // Check if job failed
  if (result.error || result.code !== 0) {
    let errorMsg;
    if (result.error) {
      errorMsg = result.error.message;
    } else {
      errorMsg = `Command exited with code ${result.code}`;
      if (result.signal) {
        errorMsg += ` signal ${result.signal}`;
      }
    }
    logMessage('worker', `Job ${job.id} failed`, { error: errorMsg });
    const jobWithLog = { ...job, output_path: logPath };
    const failure = markJobFailed(jobWithLog, errorMsg);
    return { status: failure.state, attempts: failure.attempts };
  }

  // Job succeeded
  markJobCompleted(job.id, logPath);
  logMessage('worker', `Job ${job.id} completed successfully`, {});
  return { status: 'completed' };
}

function upsertHeartbeat(db, workerId, status, info) {
  const now = dayjs().toISOString();
  db.prepare(`
    INSERT INTO worker_heartbeats (worker_id, pid, status, last_seen, info)
    VALUES (@worker_id, @pid, @status, @now, @info)
    ON CONFLICT(worker_id) DO UPDATE
    SET status = excluded.status,
        last_seen = excluded.last_seen,
        info = excluded.info,
        pid = excluded.pid
  `).run({
    worker_id: workerId,
    pid: process.pid,
    status,
    now,
    info: JSON.stringify(info ?? {}),
  });
}

// Main worker loop - polls for jobs and processes them
async function workerLoop(workerId, options = {}) {
  // Get poll interval from options or config
  const pollInterval = options.pollInterval !== undefined 
    ? options.pollInterval 
    : getNumericConfig('poll_interval_ms', 2000);
  const db = getDb();
  let shouldStop = false;

  // Handle graceful shutdown signals
  function requestStop(signal) {
    logMessage('worker', `Worker ${workerId} received ${signal}, will stop after current job`, {});
    shouldStop = true;
  }

  process.on('SIGINT', () => requestStop('SIGINT'));
  process.on('SIGTERM', () => requestStop('SIGTERM'));

  // Mark worker as starting
  upsertHeartbeat(db, workerId, 'starting', { host: os.hostname() });

  // Main polling loop
  while (!shouldStop) {
    // Update heartbeat to show we're idle
    upsertHeartbeat(db, workerId, 'idle', { pollInterval });
    
    // Clean up any stale locks from crashed workers
    releaseStaleLocks();
    
    // Try to get a job
    const job = fetchAndLockNextJob(workerId);
    if (!job) {
      // No jobs available, wait and try again
      await delay(pollInterval);
      continue;
    }
    
    // We got a job, update heartbeat
    upsertHeartbeat(db, workerId, 'processing', { jobId: job.id });

    // Execute the job
    await runJob(job);

    // Back to idle after job completes
    upsertHeartbeat(db, workerId, 'idle', {});
  }

  // Worker is stopping
  upsertHeartbeat(db, workerId, 'stopped', {});
  logMessage('worker', `Worker ${workerId} stopped`, {});
}

module.exports = {
  workerLoop,
};

