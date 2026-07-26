# FAQ-V2 容器内 OpenClaw Gateway 进程监督设计方案（supervisord）

**日期**：2026-07-26
**背景**：两次 cgroup OOM 后暴露的结构性缺陷——Gateway 死亡后无人拉起，只能重启整个容器
**决策**：采用 supervisord 进程监督，保留单容器架构；语义要求"崩了自动活、人停真的停"

---

## 0. 仓库事实查证结果（设计依据）

| 查证项 | 结论 | 证据位置 |
|---|---|---|
| 基镜像 | `node:24-bookworm-slim`（Debian 12），已装 `curl git lsof procps tini jq` 等，`tini` 来自 apt | `Dockerfile.v2:73,91-92` |
| 运行用户 | `USER node`（uid/gid 1000），entrypoint 与全部进程均非 root | `Dockerfile.v2:147` |
| PID 1 现状 | `ENTRYPOINT ["tini","-s","--","/usr/local/bin/entrypoint.sh"]` | `Dockerfile.v2:162` |
| **server.js 是否依赖 gateway 就绪** | **不依赖**。startup-check 只查 API_KEY / dataDir 可写 / agents.json，全文无 18789、无 /healthz 探测；对 gateway 的引用全是注释级（"Gateway 续跑 60-120s 补产物"的容错说明） | `src/server.js:336-413` |
| openclawRunner 调用方式 | `buildCommand()` 走 **CLI 直接 spawn**（`openclaw agent --agent ... --message ...`），生产日志证实以 `[agent/embedded]` 嵌入模式在 CLI 自身进程内跑，**不经网关** | `src/services/openclawRunner.js:378-410`、`docs/reports/2026-07-25-ui-ux-redesign-production-verification.md:108` |
| Gateway 的实际作用 | Control WebUI（SSH 隧道 38789）、崩溃后会话"续跑"补产物、`/stream` 实时事件（gateway 驱动会话写 transcript_events）。**Web 主链路（上传→分析→三产物）不依赖它** | `src/routes/tasks/stream.js:15-16`、`src/services/restoreClassifier.js:18` |
| compose healthcheck 现值 | `interval=30s, timeout=10s, retries=5, start_period=60s`（compose 覆盖 Dockerfile 内的 40s/5s 版本） | `docker-compose.v2.yml:127-132` |
| scripts 耦合度 | `faq-v2-verify.sh` 只通过 `docker exec` 探 18789/healthz 与配置（与进程结构无耦合）；`faq-v2-session-cleanup.sh` 依赖 **gateway.log 文件存在**；`faq-v2-upgrade/rollback.sh` 用 `--entrypoint openclaw` 覆盖入口查版本（不受影响） | `scripts/faq-v2-*.sh` |
| SQLite 竞争 | healthcheck.sh 明确注释"避免 `openclaw agents list` 与 Gateway 竞争 SQLite 锁"→ gateway 与 embedded CLI 共享同一 sqlite（WAL） | `docker/healthcheck.sh:8` |
| 资源限制 | memory 4G、nproc 1024、nofile 65536；`no-new-privileges:true` | `docker-compose.v2.yml:114-153` |

**关键设计推论**：既然 web 主链路不依赖 gateway，"web 必须等 gateway 就绪"是历史遗留的过强约束。新架构下两个 program 可并行启动，仅用 `priority` 保证 gateway 先被拉起，不再串行阻塞。

---

## 1. 目标架构

```
docker stop ──SIGTERM──▶ tini (PID 1, -s subreaper)
                           │  转发信号 / 收割孤儿僵尸
                           ▼
                 entrypoint.sh ──(初始化 1~2.6 完成后)──▶ exec supervisord -n
                                                            │
              ┌─────────────────────────────────────────────┼──────────────────────────┐
              ▼                                             ▼                          ▼
   [program:openclaw-gateway]                    [program:faq-web]        [eventlistener:fatal-exit]
   node openclaw.mjs gateway                     node src/server.js       任一 program 进 FATAL
   --bind lan --port 18789                       (port 33991)             → 杀 supervisord → 容器退出
   priority=10                                   priority=20              → restart:unless-stopped 兜底
   autorestart=unexpected                        autorestart=unexpected
   crash/OOM(137) → 自动拉起                      crash → 自动拉起
   supervisorctl stop → 真停                      supervisorctl stop → 真停
              │                                             │
   日志: gateway.log (supervisord 轮转)           日志: 容器 stdout (docker logs)
```

