# UI/UX 重设计生产部署验证报告

**日期**：2026-07-25
**部署版本**：main `8f9b945`（merge: UI/UX 全量重设计，含 skill-optimization 27 commits，HEAD `ba545cb`）
**目标环境**：115.191.54.21 · 容器 FAQ-V2 · 端口 127.0.0.1:33991
**结论**：**前端部署与功能验证全部通过（PASS）**，无回归，无需回滚。
**事故记录**：验证期间及次日凌晨容器内 OpenClaw Gateway 两次被 cgroup OOM 杀死（均与本次前端改动无关）。第一次 23:58 重启容器恢复（第五节）；第二次 2026-07-26 00:24 触发，已通过内存限额 2G→4G 结构性修复，task-20260725-002 经重启恢复机制自动转 completed（第六节）。

---

## 一、部署过程

| 步骤 | 结果 |
|---|---|
| 本地合并 skill-optimization → main（--no-ff） | ✅ `8f9b945`，无冲突 |
| 合并结果单测 `npx jest tests/unit/ --runInBand --forceExit` | ✅ 15 套件 / 378 用例全绿 |
| 推送 origin main + skill-optimization | ✅ `8d471e7..8f9b945` / `8d471e7..ba545cb` |
| 服务器预检（只读） | ✅ 容器 healthy（Up 32h），运行中 analyzing 任务 = 0，可安全写入 |
| 服务器备份 | ✅ `/usrdata/faq-v2/backup/public.bak-20260725` |
| 文件同步（scp → install） | ✅ 仅 4 个前端文件（后端零改动已核实：diff 范围 = public/ + docs/ + tests/ + .gitignore） |
| MD5 一致性比对 | ✅ 4/4 本地与服务器完全一致 |
| 容器重启 | 无需（`public/` 为 bind mount，Express 按请求直读） |

同步文件与 MD5：

| 文件 | MD5 |
|---|---|
| public/index.html | a0f28dd1b2b487623ae9208e08a5e6f3 |
| public/css/style.css | f366a0c91298fc66a9a21068e059275f |
| public/js/app.js | c05eed2456a5cf500feaa6863096e324 |
| public/js/taskDisplay.js（新增） | f429c798d40af542971d839ee378b995 |

## 二、功能验证矩阵

### 1. 服务健康与鉴权

| 项目 | 预期 | 实测 | 结果 |
|---|---|---|---|
| GET /api/health | status=ok | `{"status":"ok"}` | ✅ |
| GET /api/ready | ready=true, openclaw ok | `{"ready":true,"checks":{"dataDir":"ok","agents":"ok (1)","openclaw":"ok"}}` | ✅ |
| GET /api/tasks 无 key | 401 | 401 | ✅ |
| GET /api/tasks 带 key | 200 | 200 | ✅ |

### 2. 新 UI 静态资源（对生产端口实测 curl）

| 标记 | 说明 | 实测 | 结果 |
|---|---|---|---|
| toast-stack | 右上角堆叠 toast 体系 | 1 处 | ✅ |
| data-resolved-theme | head 内联主题防闪白脚本 | 1 处 | ✅ |
| faq-theme | 主题三态切换器（localStorage key） | 1 处 | ✅ |
| upload-columns | 上传单页双栏布局 | 1 处 | ✅ |
| focusUploadColumns | "添加更多任务"滚动+脉冲修复 | 1 处 | ✅ |
| modal-overlay / modal-card | 统一 Promise 模态框 | 各 1 处 | ✅ |
| "下一步" | 旧两步向导已移除 | 0 处 | ✅ |
| /js/taskDisplay.js | 派生状态纯函数（deriveDisplayStatus） | 200, 2705B, 3 处匹配 | ✅ |
| /js/app.js | focusUploadColumns/appConfirm/needs_attention | 200, 58519B, 8 处匹配 | ✅ |
| /css/style.css | uploadColumnPulse/--success-text 语义 token | 200, 46442B, 11 处匹配 | ✅ |
| /js/batchAnalyzer.js | 既有纯函数不变 | 200, 2594B | ✅ |

### 3. 业务 API

