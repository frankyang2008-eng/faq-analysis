# FAQ-V2 全面技术审查报告

**审查日期**：2026-06-16
**审查范围**：src/ + tests/ + scripts/ + docs/ + skills/faq-analysis/SKILL.md
**审查人**：frank（后台架构）

---

## 一、执行摘要

| 维度 | 风险数 | P0 | P1 | P2 |
|---|---|---|---|---|
| 系统隐患 | 12 | 3 | 6 | 3 |
| 测试问题 | 6 | 1 | 3 | 2 |
| 配置/遗留 | 6 | 2 | 1 | 3 |
| 文档未闭环 | 6 | 1 | 3 | 2 |
| FAQ Skill | 8 | 2 | 4 | 2 |
| **合计** | **38** | **9** | **17** | **12** |

**整体结论**：核心链路（升级/回退/验证、容器化、Agent 通信）已稳定可用；但**测试套件存在必失败用例**、**示例配置含真实样式凭据**、**Skill 红线策略与模型行为存在落差**这三类问题需要本周内闭环。

---

## 二、系统隐患（src/）

### P0-1 测试套件存在必失败用例（高）

| 维度 | 详情 |
|---|---|
| 文件 | `tests/security/rate-limit.test.js:65-72` vs `src/server.js:37-65` |
| 现象 | 用例硬断言 `max: 100` / `max: 10`，实际配置 `max: 1000` / `max: 70`，CI 必红 |
| 根因 | 测试与源码字符串硬耦合，没有抽象到独立配置文件 |
| 建议 | 抽出 `src/config/rate-limits.js`，测试 `import` 该模块比对数值 |

### P0-2 .env.v2.example 包含真实样式凭据（高）

| 维度 | 详情 |
|---|---|
| 文件 | `.env.v2.example:21,27` |
| 现象 | `OPENCLAW_GATEWAY_TOKEN=b9ed8b5f...`（64 hex）、`TAVILY_API_KEY=tvly-dev-...` |
| 根因 | 早期开发遗留，未替换为占位符 |
| 建议 | 改 `<openssl rand -hex 32>` / `<your-tavily-key>`；用 `gitleaks` 扫历史；如 Tavily key 仍有效需立即 revoke |

### P0-3 uncaughtException 直接 process.exit(1)（高）

| 维度 | 详情 |
|---|---|
| 文件 | `src/server.js:140-148` |
| 现象 | 子进程不被 SIGTERM 清理；任务停留 analyzing；文件锁悬挂 |
| 根因 | 缺少 graceful shutdown 编排 |
| 建议 | 实现 `gracefulShutdown(signal)`：停接受请求 → abortAll() → 释放锁 → 关 watcher → 10s 兜底 |

### P1-1 fileManager 大量同步 fs API（中高）

| 现象 | `readFileSync/writeFileSync/existsSync` 在请求路径阻塞事件循环 |
|---|---|
| 影响 | 并发 SSE/轮询时显著拖慢 |
| 建议 | 全量切 `fs.promises`；meta 加 LRU；id-history 用 `appendFile` |

### P1-2 configManager execSync 调 openclaw CLI（中）

| 现象 | `execSync('openclaw config validate')` 阻塞主线程 |
|---|---|
| 建议 | 改 `execFile` 异步；schema 预校验缩短锁持有时间 |

### P1-3 trajectoryWatcher 同步 stat + 500ms 轮询（中）

| 现象 | 共享池每 500ms statSync + readFileSync(range) |
|---|---|
| 建议 | 改 `fs.promises.stat` + `createReadStream`；加 idleTimeoutMs |

### P1-4 queueManager 重启丢失（中）

| 现象 | 内存队列依赖 meta.queuedAt 恢复，崩溃后可能"幽灵 analyzing" |
|---|---|
| 建议 | DATA_DIR 维护 queue.json 单源数据；启动时 pid 校验 |

### P1-5 openclawRunner maxBuffer = 50MB（中）

| 现象 | 长任务 stdout 累积可能 ENOBUFS；JSON 解析失败无超时 |
|---|---|
| 建议 | 改 `spawn` + 流写盘；pendingDecisionTimeoutMs=24h 兜底 |

### P1-6 apiKey query 兜底（中）

| 现象 | EventSource 不能设 header → query 携带 → 反代/历史/access log 泄漏 |
|---|---|
| 建议 | SSE 改一次性 ticket（5 分钟过期、单次使用）；logger 脱敏 apiKey |

### P2-1 upload.js execSync df 检测（低）