语义矩阵（"崩了自动活、人停真的停"）：

| 事件 | 进程结果 | supervisord 行为 | 容器结果 |
|---|---|---|---|
| gateway 被 cgroup OOM 杀 | SIGKILL（信号退出，等效 137） | unexpected → **自动重启**（backoff） | 容器不动，healthcheck 短抖动后恢复 |
| gateway panic / 非零退出 | exit≠0 | unexpected → 自动重启 | 同上 |
| `supervisorctl stop openclaw-gateway` | 收 stopsignal 退出 | 状态置 STOPPED，**不重启** | healthcheck 转 unhealthy（预期，运维可见） |
| gateway 连续 5 次起不来 | 进 FATAL | eventlistener 杀 supervisord | 容器退出 → `unless-stopped` 整容器重启 |
| `docker stop` | tini→supervisord→逐个 SIGTERM 子进程 | 优雅关停（priority 逆序，先 web 后 gateway） | 容器干净退出 |
| faq-web crash | exit≠0 | 自动重启（比整容器重启快得多） | 容器不动 |
| `openclaw gateway stop` CLI | 容器内无 systemd，**弃用**，文档明确禁止 | — | — |

---

## 2. PID 1 选型：保留 tini，supervisord 作为其唯一子进程

**决策：`tini -s -- entrypoint.sh`，entrypoint 末尾 `exec supervisord -n`。不让 supervisord 直接做 PID 1。**

理由：
1. **僵尸回收完备性**：supervisord 只收割自己直接 fork 的子进程。gateway/agent 会派生 grandchild（如 git、curl 子进程），若其父先死，孤儿会 reparent 到 PID 1——tini 能兜住；纯 supervisord 做 PID 1 时孤儿收割行为不可靠。
2. **信号传播已验证**：现有链路 `docker stop → SIGTERM → tini → 子进程` 是生产验证过的；只需把子进程从 `node server.js` 换成 `supervisord -n`。supervisord 收到 SIGTERM 会按 priority **逆序**停掉所有 program（先 web 后 gateway）再退出。
3. **改动最小**：Dockerfile ENTRYPOINT 行零改动。
4. entrypoint 中必须用 `exec`，避免 bash 残留在 tini 与 supervisord 之间吞信号。

注意 docker `stop_grace_period` 默认 10s：supervisord 默认给每个 program `stopwaitsecs=10`，两个串行最坏 20s+。**compose 增加 `stop_grace_period: 45s`**。

---

## 3. entrypoint.sh 改造（结构）

初始化步骤 1~2.6 **全部原样保留**（fail-fast 语义不变：配置缺失 `sleep 30; exit 1`，容器退出触发 `unless-stopped` 重试）。删除步骤 3/4/5（nohup 启动、90s 等待、exec node）。

```bash
#!/bin/bash
set -e; set -o pipefail; set -u
# ...（现有 log/fatal 函数、LOG_DIR 不变）...

# ===== 步骤 1 ~ 2.6：原样保留 =====
# 1   openclaw.json 存在性 + config validate（fail-fast: sleep 30; exit 1）
# 2   faq-analysis-v2 agent 只读检查
# 2.4 workspace/tasks symlink（幂等创建/修复）
# 2.4.1 agents/ 死 symlink 修复
# 2.4.2 prompt .md 中 /root/.openclaw 引用修复
# 2.5 gateway.controlUi.allowedOrigins 写入
# 2.6 /app/config /app/data owner 检测

# ===== 新步骤 3：移交给 supervisord =====
log "初始化完成，移交 supervisord 进程监督"
exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf
```

要点：
- 初始化仍在 supervisord 之前一次性跑完，任何 fatal 都发生在 supervisord 起来之前 → 容器退出 → docker 重启策略兜底，语义与现在一致。
- 步骤 2/2.5 调用 `openclaw config get/set` 与 `agents list` 时 gateway 尚未启动，与现状相同（这些 CLI 命令直接读写 openclaw.json/sqlite，不需要网关），无行为变化。
- 原"等待 gateway 90s"逻辑取消——就绪判定下沉到 supervisord `startsecs` + docker healthcheck。

