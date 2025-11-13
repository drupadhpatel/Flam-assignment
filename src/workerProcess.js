#!/usr/bin/env node

const { nanoid } = require('nanoid');
const { workerLoop } = require('./workerLoop');
const { registerWorker, markWorkerStopped } = require('./workerRegistry');
const { ensureDirectories } = require('./env');

function parseArgs(argv) {
  const args = {};
  argv.forEach((arg) => {
    if (arg.startsWith('--')) {
      const [key, value] = arg.replace(/^--/, '').split('=');
      args[key] = value ?? true;
    }
  });
  return args;
}

async function main() {
  ensureDirectories();
  
  // Parse command line arguments
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  
  // Get worker ID from args or generate one
  const workerId = args['worker-id'] || `worker-${nanoid(8)}`;

  // Register this worker
  registerWorker({
    workerId,
    pid: process.pid,
    commandArgs: argv,
  });

  try {
    // Start the worker loop
    await workerLoop(workerId, {});
  } catch (err) {
    console.error(`Worker ${workerId} encountered an error`, err);
    markWorkerStopped(workerId);
    process.exitCode = 1;
    return;
  }

  // Clean up on exit
  markWorkerStopped(workerId);
}

main();

