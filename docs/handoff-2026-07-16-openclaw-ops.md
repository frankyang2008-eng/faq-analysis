# OpenClaw 部署运维 Handoff

> **创建时间**: 2026-07-16
> **服务器**: 115.191.54.21
> **OpenClaw 版本**: 2026.7.2-beta.1 (build a911e58)
> **适用场景**: 后续开发 / 运维接手 / 问题排查参考

---

## 一、环境概览

| 容器 | 镜像 | 网关角色 | bind mount (宿主 -> 容器) | 端口 |
|------|------|----------|---------------------------|------|
| **FAQ-V2** | `faq-v2-openclaw:2026.06.20-r26` | 附属进程（非托管） | `/usrdata/faq-v2/openclaw-data` -> `/home/node/.openclaw` | 网关 18789, web 33991 |
| **openclaw-explorer** | openclaw 官方镜像 | 容器主进程 | `/usrdata/openclaw-docker/data` -> `/home/node/.openclaw` | 网关 18789 |

两个容器都是 OpenClaw 2026.7.2-beta.1，同一台宿主机。

---

## 二、当前状态快照（2026-07-16 排查后）

| 项 | FAQ-V2 | openclaw-explorer |
|----|--------|-------------------|
| 网关 healthz | ✅ `{"ok":true,"status":"live"}` | ✅ `{"ok":true,"status":"live"}` |
| 网关 PID | 153 | 7 |
| 网关父进程 | node(7) -- **非托管，accidental parent** | tini(1) -- 容器主进程 |
| 网关 STAT | Sl（正常） | Sl（正常） |
| `.openclaw` 占用 | 114M | 668M |
| 宿主 bind mount 占用 | 114M | 642M |

**两个网关均健康运行，无异常。**

---

## 三、架构要点（重要）

### FAQ-V2 的进程树（关键区别）

```
tini(1)
  └─ node src/server.js(7)          ← FAQ-V2 Express web 应用 (port 33991)，不是空转进程
       └─ openclaw-gateway(153)     ← 网关，由 entrypoint.sh 用 nohup 启动
```

- `node src/server.js` (PID 7) 是 **FAQ-V2 自己的 Express web 应用**（路由 `/api/upload`, `/api/tasks`, `/api/trigger`, `/api/settings`, `/api/auth`，端口 33991）。它通过 `services/openclawRunner.js` 调用 `openclaw` CLI 执行分析任务。
- 网关由 `/usr/local/bin/entrypoint.sh` 在 Section 3 用 `nohup node /opt/openclaw/openclaw.mjs gateway --bind lan --port 18789 >> gateway.log 2>&1 &` 启动。
- Section 5 执行 `exec node src/server.js`，bash 被 node 替换（同 PID 7），node 因此成为网关的**意外父进程**。
- **node 不 supervise 网关**--网关死了它不会重启，也不会 `wait()` 回收（导致僵尸进程）。

### openclaw-explorer 的进程树

```
tini(1)
  └─ node openclaw.mjs gateway(7)   ← 网关就是容器主进程
```

- 网关是容器 PID 1 的直接子进程，容器重启策略 `unless-stopped` 会自动拉起。
- `openclaw gateway stop` -> 容器退出 -> 自动重启（间接有效）。

### entrypoint.sh 关键段（FAQ-V2）

```bash
# Section 3: 启动网关（后台）
nohup node /opt/openclaw/openclaw.mjs gateway \
    --bind lan --port 18789 >> "$GATEWAY_LOG" 2>&1 &
GATEWAY_PID=$!
# Section 4: 等 90s healthz
# Section 5: 启动 web 服务
cd /app
exec node src/server.js
```

---

## 四、已知问题与根因（2026.7.2-beta.1）

### 问题 1：`doctor --fix` 锁错误（设计行为，非 bug）

```
Error: Cannot run session SQLite import while the Gateway or another SQLite
maintenance command owns this OpenClaw state directory.
| gateway already running (pid X); lock timeout after 250ms
```

- `doctor --fix` 内部跑 `session-sqlite compact`，需独占 **state 目录锁**（与 SQLite 文件锁是两套）。
- 网关运行时一直持有此锁（250ms 超时），所以 `doctor --fix` 必然失败。
- **结论：不要在网关运行时跑 `doctor --fix`。这个命令在 2026.7.2-beta.1 上本身就是坏的（见问题 3），且完全不需要。**

### 问题 2：`openclaw gateway restart/stop` 在 FAQ-V2 上只停不启