---

## 4. supervisord 配置草案（可直接落地）

新增仓库文件布局：

```
docker/
├── entrypoint.sh                      # 改造（§3）
├── healthcheck.sh                     # 不变（一期）
└── supervisor/
    ├── supervisord.conf               # 主配置
    ├── conf.d/
    │   ├── openclaw-gateway.conf
    │   └── faq-web.conf
    └── fatal-exit-listener.sh         # FATAL 升级为容器退出
```

### 4.1 `docker/supervisor/supervisord.conf`

```ini
; FAQ-V2 supervisord 主配置（以 node 用户运行，非 root）
[unix_http_server]
file=/home/node/.supervisor/supervisor.sock   ; 容器内本地 socket（node 可写目录）
chmod=0700                                     ; 仅 node 用户可操作

[supervisord]
nodaemon=true                                  ; 前台运行，作为 tini 的直接子进程
pidfile=/home/node/.supervisor/supervisord.pid
logfile=/dev/stdout                            ; supervisord 自身日志进容器 stdout
logfile_maxbytes=0                             ; /dev/stdout 不可 seek，必须禁用轮转
loglevel=info
user=node                                      ; 显式声明（已是 node，防呆）
directory=/app

[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix:///home/node/.supervisor/supervisor.sock

[include]
files = /etc/supervisor/conf.d/*.conf
```

### 4.2 `docker/supervisor/conf.d/openclaw-gateway.conf`

```ini
[program:openclaw-gateway]
command=node /opt/openclaw/openclaw.mjs gateway --bind lan --port 18789
directory=/opt/openclaw
priority=10                       ; 先于 faq-web 启动；关停时逆序（后停）
autostart=true

; ---- 核心语义："崩了自动活、人停真的停" ----
autorestart=unexpected            ; 仅非预期退出才拉起
exitcodes=0                       ; 预期退出码=0（SIGTERM 优雅退出码需实测 V6；
                                  ;  若实测优雅退出为非 0，改为 exitcodes=0,<实测值>）
; supervisorctl stop 走 stopsignal 通道 → 状态 STOPPED，无论退出码都不会重启（人停真停）
; OOM SIGKILL → "terminated by SIGKILL" → 恒为 unexpected → 必然重启

; ---- 防重启风暴 ----
startsecs=15                      ; 存活 15s 才算 RUNNING
startretries=5                    ; 连续 5 次起不稳（退避 1s,2s,3s,4s,5s）→ FATAL

; ---- 停止行为 ----
stopsignal=TERM
stopwaitsecs=20                   ; 20s 内未退 → SIGKILL
stopasgroup=true                  ; SIGTERM 发给整个进程组（清理 gateway 派生子进程）
killasgroup=true

; ---- 日志：保留 gateway.log 文件（faq-v2-session-cleanup.sh 依赖），
;      supervisord 内建轮转替代无限追加 ----
stdout_logfile=/home/node/.openclaw/logs/gateway.log
stdout_logfile_maxbytes=50MB
stdout_logfile_backups=3
redirect_stderr=true
```

### 4.3 `docker/supervisor/conf.d/faq-web.conf`

```ini
[program:faq-web]
command=node /app/src/server.js
directory=/app
priority=20                       ; 后于 gateway 启动（仅排序，无就绪阻塞——
                                  ;  server.js 启动不依赖 gateway，agent 走 embedded CLI）
autostart=true

autorestart=unexpected
exitcodes=0
; server.js startup-check fatal 时 process.exit(1) → unexpected → 重试 startretries 次
; 持续失败（如 API_KEY 缺失）→ FATAL → eventlistener 退出容器 → unless-stopped 兜底
startsecs=10
startretries=3

stopsignal=TERM
stopwaitsecs=25                   ; 给 in-flight 请求与 queueManager 落盘留时间
stopasgroup=true                  ; 连带清理其 spawn 的 openclaw agent 子进程
killasgroup=true

; 日志直通容器 stdout/stderr（docker logs 可见，沿用 compose json-file 50m×5 轮转）
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
```