| 项目 | 实测 | 结果 |
|---|---|---|
| GET /api/settings/agents | 1 个 agent：faq-analysis-v2（deepseek-v4-flash, thinking=medium, timeout=1800） | ✅ |
| GET /api/tasks | 30 个历史任务正常返回 | ✅ |
| POST /api/upload（original+faq 双文件） | success，task-20260725-001，imageRefs 检测正常 | ✅ |
| POST /api/trigger/:taskId | 入队成功，position=0，agent 信息完整 | ✅ |
| GET /api/tasks/:id/stream（SSE） | connected → subscribed(sqlite-runtime) → trajectory 事件流正常 | ✅ |
| GET /api/tasks/:id | status/agentId/triggeredAt/queuedAt 字段齐全 | ✅ |
| GET /api/tasks/:id/output/:file | 3 个产物均 200（821B / 1464B / 2276B） | ✅ |

### 4. E2E 全链路（test-files 标准验证对）

- 输入：`test-files/original.md`（~1KB）+ `test-files/faq.md`（~446B）
- 时间线：15:34:55 上传 → 15:35:44 触发入队 → 15:42:19 完成，**全程 6.5 分钟**（正常区间 5–15 分钟）
- 终态：`status=completed`，`failReason=null`，`terminalError=null`
- 产物契约：`analysis-report.md` + `revised-faq.md` + `score-summary.json` 三文件齐全，`missing=[]`
- score-summary.json 内容正确：skill_version=3.3-single-session，total_questions=6，评分分布正常

**结果：✅ PASS**

## 三、观察项（非阻塞）

1. **瞬时 failReason 后自愈**：轮询第 13 次出现 `Agent 返回异常状态: undefined（由用户决定是否放弃）`，此时 3 文件产物已生成，下一轮即转 `completed` 且 failReason 清空。属 no-auto-fail 设计 + 产物完成检测竞态的正常表现，无需处理。
2. **遗留后端问题（红线外，已知）**：`openclawRunner.js:472-484` trigger 未清 `runtimeFailed/runtimeExitedAt`，重试后 SSE 可能立即收 terminal。建议后续单独处理。
3. **Tailwind CDN 无 SRI**：用户明确保留 CDN 方式，仅记录。
4. **浏览器端手动回归**：本地验证环境（33990）已由用户完成 7 项清单确认；生产端建议用户访问 http://localhost:33991（SSH 隧道）做一次强制刷新目检（主题切换 / 深色模式），本报告 curl 层验证已覆盖资源与标记正确性。

## 四、回滚方案

如需回滚前端：

```bash
ssh root@115.191.54.21 'cp -a /usrdata/faq-v2/backup/public.bak-20260725/. /usrdata/faq-v2/public/'
```

bind mount 直读，回滚即时生效，无需重启容器。

## 五、验证期间事故：OpenClaw Gateway OOM（已恢复）

### 时间线（CST）

| 时间 | 事件 |
|---|---|
| 23:33 | 预检：容器 healthy（Up 32h），网关正常 |
| 23:34:55 | E2E 上传 task-20260725-001 |
| 23:35:02 | **内核 cgroup OOM**：容器 2GiB 限额打满，oom-killer 杀死 openclaw-gateway（RSS ~830MB，自 7/24 起累积；dmesg 首次 OOM 记录） |
| 23:35:44–23:42 | 分析由 `openclaw agent` CLI 以 embedded 模式在自身进程内完成（gateway.log `[agent/embedded]` 可证），产物真实有效 |
| 23:35:47 起 | Docker healthcheck 连续失败，容器转 unhealthy；网关仅剩僵尸进程；`unless-stopped` 策略不处理 unhealthy，无自动恢复 |
| 23:58 | `docker restart FAQ-V2`（0 运行中任务）；网关重启，3 插件加载、openviking 初始化无报错，内存回落 504MiB/2GiB，healthy |

### 根因与诱因

- 根因：容器 2GiB 内存限额下，网关常驻 ~830MB（32h 缓慢增长）+ Node 服务 + 每次 `/api/ready`、healthcheck、触发都会 spawn ~250MB 的 `openclaw` CLI 进程；验证期间多路并发调用叠加，瞬时打满 cgroup。
- 本次前端改动（仅 public/ 静态文件）与事故无因果关系。

