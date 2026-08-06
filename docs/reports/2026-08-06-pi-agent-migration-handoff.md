# pi agent 迁移——工作交接文档（v2）

文档日期：2026-08-06（夜更新）｜分支：`skill-optimization`（ahead 7，未推送）
状态：**设计 + S0 前置验证全部完成，实施 S1-S11 未开始**
v1 → v2 变化：S0 七项验证全部闭环，本文整合全部实测结论，下次会话可直接从 S1 开工。

## 1. 任务概览

用 **pi agent** 替代 OpenClaw Agent CLI 作为 FAQ 分析执行引擎。方案 A 已定案：`AgentEngine` + `SessionInspector` 双接口、`OpenClawEngine`/`PiEngine` 双实现、策略模式贯穿任务全生命周期、`config/agents.json` 的 `engine` 字段驱动。

文档三件套（均已提交）：
- 设计文档：`docs/reports/2026-08-05-pi-agent-migration-design.md`（706 行 15 章 + §16 S0 修订）
- S0 验证报告：`docs/reports/2026-08-06-pi-s0-verification.md`（§1-7，全部实测数据）
- 本文档：交接与快速恢复入口

## 2. 已验证结论速查（实施时以此为准，细节见 S0 报告）

| 主题 | 结论 |
|---|---|
| 输出格式 | **NDJSON 事件流**（每行一 JSON），非单 JSON。序列：`session→agent_start→turn_start→message_start/update/end→turn_end→agent_end→agent_settled`；工具调用另有 `tool_execution_start/update/end` |
| 成功判定 | **末条 assistant 消息 `stopReason==='stop'`**。⚠️ exit code 恒 0 不可凭（401/404 也 exit 0）；失败 = `stopReason:'error'` + `errorMessage`（如 `"401: {...}"`），`content:[]`，`willRetry:false` |
| 最终文本 | `agent_end.messages` 末条 assistant 的 `content[]` 中 `type=text` 块拼接（忽略 thinking 块） |
| sessionId | 首行 `session.id`，与 `--session-id` 精确相等（无截断碰撞） |
| 产物验证 | pi 无 `payloads` 对应物，继续走 `fileManager.checkOutput()` 三文件契约 |
| 会话文件 | `~/.pi/agent/sessions/<cwd编码>/<ISO时间戳>_<session-id>.jsonl`；cwd 编码 = 工作目录的 `/`、`.` 替换为 `-`；首行与 stdout 首行同构；**pi 必须以任务目录为 cwd 启动** |
| resume | 复用已存在 session-id = 同文件追加 + 上下文续接（实测准确回忆上轮）。retry/恢复可复用 sessionKey |
| nudge | 并发同 session 不损坏文件，但**运行中进程收不到并发消息**（上下文启动时固定入内存）→ pi 引擎 nudge = **kill+resume**（SIGTERM 后同 session-id + 催促消息重跑）或放弃 nudge |
| 超时 | pi 无 `--timeout` 参数，用 `timeout` 命令包裹（设计 §6.1 成立） |
| 安装/容器化 | pi = Bun 编译单文件二进制；源码仓 `~/Desktop/work/dev_proj/pi/out/` 含 **linux-x64/arm64 预编译 ELF（glibc 动态链接，基础镜像须非 musl）**；Dockerfile 直接 COPY，无需容器内构建 |
| provider | `~/.pi/agent/models.json` 已配 `volcengine-agent-plan`（Ark baseUrl、`api:openai-completions`、10 模型含 contextWindow/maxTokens/reasoning） |
| tool-calling | 经 Ark 往返实测成功（模型发 `bash` tool_call → 执行 → 回传 → 正确总结，stopReason=stop） |
| thinking | `thinkingLevelMap` 已定义：deepseek-v4-flash off/minimal/low/medium→无推理参数，high→"high"，max→"max"；`--thinking high` 实测 usage 含 reasoning tokens |
| 拓扑 | **单容器**（FAQ app + pi），supervisord 监督（仿现 v2 compose）；卷挂载 tasks + `~/.pi`；pi 是被 app spawn 的 CLI，无需独立监督项 |

