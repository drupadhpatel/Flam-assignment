#!/usr/bin/env node

const path = require('path');
const fs = require('fs-extra');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = path.join(ROOT, 'tmp');
const DATA_DIR = path.join(TMP_DIR, 'data');
const LOG_DIR = path.join(TMP_DIR, 'logs');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runCli(args, options = {}) {
  const command = `node ${path.join(ROOT, 'bin', 'queuectl.js')} ${args}`;
  const env = {
    ...process.env,
    QUEUECTL_DATA_DIR: DATA_DIR,
    QUEUECTL_LOG_DIR: LOG_DIR,
    ...options.env,
  };
  return execSync(command, {
    stdio: options.stdio ?? 'pipe',
    encoding: 'utf-8',
    env,
  });
}

async function waitForJobState(id, expectedState, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const output = runCli(`show ${id}`);
    try {
      const job = JSON.parse(output);
      if (job.state === expectedState) {
        return job;
      }
    } catch (err) {
      // ignore parsing issues when job not yet created
    }
    await sleep(750);
  }
  throw new Error(`Timeout waiting for job ${id} to reach state ${expectedState}`);
}

async function main() {
  fs.removeSync(TMP_DIR);
  fs.ensureDirSync(DATA_DIR);
  fs.ensureDirSync(LOG_DIR);
  const markerFile = path.join(TMP_DIR, 'flaky-marker.txt');
  if (fs.existsSync(markerFile)) {
    fs.removeSync(markerFile);
  }

  console.log('Running queuectl smoke tests...\n');

  runCli('config set max_retries 3');
  runCli('config set backoff_base 2');

  runCli('enqueue --id job-success --command "node -e \\"process.exit(0)\\""');
  const escapedMarker = markerFile.replace(/\\/g, '\\\\');
  const flakyCommand = `node -e \\"const fs=require('fs');const marker='${escapedMarker}';if(fs.existsSync(marker)){process.exit(0);}fs.writeFileSync(marker,'done');process.exit(1);\\"`;
  runCli(`enqueue --id job-flaky --command "${flakyCommand}" --max-retries 0 --backoff-base 1`);

  runCli('worker start --count 1');
  
  // Give worker a moment to start
  await sleep(2000);

  await waitForJobState('job-success', 'completed', 10000);
  await waitForJobState('job-flaky', 'dead', 20000);

  const dlqList = runCli('dlq list');
  if (!dlqList.includes('job-flaky')) {
    throw new Error('Flaky job not found in DLQ');
  }

  runCli('dlq retry job-flaky');
  await waitForJobState('job-flaky', 'completed', 15000);

  runCli('worker stop');

  console.log('\nSmoke tests completed successfully.');
}

main().catch((err) => {
  console.error(err);
  try {
    runCli('worker stop');
  } catch (stopErr) {
    console.error('Failed to stop workers after error', stopErr.message);
  }
  process.exitCode = 1;
});

