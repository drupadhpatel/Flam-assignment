## QueueCTL

QueueCTL is a CLI-managed background job queue for Node.js environments. It supports durable storage, multiple worker processes, exponential backoff retries, and a dead letter queue. Jobs persist across restarts, and configuration is fully manageable from the CLI.

### Features
- Durable queue backed by SQLite with WAL mode
- Worker pool management (`queuectl worker start|stop|status`)
- Exponential backoff with per-job overrides
- Automatic DLQ handling and retries
- Configurable defaults (`max_retries`, `backoff_base`, `poll_interval_ms`)
- Job priority, delayed scheduling (`run_at`), and optional per-job timeouts
- Per-job output logs and worker heartbeats
- Self-contained smoke test script for core flows

---

### 1. Setup
1. **Install dependencies**
   ```bash
   npm install
   ```
2. **Run smoke tests (optional)**
   ```bash
   npm test
   ```
3. The queue stores persistent data under `data/queue.db` and job logs under `logs/`. Override paths via `QUEUECTL_DATA_DIR` and `QUEUECTL_LOG_DIR`.

---

### 2. Usage Examples

Add a job:
```bash
queuectl enqueue --command "echo Hello world"
queuectl enqueue '{"id":"job-42","command":"sleep 2","max_retries":5,"run_at":"2025-11-15T09:00:00Z"}'
```

Manage workers:
```bash
queuectl worker start --count 3
queuectl worker status
queuectl worker stop
```

Monitor jobs:
```bash
queuectl status
queuectl list --state pending
queuectl show job-42
```

Dead Letter Queue:
```bash
queuectl dlq list
queuectl dlq retry job-42
```

Configuration:
```bash
queuectl config get
queuectl config set max_retries 5
queuectl config set backoff_base 3
```

---

### 3. Architecture Overview
- **CLI (`queuectl`)**: built with Commander, orchestrates queue operations, manages worker lifecycle, surfaces metrics, and interacts purely through the SQLite datastore and worker registry.
- **Persistence**: SQLite database (`data/queue.db`) stores jobs, configuration, and worker heartbeats. Jobs transition through `pending → processing → completed/failed/dead`.
- **Workers**: Each worker runs as a detached Node.js process (`workerProcess.js`) executing `workerLoop`. Workers atomically claim jobs, execute commands, write structured logs to `logs/job-<id>.log`, and report heartbeats.
- **Retry & Backoff**: On failure, attempts increment and the next run time is calculated via `delay = backoff_base^attempts`. Exceeded retries move jobs to the DLQ (`state = dead`).
- **Dead Letter Queue**: Dead jobs remain queryable via CLI. Retrying a DLQ job resets its counters and returns it to `pending`.
- **Add-ons**: Supports optional `run_at` scheduling, `priority` ordering, per-job `timeout` enforcement, persistent job output logging, and worker heartbeat telemetry.

---

### 4. Assumptions & Trade-offs
- Workers run as background Node.js processes; `queuectl worker start` spawns detached processes while maintaining a registry for later control.
- SQLite is chosen for simplicity and reliability on a single host. For distributed deployments, replace with a shared database or messaging layer.
- Backoff scheduling uses `backoff_base^attempts` in seconds; defaults are configurable.
- Job commands execute via the system shell (`child_process.exec`). Ensure commands are trusted or sandboxed as needed.
- Stale locks are reclaimed after the configurable `lock_stale_seconds` window.

---

### 5. Testing
- Execute the smoke tests:
  ```bash
  npm test
  ```
  The script provisions an isolated data directory, enqueues success and failure scenarios, verifies DLQ behavior, retries, and ensures workers stop at the end.

For manual validation:
- Enqueue failing commands and observe retries/backoff via `queuectl status`.
- Inspect `logs/job-<id>.log` for captured stdout/stderr.
- Restart the CLI; jobs persist across restarts.

---

### 6. Deployment Tips
- Use process managers (e.g., PM2, systemd) to keep `queuectl worker start` invocations alive on production hosts.
- Backup `data/queue.db` or point `QUEUECTL_DATA_DIR` to persistent storage.
- Monitor `worker_heartbeats` via `queuectl heartbeat` or integrate the table with external observability tooling.

## demo video drive link
- https://drive.google.com/file/d/1Gbf933FHLihCHEWGOMMwxZWheYryImeo/view?usp=drive_link