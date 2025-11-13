const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
const { LOG_DIR } = require('./env');

// Simple logging function for console output
function logMessage(prefix, message, data) {
  const timestamp = dayjs().format('YYYY-MM-DD HH:mm:ss');
  let output = `[${timestamp}] [${prefix}] ${message}`;
  if (data && Object.keys(data).length > 0) {
    output += ` ${JSON.stringify(data)}`;
  }
  console.log(output);
}

// Get the log file path for a job
function jobLogPath(jobId) {
  const filename = `job-${jobId}.log`;
  return path.join(LOG_DIR, filename);
}

// Append content to a job's log file
function appendJobLog(jobId, content) {
  const filepath = jobLogPath(jobId);
  try {
    fs.appendFileSync(filepath, content, 'utf8');
  } catch (err) {
    // If directory doesn't exist, try to create it and retry
    if (err.code === 'ENOENT') {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      fs.appendFileSync(filepath, content, 'utf8');
    } else {
      throw err;
    }
  }
  return filepath;
}

module.exports = {
  logMessage,
  jobLogPath,
  appendJobLog,
};