- `start`/`stop`/`restart` 操作的是 **service 管理器**（launchd/systemd/schtasks），容器里没有这些。
- `restart`/`stop` 只能找到进程发 SIGTERM 停掉，日志：`"Gateway service disabled. Start with: openclaw gateway"`。
- 停掉后网关变**僵尸**（STAT=Z），因为父进程 node 不 `wait()` 回收。僵尸 PID 仍在进程表，`doctor` 的 `kill -0` 以为"网关还在"，锁仍释放不了。
- **结论：FAQ-V2 上永远不要用 `openclaw gateway restart/stop`。用 `docker restart FAQ-V2`。**

### 问题 3：3 个 FTS 触发器再生（beta 自相矛盾，但无害）

**根因文件**: `/opt/openclaw/dist/openclaw-agent-db-Co6rg-qf.js`

- 函数 `ensureMemoryPathFtsSchema` -> `ensureMemoryPathFtsTriggers`：**每次网关启动**时用 `CREATE TRIGGER IF NOT EXISTS` 重建 3 个触发器：
  - `memory_index_paths_fts_after_insert`
  - `memory_index_paths_fts_after_update`
  - `memory_index_paths_fts_after_delete`
- 代码注释称它们为 *"canonical"*（规范的）。
- 但 `doctor --session-sqlite compact` 判定它们 *"non-canonical"* -> 报 `unexpected trigger` -> `[sqlite_compact_failed]`。
- **同一版本自相矛盾**：一边创建，一边拒绝。DROP 无效--下次启动 `CREATE TRIGGER IF NOT EXISTS` 又建回来。

**关键结论：触发器对网关运行完全无害。** 网关启动时不跑 compact（启动日志只有 `gateway ready`，无任何 compact/触发器报错）。触发器只破坏 `doctor --fix`/`compact` 这个维护命令。

> 之前误诊为"触发器导致网关起不来"--实际是 `gateway restart` 把网关杀成僵尸了，与触发器无关。

---

## 五、运维操作手册

### ✅ 正确操作

| 目的 | 命令 |
|------|------|
| 重启 FAQ-V2 网关（首选） | `docker restart FAQ-V2` |
| 重启 explorer 网关 | `docker restart openclaw-explorer` |
| 轻量拉起 FAQ-V2 网关（不动 web） | `docker exec -d FAQ-V2 openclaw gateway run --bind lan --port 18789` |
| 检查网关健康 | `docker exec FAQ-V2 curl -s -m 3 http://127.0.0.1:18789/healthz` |
| 查网关日志 | `docker exec FAQ-V2 tail -100 /home/node/.openclaw/logs/gateway.log` |
| 查网关进程状态 | `docker exec FAQ-V2 ps -eo pid,ppid,stat,etime,args \| grep openclaw-gateway` |

### ❌ 禁止操作

| 命令 | 原因 |
|------|------|
| `openclaw gateway restart` (FAQ-V2) | 只停不启，留僵尸 |
| `openclaw gateway stop` (FAQ-V2) | 同上 |
| `openclaw doctor --fix` (两个容器) | beta 版坏的，锁冲突 + 触发器矛盾，且不需要 |
| `openclaw doctor --session-sqlite compact` | 同上 |
| DROP FTS 触发器 | 会再生，徒劳 |

### ⚠️ 特殊说明

- explorer 上 `openclaw gateway stop` 会让容器退出，`unless-stopped` 自动重启--**间接有效但不推荐**，仍建议直接 `docker restart`。
- 如必须跑 `doctor`（极其不推荐）：需先 `docker stop` 容器（完全停网关），再用宿主机 `python3`/`sqlite3` 直接操作 bind mount 下的 DB 文件。但 beta 版 compact 本身会因触发器报错，所以没意义。

---

## 六、本次清理记录（2026-07-16）

### 已清理（共回收 ~979MB）

| 容器 | 清理内容 | 回收 |
|------|----------|------|
| FAQ-V2 | 备份文件、`.migrated` 残留 | ~21M |
| explorer | 备份文件、`.migrated` 残留 | ~958M |

`.migrated` 文件已验证安全（数据已迁入 `state/openclaw.sqlite`，目标表 `cron_jobs`, `device_pairing_paired`, `flow_runs`, `task_runs`, `installed_plugin_index`, `plugin_state_entries` 等均存在）。

### 保留项

| 路径 | 大小 | 说明 | 可删? |
|------|------|------|-------|
| `FAQ-V2: agents/faq-analysis-v2/session-sqlite-import-archive/` | 39M | session-sqlite 迁移源文件归档（143 个文件，6/15~7/6 会话） | ✅ 已验证可删（44/44 session UUID 在 SQLite 中确认），用户选择暂留 |

