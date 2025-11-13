#!/usr/bin/env node

const { Command } = require('commander');
const dayjs = require('dayjs');
const { nanoid } = require('nanoid');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const { ensureDirectories } = require('./env');
const {
  createJob,
  listJobsByState,
  searchJobs,
  getJob,
  retryDeadJob,
  getStatusSummary,
} = require('./jobRepository');
const { getAllConfig, setConfig, getConfig, getNumericConfig } = require('./configStore');
const { listWorkers, markWorkerStatus, registerWorker } = require('./workerRegistry');
const { getDb } = require('./database');
const { logMessage } = require('./logger');

// Try to parse input as JSON, return null if it fails
function parseJsonMaybe(input) {
  if (!input || typeof input !== 'string') {
    return null;
  }
  try {
    return JSON.parse(input);
  } catch (err) {
    // Not valid JSON, that's okay
    return null;
  }
}

function parseInteger(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`${fieldName} must be a number`);
  }
  return parsed;
}

function parseFloatValue(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`${fieldName} must be a number`);
  }
  return parsed;
}

function formatJob(job) {
  return {
    id: job.id,
    state: job.state,
    command: job.command,
    attempts: job.attempts,
    max_retries: job.max_retries,
    priority: job.priority,
    run_at: job.run_at,
    retry_at: job.retry_at,
    last_error: job.last_error,
  };
}

// Spawn worker processes as background daemons
function spawnWorkerProcesses(count) {
  const workerScript = path.join(__dirname, 'workerProcess.js');
  const results = [];
  
  for (let i = 0; i < count; i += 1) {
    // Generate unique worker ID
    const workerId = `worker-${nanoid(8)}`;
    
    // Spawn as detached process so it runs independently
    const child = spawn(
      process.execPath,
      [workerScript, `--worker-id=${workerId}`],
      {
        stdio: 'ignore',  // Don't inherit stdio
        detached: true,    // Run as separate process group
        env: {
          ...process.env,
          QUEUECTL_WORKER_ID: workerId,
        },
      }
    );
    
    // Unref so parent can exit without waiting
    child.unref();
    
    // Register in our worker registry
    registerWorker({
      workerId,
      pid: child.pid,
      commandArgs: ['--worker-id', workerId],
    });
    
    results.push({ workerId, pid: child.pid });
  }
  
  return results;
}

function killProcess(pid) {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch (err) {
    if (os.platform() === 'win32') {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        return true;
      } catch (taskErr) {
        logMessage('worker-stop', `Failed to kill PID ${pid}`, { error: taskErr.message });
      }
    }
    return false;
  }
}

function stopWorkers(targetIds) {
  const workers = listWorkers();
  const targets = targetIds?.length
    ? workers.filter((w) => targetIds.includes(w.workerId))
    : workers;

  targets.forEach((worker) => {
    if (!worker || worker.status === 'stopped') {
      return;
    }
    const success = killProcess(worker.pid);
    if (success) {
      markWorkerStatus(worker.workerId, 'stopping');
    }
  });

  return targets;
}

function printTable(rows) {
  if (!rows || rows.length === 0) {
    console.log('No records found.');
    return;
  }
  console.table(rows);
}

function showWorkerStatus() {
  const workers = listWorkers();
  const db = getDb();
  const heartbeats = db.prepare('SELECT * FROM worker_heartbeats').all();
  const heartbeatMap = heartbeats.reduce((acc, hb) => {
    acc[hb.worker_id] = hb;
    return acc;
  }, {});
  const rows = workers.map((worker) => {
    const hb = heartbeatMap[worker.workerId];
    return {
      worker: worker.workerId,
      pid: worker.pid,
      status: hb ? hb.status : worker.status,
      last_seen: hb ? hb.last_seen : worker.started_at,
      info: hb?.info,
    };
  });
  printTable(rows);
}

function showStatusSummary() {
  const summary = getStatusSummary();
  const workers = listWorkers();
  console.log('Job counts:');
  Object.keys(summary).forEach((key) => {
    console.log(`  ${key}: ${summary[key]}`);
  });
  console.log('');
  console.log(`Workers registered: ${workers.length}`);
  showWorkerStatus();
}