## 3. 关键设计决策（评审 13 项 + S0 新增 3 项）

评审定案（见设计文档 §15）：C1 接口签名 `(taskId,meta)` 内部桥接；C2 独立 `taskDispatcher.js` 承载 dispatch 监听防循环依赖；m5 **pi 引擎 auto-fail**（无 Gateway，进程退出即终态），openclaw 保留 no-auto-fail。

S0 新增定案：成功判定改 stopReason（§2）；nudge 改 kill+resume；单容器拓扑。

## 4. 未完成工作：实施 S1-S11（设计 §13，约 29h）

S0 已完成。按序实施，注意 S0 注入的修正点：

1. 接口骨架 `AgentEngine`/`SessionInspector` + 工厂
2. 提取 `childRegistry.js` + `taskDispatcher.js`
3. `OpenClawEngine` 薄包装（零侵入现有 openclawRunner/sqliteReader/sessionStore/trajectoryWatcher）
4. `PiEngine.buildCommand()`（timeout 包裹 + cwd=任务目录）+ `parseCliResult()`（**NDJSON 逐行解析，stopReason 判定**）
5. `PiSessionInspector`（**cwd 编码函数 + 文件名后缀 `_<fullSessionKey>.jsonl` 匹配**）
6. `configManager` engine 字段 + pi 跳过 openclaw.json 注册检查
7. meta.json 记录引擎 + 全量 sessionKey
8. 路由层引擎感知（stream/session/agent/trigger）
9. 重启恢复引擎感知（pi 任务跳过 analyzing 扫描；**resume 复用 sessionKey**）
10. nudge 引擎方法（**kill+resume 模式**）
11. SKILL.md 适配（exec→bash、OpenViking `ov` 降级）+ Dockerfile.pi（COPY 二进制 + glibc 镜像 + ~/.pi 卷）+ E2E

## 5. 陷阱备忘（不实测发现不了）

- exit 0 ≠ 成功（§2）；`--offline` 不影响模型调用（非失败场景）
- nudge 并发"成功"但无效（消息到不了运行中进程）
- `agent_end.messages` 只含本次 run，历史以 JSONL 为准
- JSONL 并发写入会交错（可读但乱序，resume 质量可接受）
- pi 默认 provider=google，必须显式 `--provider volcengine-agent-plan`

## 6. 环境与测试资产

- pi：`~/.local/bin/pi` → `~/Desktop/work/dev_proj/pi/out/darwin-arm64/pi`，v0.83.0
- 测试会话（`~/.pi/agent/sessions/--private-tmp--/`）：`faq-s0-test-*`（基线）、`faq-s0-tooltest-1`（tool-calling+resume）、`faq-s0-fail-1/3`（401/404）、`faq-s0-nudge-1`（并发）
- stdout 样本：`/tmp/pi-json-out.json`、`/tmp/pi-tool-out.json`、`/tmp/pi-fail1.json`、`/tmp/pi-nudge-*.json`

## 7. 仓库状态与其他待办

- 本地 ahead 7 未推送：beta.5 会话适配 `0707397`、升级脚本回记 `f72321e`、pi 设计 `0a10de8`、S0 报告 `4a52eb9`、§16 `55fecc0`、provider 验证 `c650a86`、闭环 `3c5145e`。推送需用户确认
- 非 pi 待办（独立于本迁移）：TAVILY_API_KEY 轮换与仓库清理；beta.3 镜像备份标签清理；thinking high 灰度（需先改 configManager 1800s 上限）；configManager `_syncToOpenclawJson` 只认 agents.list 的双源漂移修复；服务器 openclaw.json 7 项调优回记本地仓库

## 8. 下一步

直接启动 S1（接口骨架）。所有前置不确定项已清零。