> 启动顺序取舍：**采用方案 A——取消 wait-for-gateway 强依赖**（依据 §0 查证：server.js 无任何 gateway 就绪检查，分析走 embedded CLI）。gateway 短暂未就绪只影响 WebUI/续跑，healthcheck 会如实反映。保守备选（方案 B）：faq-web `command` 换为 wrapper `wait-then-web.sh`（等 /healthz 最多 60s，超时照常 `exec node`，不 fail——避免 gateway FATAL 连坐 web）。

### 4.4 `docker/supervisor/fatal-exit-listener.sh`（FATAL 升级）

```ini
; conf.d/ 或 supervisord.conf 追加
[eventlistener:fatal-exit]
command=/etc/supervisor/fatal-exit-listener.sh
events=PROCESS_STATE_FATAL
autorestart=unexpected
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
```

```bash
#!/bin/bash
# 任一 program 进入 FATAL（startretries 耗尽）→ 杀掉 supervisord → 容器退出
# → docker restart: unless-stopped 整容器重启（保留"最后一道自愈"）
while true; do
  printf "READY\n"
  read -r line   # 收到 PROCESS_STATE_FATAL 事件头
  echo "[fatal-exit] 收到 FATAL 事件，退出容器交给 docker 重启策略: $line" >&2
  kill -SIGQUIT "$(cat /home/node/.supervisor/supervisord.pid)"
  printf "RESULT 2\nOK"
done
```

### 4.5 autorestart 语义细节

| 场景 | 退出方式 | supervisord 判定 | 行为 |
|---|---|---|---|
| cgroup OOM | 内核 SIGKILL（wait status=signal 9） | 信号终止恒为 unexpected | **重启**（必然满足） |
| 进程崩溃 | exit 1..255 且 ∉ exitcodes | unexpected | 重启 |
| SIGTERM 优雅退出（外部误发 kill） | exit code X（**需实测 V6**） | X∈exitcodes → 不拉起；X∉exitcodes → 拉起 | 按需调 exitcodes |
| `supervisorctl stop` | supervisord 主动 stopsignal | 状态机走 STOPPING→STOPPED | **永不重启**（与 exitcodes 无关） |
| STARTING 期内退出（<startsecs） | 任意 | 视为启动失败 | 退避重试 startretries 次 → FATAL |

---

## 5. 崩溃后重启的前置清理分析

| 项 | 结论 | 需要动作 |
|---|---|---|
| SQLite 锁 | POSIX advisory lock 随进程死亡由内核自动释放；WAL 模式下次打开自动 recovery | **无需清理** |
| 18789 端口 | 监听 socket 随进程死亡关闭；`stopasgroup/killasgroup` 保证无残留子进程占端口 | 无需清理（Node 默认 SO_REUSEADDR 兜底） |
| gateway.log | 由 supervisord 管道捕获，重启即续写新管道；轮转由 supervisord 负责 | 无需清理 |
| 半写会话/续跑 | `restoreClassifier` 已按"Gateway 续跑 60-120s 补产物"设计容错，gateway 快速复活更贴合该假设 | 无改动 |
| 内存缓解（可选，二期） | program 加 `environment=NODE_OPTIONS="--max-old-space-size=1536"` 让 gateway 在 OOM 前以 JS heap error 退出（exit≠0 同样触发重启，且不殃及 web） | 二期评估 |

---

## 6. 日志方案

- **openclaw-gateway → 文件 `gateway.log`**（supervisord 轮转 50MB×3）：保留现有运维习惯（session-cleanup 脚本依赖）。需要实时看时 `supervisorctl tail -f openclaw-gateway`。
- **faq-web → 容器 stdout/stderr**：与现状完全一致，`docker logs FAQ-V2` 行为不变，沿用 compose json-file 50m×5。
- **supervisord 自身 + 事件监听器 → stdout**：重启事件（`exited ... not expected / spawned`）出现在 `docker logs`，OOM 复活有审计痕迹。
- entrypoint 的 init.log 机制不变。

---

## 7. healthcheck 调整