`session-sqlite-import-archive/` 验证详情：
- 44 个 session UUID 全部在 `openclaw-agent.sqlite` 的 `sessions` 表中找到
- DB 侧：`sessions` 44 行、`session_entries` 44 行、`session_transcript_fts` 184 行（已建 FTS 索引）
- `.imported-TIMESTAMP` 后缀是 OpenClaw 确认的导入完成标记
- 11 个未匹配 UUID 是 `archive-tier.*` 的存储分层 ID（非 session，正常）

---

## 七、关键文件与路径速查

### 容器内

| 路径 | 说明 |
|------|------|
| `/opt/openclaw/openclaw.mjs` | OpenClaw 主程序 |
| `/opt/openclaw/dist/openclaw-agent-db-Co6rg-qf.js` | **触发器再生根因文件**（`ensureMemoryPathFtsTriggers`） |
| `/usr/local/bin/entrypoint.sh` (FAQ-V2) | 容器启动脚本，网关 + web 启动逻辑 |
| `/app/src/server.js` (FAQ-V2) | FAQ-V2 Express web 应用 |
| `/app/src/services/openclawRunner.js` (FAQ-V2) | web 应用调用 openclaw CLI 的封装 |
| `/home/node/.openclaw/` | OpenClaw state 目录（bind mount） |
| `/home/node/.openclaw/logs/gateway.log` | 网关日志 |
| `/home/node/.openclaw/agents/faq-analysis-v2/agent/openclaw-agent.sqlite` | FAQ-V2 agent DB（~20M，含 FTS 触发器） |
| `/home/node/.openclaw/state/openclaw.sqlite` | OpenClaw 主 state DB（explorer 80+ 表） |

### 宿主机

| 路径 | 说明 |
|------|------|
| `/usrdata/faq-v2/openclaw-data` | FAQ-V2 bind mount 源（114M） |
| `/usrdata/openclaw-docker/data` | explorer bind mount 源（642M） |
| 宿主机有 `python3` + `sqlite3`（`/usr/bin`）；容器内有 `python3` 但**无 `sqlite3` CLI / `better-sqlite3`** |

---

## 八、后续开发建议

### 1. 升级 OpenClaw 修复 beta bug（优先级中）
2026.7.2-beta.1 的触发器自相矛盾（agent-db 创建 vs compact 拒绝）应在正式版修复。升级后：
- `doctor --fix`/`compact` 可能恢复可用（但仍然不需要在运行时跑）
- 触发器问题可能自动解决
- **升级前务必备份** `/usrdata/*/openclaw-data` 整个目录

### 2. 改善 FAQ-V2 网关管理（优先级低）
当前网关是非托管进程，`restart`/`stop` 无效。可选方案：
- **方案 A**（推荐）：保持现状，统一用 `docker restart FAQ-V2`。简单可靠。
- **方案 B**：在 entrypoint.sh 里加一个轻量 supervisor（如 `s6-overlay` 或简单的 while+restart 循环），让网关死了能自动拉起。但增加复杂度。
- **方案 C**：把网关拆成独立容器（像 explorer 那样），FAQ-V2 容器只跑 web。架构最干净但改动大。

### 3. 不要尝试 patch 触发器逻辑（不推荐）
直接改 `openclaw-agent-db-Co6rg-qf.js` 的 `ensureMemoryPathFtsTriggers`（改为 no-op）或 compact 校验器，技术上可行但：
- minified 代码，脆弱
- 升级时被覆盖
- 触发器本身无害，没必要冒险
- 等官方修复更稳妥

### 4. 监控建议
- 定期检查两个网关 healthz（可加入 netopt 的监控脚本）
- 关注 `.openclaw` 目录增长（explorer 已 668M，未来可能需要清理 `session-sqlite-import-archive` 类归档）
- 不要把 `doctor --fix` 加入任何自动化 cron

---

## 九、相关记忆文件

- `memory/openclaw-fts-trigger-noncanonical.md` -- 触发器再生根因（已更正，含完整分析）
- `memory/openclaw-2026-7-1-migration-fatal.md` -- 2026.7.1 迁移致命错误（归档 legacy sidecar 文件修复）
- `memory/tun-tools-script.md` -- SSH 隧道脚本路径

---

## 十、一句话总结

两个网关都健康；`doctor --fix` 在 beta 版是坏的且不需要；FAQ-V2 重启网关只能用 `docker restart FAQ-V2`（`openclaw gateway restart` 只停不启留僵尸）；FTS 触发器会再生但无害（等升级修复）；已清理 ~979MB，`session-sqlite-import-archive`（39M）保留待用户决定。
