# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A Node.js/Express web platform for AI-driven FAQ document quality review. Users upload an original technical document (`original.md`) and a FAQ document (`faq.md`), and the platform drives an **OpenClaw Agent CLI** to compare them line-by-line, producing three output files per task. The Node service itself does **no** AI work — it is a job orchestrator + queue + file manager around the external `openclaw` CLI.

## Commands

```bash
npm run dev            # nodemon dev server (src/server.js)
npm start              # node src/server.js (production)
npm test               # jest --runInBand --forceExit (all tests)
npm run test:unit      # tests/unit/
npm run test:integration
npm run test:security  # tests/security/
npm run test:coverage  # enforces coverage thresholds (branches 75, functions/lines/statements 80)

# single test
npx jest tests/unit/queueManager.test.js
npx jest -t "test name pattern"
```

Docker (production layout uses the `.v2` files):
```bash
API_KEY=... docker compose -f docker-compose.v2.yml up -d --build
```

## Architecture — the big picture

### Task lifecycle & the queue (the core)
`src/services/queueManager.js` is the heart. It is an in-memory singleton EventEmitter enforcing:
- **MAX_CONCURRENT=3** global running tasks
- **MAX_PER_AGENT=1** (an agent runs at most 1 task at a time)
- **MAX_QUEUE_PER_AGENT=3** (running + queued per agent)

Flow: `trigger.js` calls `queueManager.enqueue()` → `tryDispatch()` picks FIFO tasks respecting per-agent limits → emits `'dispatch'` → `openclawRunner.js` listens and runs each via `safeRunAnalysis()`. State machine: `pending → queued → analyzing → completed` (runtime failure paths keep `analyzing` and surface `failCategory`/`failReason` — see "no auto-fail" below; restart-recovery of orphan `analyzing` tasks marks them `failed` — see the restart-recovery exception).

### Persistence & restart recovery
There is **no database**. All task state lives as `meta.json` files on disk under `DATA_DIR` (default `data/tasks/<taskId>/`). `fileManager.js` is the single owner of disk I/O for tasks. On startup `server.js#restoreQueue()`:
1. Re-scans all task metas.
2. `queued` tasks → re-enqueued (sorted by `queuedAt` for FIFO).
3. `analyzing` tasks → checks `fileManager.checkOutput()`:
   - output complete → mark `completed`
   - output incomplete → **kept `analyzing`** (holds its concurrency slot), recorded for a delayed 90s recheck (OpenClaw Gateway may resume the session and finish writing).
4. A background interval (`startAnalyzingScan`, every 5 min) re-scans `analyzing` tasks and auto-completes any whose outputs have since landed.

`queueManager` is in-memory only; the callback injected by `server.js` (`setPersistCallback`) is what mirrors queue events into `meta.json`. If you touch queue state, keep that mirroring consistent.

### The "no auto-fail" design (important)
Per "需求 #5" threaded through `openclawRunner.js`: when the CLI exits non-zero, JSON parse fails, the agent returns `status≠ok`, or polling times out, the service does **not** set `status='failed'`. It releases the concurrency slot (`queueManager.fail(taskId)`) but leaves `status='analyzing'` and writes diagnostic fields (`failReason`, `failCategory`, `runtimeFailed`, `runtimeExitedAt`). The user decides whether to abort or retry. The top-level `safeRunAnalysis()` wrapper guarantees `runAnalysis` never rejects (avoids `unhandledRejection` → `process.exit(1)`). A catch-path safety net re-checks outputs and will mark `completed` if products are actually present — business truth wins over code exceptions.

**Restart-recovery exception (2026-06-24):** no-auto-fail protects the *runtime* case where the agent *might still be running*. On restart recovery (`server.js#restoreQueue` → `restoreClassifier.js`), the openclaw agent process is **definitively terminated** (container restart kills all children), so the "uncertain" precondition no longer holds — *but* the products may be transiently invisible right after restart (bind-mount propagation delay), so an `analyzing` task with incomplete/missing output is **not** marked `failed` immediately. Instead it enters a **recheck loop**: up to **3 attempts, 90s apart** (`scheduleRestoreRecheck` / `decideRecheckResult`). Any attempt whose `checkOutput` returns complete → marked `completed`; if still incomplete after all 3 attempts → marked `status='failed'` with `failCategory='restart-recovery'`. Recheck tasks stay `analyzing` but are **not** placed in the running Map (no slot occupation), so they never cause slot deadlock. This both avoids false-failing mount-timing cases and eventually releases slots for truly orphaned tasks. The 5-min `startAnalyzingScan` still auto-completes any `analyzing` task whose products later land (Gateway resume scenario). This exception is scoped to restart recovery only; the runtime `decideTerminalState` path in `openclawRunner.js` is unchanged.