| 建议 | 改 `fs.promises.statfs`；缓存 5-10s |

### P2-2 globalLimiter skip GET（低）

| 现象 | /tasks /settings /health 完全无 rate limit |
|---|---|
| 建议 | 单独宽松 limiter（如 6000/15min/ip） |

### P2-3 larkBot 已废弃但仍可 require（低）

| 建议 | 物理删除并清理 config.lark；或加 deprecated 哨兵 |

---

## 三、测试套件问题

### P0-4 集成测试 if(200) else 429 妥协断言（中→升 P0 因影响 CI 信号）

| 文件 | tests/integration/{tasks,trigger,upload,settings}.test.js |
|---|---|
| 现象 | 多处 `expect(status).toMatch(...)` 放过 429，掩盖真实失败 |
| 建议 | 测试环境 `NODE_ENV=test` 时禁用 rate limit；保留 1-2 个专测 429 |

### P1-7 openclawRunner.test.js 1297 行（中）

| 建议 | 拆 4 文件：buildCommand / runAnalysis / abort / watcher-integration |

### P1-8 util.promisify mock 失效（中）

| 现象 | 顶层 require 早于 doMock，导致 abort/timeout 分支未真覆盖 |
|---|---|
| 建议 | 改 `jest.mock('child_process')` 顶层 mock |

### P1-9 覆盖盲区（中）

| 缺失场景 |
|---|
| server.js restoreQueue 集成测试 |
| configManager 文件锁并发测试 |
| trajectoryWatcher 静默/异常关闭 |
| apiKeyAuth 缺 API_KEY fail-secure |
| SSE 路由几乎无自动化测试 |

### P2-4 jest 覆盖率阈值虚高（低）

| 建议 | services/ 分支阈值 → 85%；高风险文件设单文件门槛 |

### P2-5 单独修复 promisify mock 之外的 jest 配置（低）

---

## 四、配置/遗留问题

### P0-5 FAQ_V2_API_KEY 默认弱值（中→升 P0）

| 文件 | `.env.v2.example:13` |
|---|---|
| 建议 | 改 `CHANGE_ME_OR_SERVER_WILL_REJECT`；server 启动时检测该字面值直接拒绝 |

### P1-10 Dockerfile.v2 用 node:24（中）

| 现象 | Node 24 非 LTS，2026-06 时间点第三方依赖兼容性未验证 |
|---|---|
| 建议 | 回退 `node:22-bookworm-slim`（active LTS） |

### P2-6 docker-compose 端口/卷硬编码（低）

| 建议 | 用 `${FAQ_V2_PORT:-38080}` 等占位符 |

### P2-7 agents.json.example 缺 schema（低）

| 建议 | 增加 agents.schema.json + ajv 校验 |

### P2-8 config.lark 注释残留（低）

| 建议 | 物理删除 + tracker.md 收口所有 TODO |

---

## 五、文档未闭环

### P0-6 stopReason=length 截断决策悬置（高）

| 文件 | docs/HANDOVER.md |
|---|---|
| 现象 | 三个候选方案（thinking low / deepseek-v3.2 / 分批续传）未做决策 |
| 建议 | 本周内固定 1 个长样本做 A/B，2 天内出决策 |

### P1-11 P1 优化计划未执行（中）

| 文件 | docs/reports/2026-06-15-p1-optimization-plan.md |
|---|---|
| 建议 | 拆 4 个独立 PR 逐项 review |

### P1-12 升级脚本未实现备份清理（中）

| 文件 | docs/risk-assessment/upgrade-scripts-risks.md |
|---|---|
| 建议 | 升级脚本加 `--keep-last N`（默认 5） |

### P1-13 缺少 Incident Runbook（中）

| 现象 | 任务卡死、文件锁残留、僵尸进程等无手册 |
|---|---|
| 建议 | 建 `docs/runbook.md` |

### P2-9 SECURITY 报告与现状脱节（低）

| 建议 | 报告头部加"对照 commit hash"，季度刷新 |

### P2-10 P0 报告中 P2 项未跟进（低）

| 建议 | 纳入下个 sprint backlog |

---

## 六、FAQ Skill 专项分析

### 文件位置：`skills/faq-analysis/SKILL.md`（v2.1，255 行）

### 优点（值得保留）

1. **R1-R7 七条红线**：规则边界清晰，便于人工审核与自动化校验
2. **R6 强制 tool 闭环**：每 turn ≤ 2 tool + 阶段四 4 turn 编排，是对 stopReason=length 的经验性缓解
3. **评分规则三档**：1/2/3 三档 + 强制下调到 2 分的触发条件，可操作性强
4. **R7 自检命令**：grep -cE + jq 题数比对，覆盖了"光说不做"
5. **R1 例外**：图片外部 URL 读取的四个必须条件设计严谨