// Enqueue a new job
function enqueueAction(jobArg, options) {
  ensureDirectories();
  
  // Try parsing as JSON first
  const json = parseJsonMaybe(jobArg);
  let job = {};
  if (json) {
    job = json;
  } else if (jobArg && !options.command) {
    // If not JSON, treat as a command string
    options.command = jobArg;
  }
  
  // Override with CLI options if provided
  if (options.command) {
    job.command = options.command;
  }
  
  // Validate command exists
  if (!job.command) {
    throw new Error('Job command is required. Provide JSON with "command" or --command.');
  }
  
  // Generate ID if not provided
  if (!job.id && !options.id) {
    job.id = `job-${nanoid(10)}`;
  } else if (options.id) {
    job.id = options.id;
  }
  
  // Parse and set options
  if (options.maxRetries !== undefined) {
    job.max_retries = parseInteger(options.maxRetries, 'max-retries');
  }
  if (options.backoffBase !== undefined) {
    job.backoff_base = parseFloatValue(options.backoffBase, 'backoff-base');
  }
  if (options.priority !== undefined) {
    job.priority = parseInteger(options.priority, 'priority');
  }
  if (options.timeout !== undefined) {
    job.timeout_seconds = parseInteger(options.timeout, 'timeout');
  }
  
  // Handle scheduled execution time
  if (options.runAt) {
    const runAtDate = dayjs(options.runAt);
    if (!runAtDate.isValid()) {
      throw new Error('run-at must be a valid ISO timestamp');
    }
    job.run_at = runAtDate.toISOString();
  }
  
  // Create the job
  const created = createJob(job);
  console.log(`Enqueued job ${created.id}`);
  return created;
}

function listAction(options) {
  const { state = 'pending', command } = options;
  const rows = command ? searchJobs({ state, command }) : listJobsByState(state);
  printTable(rows.map(formatJob));
}

function dlqListAction() {
  const rows = listJobsByState('dead');
  printTable(rows.map(formatJob));
}

function dlqRetryAction(id, options) {
  retryDeadJob(id);
  if (options.deleteLog) {
    console.log('Note: log deletion not implemented.');
  }
  console.log(`Job ${id} re-queued`);
}

function configGetAction(key) {
  if (key) {
    console.log(`${key}=${getConfig(key)}`);
    return;
  }
  const config = getAllConfig();
  Object.entries(config).forEach(([k, v]) => {
    console.log(`${k}=${v}`);
  });
}

function configSetAction(key, value) {
  if (value === undefined) {
    throw new Error('Value is required');
  }
  setConfig(key, value);
  console.log(`Set ${key}=${value}`);
}

function statusAction() {
  showStatusSummary();
}

function workerStartAction(options) {
  const count = Number.parseInt(options.count ?? '1', 10);
  if (Number.isNaN(count) || count <= 0) {
    throw new Error('Count must be a positive integer');
  }
  const spawned = spawnWorkerProcesses(count);
  spawned.forEach(({ workerId, pid }) => {
    console.log(`Started worker ${workerId} (pid ${pid})`);
  });
}

function workerStopAction(options) {
  const targets = options.workerId ? [options.workerId] : null;
  const stopped = stopWorkers(targets);
  if (!stopped.length) {
    console.log('No matching workers found.');
    return;
  }
  stopped.forEach((worker) => {
    console.log(`Sent stop signal to ${worker.workerId} (pid ${worker.pid})`);
  });
}

function workerStatusAction() {
  showWorkerStatus();
}

function showJobAction(id) {
  const job = getJob(id);
  if (!job) {
    console.log(`Job ${id} not found`);
    return;
  }
  console.log(JSON.stringify(job, null, 2));
}

function statsAction() {
  const summary = getStatusSummary();
  const config = getAllConfig();
  const defaults = {
    poll_interval_ms: getNumericConfig('poll_interval_ms', 2000),
    max_retries: getNumericConfig('max_retries', 3),
    backoff_base: getNumericConfig('backoff_base', 2),
  };
  console.log('Queue stats:');
  console.table(summary);
  console.log('\nConfig:');
  console.table({ ...defaults, ...config });
}