### OpenClaw execution (`openclawRunner.js`)
- `buildCommand()` assembles `openclaw agent --agent <id> --session-key <unique> --model ... --message '/skill <skillName> --task-dir <dir>'`. A fresh `sessionKey` (`faq:<taskId>:<ts>-<uuid>`) is generated **every run** — OpenClaw resumes vs creates purely by session-key value, so reusing a key would resume stale context.
- The CLI child is `spawn`ed and registered in `_runningChildren` so `abortTask(taskId)` can SIGTERM (→ SIGKILL after 5s) the exact process. This is why `spawn` is used instead of `execFile` for the long-running analysis.
- After CLI returns, it **polls** `fileManager.checkOutput()` (15s interval, up to ~3× agent timeout) for the 3 required files: `revised-faq.md`, `analysis-report.md`, `score-summary.json`.
- **trajectory watcher** (`trajectoryWatcher.js`, opt-in via `ENABLE_TRAJECTORY_WATCHER`): a side-channel that detects terminal state early so `openclawRunner` can stop polling sooner. Only **error-category** terminals (`length-truncated`, `aborted`, `timeout`, `non-deliverable`, `unknown-error`, `interrupted`) short-circuit the poll loop; `success`/null lets the poll continue to give files time to land. It is read-only and any failure falls back to plain polling. NOTE: OpenClaw **beta.2+ no longer writes `~/.openclaw/agents/<agentId>/sessions/<session>.trajectory.jsonl`** — session events live in per-agent SQLite (see "Session inspection" below). The watcher now reads that store via `classifyTerminal`/`extractLastStopReason`; the `.jsonl`-tailing description in older docs is outdated.

### Session inspection (SQLite + SSE) — added 2026-07
OpenClaw **beta.2+ stores each agent's sessions in a per-agent SQLite DB** (`<OPENCLAW_AGENTS_DIR>/<agentId>/agent/openclaw-agent.sqlite`) instead of `trajectory.jsonl` files. The platform reads that store (read-only) to power the live/history session views. Three modules, all dependency-injected for unit testing:
- `src/services/sqliteReader.js` — the only module that touches SQLite. It shells out to the container's `python3` stdlib `sqlite3` (deliberately **no** `better-sqlite3`/CLI dep, zero image change), opening `file:<db>?mode=ro` so it never blocks the writing Gateway or corrupts the WAL. Short-lived process per query, forced timeout. Exposes `readRuntimeEvents` / `readTranscriptEvents` over tables `trajectory_runtime_events` (live, L3) and `transcript_events` (finalized history, L2); both are keyed `(session_id, seq)` with `seq` monotonic, so a single `seq` cursor pages incrementally.
- `src/services/sessionStore.js` — resolves `session_key → session_id` across **two OpenClaw schema generations** (tries `session_nodes`/`session_windows` [beta.5] then `session_routes`/`sessions` [beta.2/3]; a missing table just falls through). Also `getTranscript` (L2 history) and `pollRuntimeOnce` (L3 terminal classification, with a `session_entries.status` fallback for the empty-exit ambiguity).
- `src/routes/tasks/stream.js` + `session.js` — HTTP surface. `GET /api/tasks/:id/stream` is an **SSE** feed that polls `transcript_events` and pushes `trajectory`/`terminal` events; `GET /api/tasks/:id/trajectory` returns finalized history; `GET /api/tasks/:id/agent-info` merges `openclaw sessions list` with `meta.json`. Key subtlety: for Gateway-driven sessions `session_entries.status` stays `running` and `trajectory_runtime_events` stays empty, so the **terminal signal is derived from the FAQ-side `meta.json`** (`metaToTerminal`), not from session status.