### P0-7 R6 与模型行为存在落差（高）

| 维度 | 详情 |
|---|---|
| 现象 | "每 turn ≤ 2 tool" 是 prompt 级建议，doubao-seed/minimax-m3 实际不严格遵守，依然出现 stopReason=length |
| 根因 | LLM 不会因为 prompt 而"硬截断"工具调用，需要 runtime 强制 |
| 建议 | 在 openclawRunner 层增加 turn 监控：超过 2 个 tool/turn 时主动注入"stop here, summarize then continue"指令；或后端配置层强制 toolCallsPerTurn=2 |

### P0-8 阶段四"超大 revised-faq.md 保险"未给清晰阈值（高）

| 现象 | 写"题数 > 50 时强制"，但实际上下文消耗与字符数相关，不只取决于题数 |
|---|---|
| 建议 | 改阈值为 `revisedFaq 估算字符数 > 30K 时强制分批`；或按 `预估输出 tokens > 8K` 拆分 |

### P1-14 终止条件"上下文 > 80%" 检测点不明（中）

| 现象 | "上下文 > 80% 立即 flush" 是模型自检，但模型无法精确感知 token 用量 |
|---|---|
| 建议 | 改为 `runtime.contextBudgetRemaining / contextBudgetTotal < 0.2 时主动注入 flush 指令` |

### P1-15 缺少"R1 例外"绕过检测（中）

| 现象 | 模型可能借 R1 例外"读图片 URL"而实际去读了 HTML（伪装 image 扩展名的 .php） |
|---|---|
| 建议 | runtime fetch 时强制校验 Content-Type 必须是 image/*，否则丢弃；并 log 监控 |

### P1-16 评分理由超 50 字未自动收紧（中）

| 现象 | 文档说"压缩"，但模型实际经常超 |
|---|---|
| 建议 | 在阶段四 Turn 4 自检中增加 `jq '.per_question_scores[] | select(.reason | length > 50)'`，命中即返工 |

### P1-17 score-summary.json 字段冗余（中）

| 现象 | `score_2_questions` / `score_3_questions` 是 `per_question_scores` 子集，运行时可计算 |
|---|---|
| 建议 | 删除冗余字段；前端展示时即时计算（避免不一致） |

### P2-11 缺少版本管理（低）

| 现象 | `version: 2.1` 但无 changelog；旧 task 无法追溯当时用的 SKILL 版本 |
|---|---|
| 建议 | meta.json 落入 `skill_version`；SKILL.md 末尾增加 changelog 段 |

### P2-12 中英文混排（低）

| 现象 | "tool / turn / context" 等术语未统一中文化或英文化 |
|---|---|
| 建议 | 统一保留英文（行业术语），中文做 inline 解释 |

---

## 七、优先级实施路线图

### 本周（P0，9 项）

| # | 任务 | 工作量 |
|---|---|---|
| P0-1 | 修复 rate-limit.test.js 失败 | 0.5d |
| P0-2 | .env.v2.example 凭据脱敏 + revoke Tavily key | 0.5d |
| P0-3 | 实现 graceful shutdown | 1d |
| P0-4 | 测试环境禁用 rate limit | 0.5d |
| P0-5 | FAQ_V2_API_KEY 默认弱值改占位 | 0.2d |
| P0-6 | stopReason=length A/B 决策 | 1d |
| P0-7 | runtime 强制 toolCallsPerTurn | 1d |
| P0-8 | 阶段四分批阈值改字符数 | 0.5d |

### 两周内（P1，17 项）

按依赖关系排序：

```
queue 持久化 → graceful shutdown 增强 → 集成测试整改
fileManager 异步 → trajectoryWatcher 异步 → openclawRunner 流式
SKILL runtime 强制 → R1 例外 Content-Type 校验
P1 优化计划 4 项执行 → Runbook 编写
```

### 一个月内（P2，12 项）

文档刷新、监控埋点、SSE ticket、覆盖盲区补齐等。

---

## 八、附录：本次审查未触及的部分

| 领域 | 原因 |
|---|---|
| 前端 public/ | 不在本次范围 |
| openclaw 内核 | 不在本项目仓库 |
| openviking 集成 | 已在前期会话验证连通性，配置无问题 |
| 网络层（防火墙、CDN） | 由运维独立审查 |