### 验证方法缺陷（已修正）

- `/api/ready` 的 `openclaw:ok` 是 CLI 级探测，**探测不到网关进程死亡（假阳性）**；E2E 后未复查 `docker ps` 健康态导致漏检。
- 修正：生产验证清单必须包含 `docker ps` 健康态 + 网关端口/进程存活 + gateway.log 无报错三项，且在 E2E 前后各做一次。

### 后续建议

1. ~~容器内存限额 2GiB 偏紧，建议调至 3–4GiB~~ **已落实**：2026-07-26 00:4x 已调整为 4GiB 并 recreate（见第六节）
2. 增加 unhealthy 自动恢复（autoheal 或 gateway 进程监督）
3. `/api/ready` 的 openclaw 检查改为探测网关端口而非 CLI 可用性

## 六、第二次 OOM 与结构性修复：内存限额 2G → 4G（2026-07-26）

### 时间线（CST）

| 时间 | 事件 |
|---|---|
| 00:24:42 | **第二次 cgroup OOM**：oom-killer 再次杀死 openclaw-gateway（RSS ~1032MB，重启后仅 26 分钟即增长至此，期间正在运行用户触发的 task-20260725-002） |
| 00:24 起 | 容器再次转 unhealthy；任务 002 分析中断（产物 2/3，缺 analysis-report.md） |
| 00:4x | 用户决策：内存限额调整为 4G。备份 compose 后 `sed` 修改第 141 行 `memory: 2G → 4G`，`docker compose -f docker-compose.v2.yml up -d` recreate |
| 00:4x | 复验：`docker inspect` Memory=4294967296，healthy，网关 + 3 插件正常加载，内存 443.4MiB/4GiB |
| recreate 后 | `restoreQueue` 重启恢复将 002 判为产物不完整，进入 3×90s 复查队列 |
| ~00:5x | 后台看护确认：002 在复查期内转为 **completed**，3 产物齐全，failReason=null，无需人工重触发；容器内存稳定 428.6MiB/4GiB |

### 第二次 OOM 根因（dmesg 进程表核算）

cgroup 内进程总和 ≈ 2.4–2.5GB，结构性超出 2GiB 限额：

| 进程 | RSS |
|---|---|
| openclaw-gateway（运行 002 分析 + openviking assemble tokenBudget=857112，sqlite 会话锁持有 359s） | ~1032MB |
| openclaw-logs（用户 Control UI logs.tail 侧车） | ~459MB |
| openclaw-openviking 侧车 | ~360MB |
| openclaw-agent | ~262MB |
| node（FAQ 平台） | ~85MB |
| 各类 wrapper | ~270MB |

结论：**2GiB 限额在"网关跑任务 + Control UI 侧车并存"的正常业务形态下必然打满**，与前端部署无因果关系。4GiB 为结构性修复。

### 变更记录与回滚

- 修改文件：`/usrdata/faq-v2/docker-compose.v2.yml` 第 141 行（deploy.resources.limits.memory: 2G → 4G）
- 备份：`/usrdata/faq-v2/backup/docker-compose.v2.yml.bak-20260726-mem2G`
- 本地回记：`3307f01`（memory 4G）、`e8df545`（版本锚点 beta.3/r28），本地与服务器 compose 已逐字节一致
- 回滚：还原备份文件后 `docker compose -f docker-compose.v2.yml up -d` recreate 即可

### task-20260725-002 最终验证结论

- 终态：`status=completed`，`failReason=null`，无人工干预（no-auto-fail + 重启恢复复查机制生效）
- 产物契约：`analysis-report.md` + `revised-faq.md` + `score-summary.json` 3/3 齐全，`missing=[]`
- 恢复路径：OOM 中断（产物 2/3）→ 4G recreate → `restoreQueue` 判定产物不完整 → 3×90s 复查期内检出 3/3 → 自动置 completed
- 修复后容器内存稳定：428.6MiB / 4GiB（占用约 10%）

**结果：✅ PASS**