`src/routes/tasks.js` is now a thin aggregator mounting `routes/tasks/{crud,session,agent,stream}.js`.

### Config layering
- `config/agents.json` — agents (`id`, `model`, `thinking`, `timeout`, `default`) + `skillName`. Edited at runtime via `/api/settings/*`.
- `config/openclaw.json` — the real OpenClaw gateway config. `configManager.js` **syncs** model/thinking/timeout from `agents.json` into `openclaw.json` on writes (and validates via `openclaw doctor`). New agent ids must already exist in `openclaw.json` — this app cannot register agents in OpenClaw at runtime.
- `src/utils/config.js` — env-driven runtime config (`PORT`, `DATA_DIR`, lark fallback). Note `.env.example` uses `PORT=3001`.

### Two path namespaces for task dirs (Docker gotcha)
`buildCommand()` and `getOutputPath()` use **`HOST_DATA_DIR`** when set (the host-visible path OpenClaw Gateway sees), otherwise the in-container `fileManager.getTaskDir()`. Both the Node service (reads/writes `meta.json`, polls outputs) and the OpenClaw Gateway (writes the 3 output files) must agree on the same physical directory. `buildCommand` enforces a path-traversal guard: the resolved task dir must start with the resolved data dir.

### Startup fail-fast
`server.js` runs `[startup-check]` before `app.listen`: `API_KEY` must be configured (and strong, checked by `middleware/auth.js#assertApiKeyConfigured`) and `dataDir` writable — either fatal aborts with `process.exit(1)`. Agents being empty is non-fatal (reported via `/api/ready`). `restoreQueue()` is awaited before accepting traffic.

### Auth & rate limiting
All `/api/*` routes require `x-api-key` (constant-time compared in `apiKeyAuth`), except `/api/health`, `/api/ready`, `/api/auth/verify`. Rate limits: global 1000/15min (GET poll paths on `/tasks`, `/settings`, `/health` are skipped), upload 70/15min, trigger 5/15min, auth 20/15min.

## The analysis skill (`skills/faq-analysis/SKILL.md`)

This is the prompt OpenClaw executes. It is **not** app code but its contract shapes the platform:
- Output contract: exactly 3 files in `{task-dir}/output/` — `revised-faq.md`, `analysis-report.md`, `score-summary.json`. `fileManager.checkOutput()` hard-codes these names; changing them requires changing both.
- Red line R1: `original.md` is the **only** source of truth; scoring must cite verbatim fragments grep-able from `original.md`.
- Uses `awk`-count + three-tier exit codes (0 pass / 1 real fail / 2 env error) for self-checks — avoids the `grep -c` no-match=exit-1 trap. Follow this pattern for any new reverse-validation greps.

## Conventions to follow

- **Logging**: use `require('../utils/logger').createLogger('<module>')` (pino). Dev auto-uses `pino-pretty`. Don't `console.log`.
- **Comments**: default to **no comments** unless requested; when requested, use concise Chinese at key/hard-logic nodes only (matches existing style — much of the codebase is Chinese-commented).
- **Language**: respond in Simplified Chinese by default (per `.trae/rules/project_rules.md`); code/comments in Chinese when added.
- **Git**: prefer local git CLI for commit/push; reserve GitHub MCP for PR/Issue/cross-repo ops. Run `npm test` before committing when changing `src/`.
- **Server/container writes**: when told "a task is running", do **no** write operations to the server/container (scp/docker exec/kubectl) — read-only queries only.
- **OpenClaw config**: hot-reloadable fields (`agents.defaults.compaction.*`) need only an `openclaw.json` edit; gateway port/auth-token changes require a container restart. Validate with `openclaw doctor` first.
- **No new `*.md`/README** unless explicitly asked. Major events may go to `docs/reports/yyyy-MM-dd-*.md`.
- `larkBot.js` is excluded from coverage; the lark integration is deprecated/legacy fallback.

## Security note

`config/openclaw.json` currently contains a live `TAVILY_API_KEY` checked into the repo. Do not echo secrets into logs/commits; consider rotating it and moving to env.