function buildProgram() {
  const program = new Command();
  program.name('queuectl').description('CLI-based background job queue system');

  program
    .command('enqueue')
    .description('Add a new job to the queue')
    .argument('[jobDefinition]', 'JSON payload describing the job or a command string')
    .option('-c, --command <command>', 'Command to execute')
    .option('--id <id>', 'Override job id')
    .option('--max-retries <count>', 'Maximum retries for this job')
    .option('--backoff-base <base>', 'Exponential backoff base')
    .option('--run-at <timestamp>', 'ISO timestamp to schedule job')
    .option('--priority <priority>', 'Job priority (higher runs first)')
    .option('--timeout <seconds>', 'Timeout in seconds before the job is killed')
    .action((jobDef, opts) => {
      try {
        enqueueAction(jobDef, opts);
      } catch (err) {
        console.error(`Failed to enqueue job: ${err.message}`);
        process.exitCode = 1;
      }
    });

  program
    .command('list')
    .description('List jobs by state')
    .option('--state <state>', 'Job state to filter (pending, processing, completed, failed, dead, all)', 'pending')
    .option('--command <fragment>', 'Filter jobs matching command substring')
    .action((opts) => {
      try {
        listAction(opts);
      } catch (err) {
        console.error(err.message);
        process.exitCode = 1;
      }
    });

  program
    .command('show')
    .description('Show job details')
    .argument('<id>', 'Job id')
    .action((id) => showJobAction(id));

  program
    .command('status')
    .description('Display queue status overview')
    .action(() => statusAction());

  const workerCommand = program.command('worker').description('Manage worker processes');

  workerCommand
    .command('start')
    .description('Start worker processes')
    .option('--count <count>', 'Number of worker processes', '1')
    .action((opts) => {
      try {
        workerStartAction(opts);
      } catch (err) {
        console.error(`Failed to start workers: ${err.message}`);
        process.exitCode = 1;
      }
    });

  workerCommand
    .command('stop')
    .description('Stop worker processes gracefully')
    .option('--worker-id <id>', 'Worker id to stop (default: all)')
    .action((opts) => {
      try {
        workerStopAction(opts);
      } catch (err) {
        console.error(`Failed to stop workers: ${err.message}`);
        process.exitCode = 1;
      }
    });

  workerCommand
    .command('status')
    .description('Show worker process status')
    .action(() => workerStatusAction());

  const dlqCommand = program.command('dlq').description('Dead letter queue operations');

  dlqCommand
    .command('list')
    .description('List dead jobs')
    .action(() => dlqListAction());

  dlqCommand
    .command('retry')
    .description('Retry a dead job')
    .argument('<jobId>', 'Job identifier')
    .option('--delete-log', 'Delete existing log file after retry')
    .action((jobId, opts) => {
      try {
        dlqRetryAction(jobId, opts);
      } catch (err) {
        console.error(`Failed to retry job ${jobId}: ${err.message}`);
        process.exitCode = 1;
      }
    });

  const configCommand = program.command('config').description('Manage queue configuration');
  configCommand
    .command('get')
    .description('Get configuration value(s)')
    .argument('[key]', 'Configuration key')
    .action((key) => configGetAction(key));
  configCommand
    .command('set')
    .description('Set configuration value')
    .argument('<key>', 'Configuration key')
    .argument('<value>', 'Value to set')
    .action((key, value) => {
      try {
        configSetAction(key, value);
      } catch (err) {
        console.error(`Failed to set config: ${err.message}`);
        process.exitCode = 1;
      }
    });

  program
    .command('stats')
    .description('Show queue statistics and configuration')
    .action(() => statsAction());

  program
    .command('heartbeat')
    .description('Show raw worker heartbeat table')
    .action(() => {
      const db = getDb();
      const heartbeats = db.prepare('SELECT * FROM worker_heartbeats ORDER BY last_seen DESC').all();
      printTable(heartbeats);
    });

  return program;
}

function main(argv) {
  ensureDirectories();
  const program = buildProgram();
  program.parse(argv);
}

module.exports = {
  main,
};

