# AGENTS.md

Compact guide for coding agents working **on the FAQ-V2 platform** (the Node.js orchestrator around the OpenClaw CLI).
For deep architecture read [`CLAUDE.md`](./CLAUDE.md). For the OpenClaw analysis agent's own prompt see [`docs/agent-prompts/AGENTS.md`](./docs/agent-prompts/AGENTS.md) — that file governs the AI skill, **not** this codebase.

## Commands

```bash
npm run dev            # nodemon dev server (src/server.js)
npm start              # node src/server.js (production)
npm test               # jest --runInBand --forceExit  (all tests)
npm run test:unit      # tests/unit/ only
npm run test:integration
npm run test:security  # tests/security/ only
npm run test:coverage  # enforces thresholds (branches 75, functions/lines/statements 80)
```

Single test / pattern:
```bash
npx jest tests/unit/queueManager.test.js
npx jest -t "test name pattern"
```

- Jest is configured with `testTimeout: 60000` and `testMatch: **/tests/**/*.test.js` — keep new tests under `tests/`.
- `npm test` has **pre-existing failing tests** (see `agent.md` §2.4/§2.5: stale integration assertions + nudge-string drift). These are unrelated to most changes — don't "fix" them by deleting unless that's the task.
- Coverage excludes `larkBot.js` (deprecated lark fallback). When changing `src/`, run `npm test` before committing.

## Production layout uses the `.v2` files

Deploy targets **`docker-compose.v2.yml`** + **`Dockerfile.v2`** + **`.env.v2`**, not the non-`.v2` variants. The `.v2` compose builds a single container bundling both the FAQ Node app and the OpenClaw Gateway. To rebuild/deploy:
```bash
API_KEY=... docker compose -f docker-compose.v2.yml up -d --build
```
The compose file pins `OPENCLAW_VERSION` (build arg) and image tag — bump both together on upgrades.

## Architecture invariants (do not break without intent)

- **No database.** All task state is `meta.json` files on disk under `DATA_DIR` (`data/tasks/<taskId>/`). `src/services/fileManager.js` is the single owner of disk I/O for tasks.
- **`queueManager.js` is the core**: in-memory singleton EventEmitter enforcing MAX_CONCURRENT=3, MAX_PER_AGENT=1, MAX_QUEUE_PER_AGENT=3. `server.js#restoreQueue()` rehydrates from disk on startup.
- **No-auto-fail design (重要).** On CLI non-zero exit, JSON parse failure, `status≠ok`, or poll timeout, do **not** set `status='failed'`. Release the concurrency slot (`queueManager.fail(taskId)`) but leave `status='analyzing'` and write diagnostics (`failReason`, `failCategory`, `runtimeFailed`, `runtimeExitedAt`). User decides abort/retry. Only the restart-recovery path may mark `failed` (after a 3×90s recheck loop — see CLAUDE.md).
- **Output contract is hard-coded.** `fileManager.checkOutput()` requires exactly 3 files in `{task-dir}/output/`: `revised-faq.md`, `analysis-report.md`, `score-summary.json`. Renaming any requires changing both the skill and `checkOutput`.
- **Path namespaces (Docker gotcha).** `buildCommand()` / `getOutputPath()` use `HOST_DATA_DIR` when set (the host-visible path the OpenClaw Gateway sees), else the in-container `fileManager.getTaskDir()`. Both Node and Gateway must agree on the same physical dir. `buildCommand` enforces a path-traversal guard: resolved task dir must start with resolved data dir.
- **Config layering.** `config/agents.json` (agents + skillName, runtime-editable via `/api/settings/*`) is the source of truth; `configManager.js` **syncs** model/thinking/timeout into `config/openclaw.json` (the real OpenClaw gateway config) on writes and validates with `openclaw doctor`. New agent ids must already exist in `openclaw.json` — this app cannot register agents in OpenClaw.

## Conventions

- **Logging**: `require('../utils/logger').createLogger('<module>')` (pino). Dev auto-enables `pino-pretty`. Don't `console.log`.
- **Comments**: default to **none**. When requested, use concise **Chinese** at key/hard-logic nodes only (matches existing style).
- **Language**: respond in **Simplified Chinese** by default (per `.trae/rules/project_rules.md`); code/comments in Chinese when added.
- **Git**: prefer local git CLI for commit/push; reserve GitHub MCP for PR/Issue/cross-repo ops. Run `npm test` before committing when changing `src/`.
- **Server/container writes**: when told "a task is running", do **no** write operations to the server/container (scp/docker exec/kubectl) — read-only queries only.
- **OpenClaw config**: hot-reloadable fields (`agents.defaults.compaction.*`) need only an `openclaw.json` edit; gateway port/auth-token changes need `docker exec FAQ-V2 svc restart openclaw-gateway` (no container restart). Validate with `openclaw doctor` first.
- **Process supervision (r29+)**: supervisord manages `openclaw-gateway` + `faq-web` inside the container. Operate via `docker exec FAQ-V2 svc status|stop|start|restart|tail <program>`. `openclaw gateway start/stop/restart` CLI is **deprecated in-container** (needs systemd/launchd; bypassing the supervisor causes false "unexpected exit" restarts). Crash/OOM → auto-restart; `svc stop` → stays stopped; FATAL → container exit → `unless-stopped` fallback.
- **No new `*.md`/README** unless explicitly asked. Major events may go to `docs/reports/yyyy-MM-dd-*.md`.
- `larkBot.js` is excluded from coverage; the lark integration is deprecated/legacy fallback.

## Skill vs. app code

`skills/faq-analysis/SKILL.md` is the **prompt OpenClaw executes** — not app code. Its contract shapes the platform (the 3-file output, R1: `original.md` is the only source of truth, `awk`-count + three-tier exit codes for self-checks). It uses an `awk`-count + `exit 0/1/2` pattern to avoid the `grep -c` no-match=exit-1 trap — follow this for any new reverse-validation greps.

## Security

- `API_KEY` must be configured and strong at startup (`middleware/auth.js#assertApiKeyConfigured`), else `process.exit(1)`. All `/api/*` routes require `x-api-key` (constant-time compared) except `/api/health`, `/api/ready`, `/api/auth/verify`.
- Rate limits: global 1000/15min (GET poll paths on `/tasks`, `/settings`, `/health` skipped), upload 70/15min, trigger 5/15min, auth 20/15min.
- `config/openclaw.json` currently contains a live `TAVILY_API_KEY` checked into the repo. Do not echo secrets into logs/commits; consider rotating + moving to env.

## E2E validation fixtures

`test-files/original.md` (~1KB product intro) + `test-files/faq.md` (~446B deliberately vague FAQ) are the standard end-to-end validation pair. Upload → trigger → expect the 3-file output set within ~5–15 min.