抖动窗口数学：gateway 死亡→supervisord 检测（即时 SIGCHLD）→退避重启（最多 1s）→就绪（约 5~20s）。最坏 ≈30s，最多吃掉 **1 次** 健康探测失败；`retries=5 × interval=30s = 150s` 容忍窗远大于重启窗口（甚至覆盖 startretries=5 全部退避 ≈90s）。

结论：
1. **interval/timeout/retries/start_period 全部保持现值**（30s/10s/5/60s）。
2. healthcheck.sh 三查逻辑保持不变——gateway 被 `supervisorctl stop`（人为运维）时容器如实转 unhealthy 是**期望行为**（运维可见性）。备选豁免逻辑（gateway 处于 STOPPED 态跳过检查 1）一期不加，保持简单。

---

## 8. Dockerfile.v2 改动要点

```dockerfile
# ① runtime 阶段 apt 追加 supervisor（bookworm 提供 4.2.5，python3 已在装包列表中）
-        curl git hostname lsof openssl procps python3 tini jq tree && \
+        curl git hostname lsof openssl procps python3 supervisor tini jq tree && \

# ② 复制 supervisor 配置（root 拥有、全局可读即可；node 只需读）
 COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/entrypoint.sh
 COPY --chown=node:node docker/healthcheck.sh /usr/local/bin/healthcheck.sh
+COPY docker/supervisor/supervisord.conf /etc/supervisor/supervisord.conf
+COPY docker/supervisor/conf.d/ /etc/supervisor/conf.d/
+COPY docker/supervisor/fatal-exit-listener.sh /etc/supervisor/fatal-exit-listener.sh
-RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh
+RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh \
+              /etc/supervisor/fatal-exit-listener.sh

# ③ 运行时目录：追加 node 专属 socket/pid 目录（/home/node 在镜像层，非挂载，node 可写）
+    mkdir -p /home/node/.supervisor && \
+    chown -R node:node ... /home/node/.supervisor ...

# ④ ENTRYPOINT 不变：["tini","-s","--","/usr/local/bin/entrypoint.sh"]
```

非 root 权限要点：socket/pidfile 都在 `/home/node/.supervisor/`（chmod 0700，仅 node）；`no-new-privileges` / cap_drop 均不受影响（supervisord 纯 Python，无 setuid 需求）。compose 侧追加 `stop_grace_period: 45s`，image tag `r28 → r29`。

---

## 9. supervisorctl 运维接口

Socket：`unix:///home/node/.supervisor/supervisor.sock`（0700，node 专属；`docker exec` 默认即 node 用户）。镜像内放 2 行包装脚本 `/usr/local/bin/svc`（`exec supervisorctl -c /etc/supervisor/supervisord.conf "$@"`）：

```bash
docker exec FAQ-V2 svc status
docker exec FAQ-V2 svc stop openclaw-gateway     # 人停真停
docker exec FAQ-V2 svc start openclaw-gateway
docker exec FAQ-V2 svc restart openclaw-gateway
docker exec FAQ-V2 svc restart faq-web
docker exec -it FAQ-V2 svc tail -f openclaw-gateway
```

**运维约定：`openclaw gateway start/stop/restart` 在容器内作废，一律用 supervisorctl（svc）。** 需同步更新 AGENTS.md / QUICK_REFERENCE 相关表述；configManager 注释中"gateway port/token 变更需容器重启"可放宽为 `svc restart openclaw-gateway`。

---

## 10. 部署与回滚

部署（遵循"先本地→提交→再同步服务器"规则）：
1. 本地修改：`Dockerfile.v2`、`docker/entrypoint.sh`、新增 `docker/supervisor/*`、`docker-compose.v2.yml`（image tag `r28→r29`、`stop_grace_period: 45s`）。
2. 本地构建验证：`docker compose -f docker-compose.v2.yml build` + §11 验证清单 V1–V10。
3. `npm test`（改动不涉及 src/，预期仅既有已知失败）→ git commit。
4. 同步服务器 `/usrdata/faq-v2`（rsync/scp 改动文件，不直接改服务器）。
5. 确认无任务在跑后：`API_KEY=... docker compose -f docker-compose.v2.yml up -d --build`。
6. `scripts/faq-v2-verify.sh` 全量校验 + E2E。

回滚路径：
- **L1 镜像回滚**：旧镜像 `faq-v2-openclaw:2026.06.20-r28` 仍在本机，compose 改回 tag + 还原 Dockerfile/entrypoint → `up -d`。
- **L2 git 回滚**：revert 提交后重新同步 + rebuild。
- **回滚安全性**：零数据结构变更（不动 openclaw-data、tasks、meta.json、agents.json），回滚无迁移成本；唯一残留是 gateway.log.1..3 轮转文件，无害。

---

## 11. 验证清单

| # | 验证项 | 操作 | 通过标准 |
|---|---|---|---|
| V1 | 双进程启动 | `docker exec FAQ-V2 svc status` | 两 program 均 RUNNING；`ps -ef` 树为 tini→supervisord→2×node |
| V2 | **模拟 OOM 自动拉起** | `docker exec FAQ-V2 pkill -9 -f "openclaw.mjs gateway"` | docker logs 出现 `exited ... not expected` + `spawned`；≤30s 内 `/healthz` 恢复；容器保持 healthy |
| V3 | 人停真停 | `svc stop openclaw-gateway`，观察 ≥2min | STOPPED 不复活；healthcheck 按预期转 unhealthy；`svc start` 可恢复 |
| V4 | docker stop 优雅退出 | `docker stop FAQ-V2` 计时 | <45s 退出；web 先停（priority 逆序）、两进程收 SIGTERM；无僵尸残留 |
| V5 | FATAL 升级 | 临时把 gateway command 改错触发 5 次失败 | FATAL → eventlistener 杀 supervisord → 容器退出 → unless-stopped 重启 |
| V6 | **实测优雅退出码** | 对 gateway 进程 `kill -TERM`，看 exit code | 记录实测值；若非 0 → 更新 `exitcodes=0,<值>` 并复测 V2/V3 |
| V7 | healthcheck 流转 | V2/V3 期间 `docker inspect --format '{{.State.Health.Status}}'` | V2 全程 healthy；V3 约 150s 后 unhealthy |
| V8 | E2E 三产物契约 | 上传 `test-files/original.md`+`faq.md` → 触发分析 | 5–15min 内 output/ 三产物齐全；meta.json 状态流转正常 |
| V9 | 分析中杀 gateway | E2E 运行中执行 V2 | embedded agent 不受影响，任务照常完成 |
| V10 | web 崩溃自愈 | `docker exec FAQ-V2 pkill -f "src/server.js"` | faq-web 秒级重启；`restoreQueue()` 正常恢复队列；无任务被误标 failed |

---

## 12. 风险表与不变量守护

| 风险 | 等级 | 缓解 |
|---|---|---|
| gateway SIGTERM 退出码未知，exitcodes 配错导致"误停不拉/误拉" | 中 | V6 实测后定稿；`supervisorctl stop` 语义不受 exitcodes 影响 |
| web 崩溃改为进程级重启后，`restoreQueue()` 触发频率上升（唯一可标 failed 的路径） | 中 | V10 专项验证；restoreClassifier 本就为此设计（3×90s 复查），契约不变 |
| OOM 根因未除，只是恢复自动化 | 中 | 本方案先解决"死了没人管"；二期评估 `--max-old-space-size` 与限额 |
| supervisord 自身被 OOM 杀 | 低 | 常驻 ~20-30MB，OOM score 远低于 node；死了则 tini 退出→容器退出→unless-stopped 兜底 |
| `stop_grace_period` 不足导致强杀 | 低 | compose 设 45s > stopwaitsecs(25+20) 上界 |
| 方案 B wrapper 非 exec 吞信号 | 低 | wrapper 必须以 `exec node` 结尾 |
| gateway.log 轮转影响依赖脚本 | 低 | 轮转为 `gateway.log.1` 后缀式，`grep gateway.log` 类用法不受影响 |

**不变量核对**（AGENTS.md）：只动进程编排层，不触碰 no-auto-fail、3 文件输出契约、queueManager 并发常数、meta.json 状态模型、HOST_DATA_DIR 路径共识（symlink 步骤原样保留）、node 用户运行。
