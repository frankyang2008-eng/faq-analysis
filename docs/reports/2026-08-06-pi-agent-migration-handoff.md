# pi agent 迁移——工作交接文档

文档日期：2026-08-06
分支：`skill-optimization`（ahead 2，未推送）
状态：**设计阶段全部完成，实施未开始**

## 1. 任务概览

用 **pi agent** 作为 FAQ 分析平台的替代执行引擎（替换 OpenClaw Agent CLI）。已确认采用**方案 A：引擎抽象层**——`AgentEngine` + `SessionInspector` 双接口，`OpenClawEngine` / `PiEngine` 两套实现，策略模式贯穿任务全生命周期，引擎选择由 `config/agents.json` 的 `engine` 字段驱动。

架构决策已存入项目记忆 `project_pi-agent-migration-decision.md`。

## 2. 已完成工作

### 2.1 设计文档（核心交付物）
`docs/reports/2026-08-05-pi-agent-migration-design.md`（706 行，15 章）已完整落盘，**未提交、未推送**。

### 2.2 设计文档经历 Fable 架构评审 → 13 项发现全部解决
评审发现 13 项已全部在设计文档中修订落地，逐条追踪见文档 §15：

| 编号 | 严重度 | 发现 | 解决方案 | 文档位置 |
|------|--------|------|----------|----------|
| C1 | 严重 | 接口签名 `determineTerminalState(taskId, meta)` 与实际 `decideTerminalState(outputCheck, ctx)` 不符 | 接口用 `(taskId, meta)`，OpenClawEngine 内部桥接 `fileManager.checkOutput(taskId)` → 委托现有函数 | §5.2 / §7 |
| C2 | 严重 | `queueManager.on('dispatch')` 核心执行路径未处理 | 方案 A：新增 `taskDispatcher.js`，从 openclawRunner 提取监听器，避免循环依赖 | §5.5 |
| C3 | 严重 | pi `--mode json` 输出格式未经验证 | 新增前置验证步骤 S0，`parseCliResult()` 接口方法 | §6.2 / §13 |
| M1 | 主要 | `agent.js` 路由 `nudgeAgent`/`abortTask`/`_runningChildren` 耦合 | 新增 `childRegistry.js` + `buildNudgeCommand()` 引擎方法 | §5.4 / §5.6 |
| M2 | 主要 | `session.js` 直接调 `openclaw sessions list` | pi 路径从 JSONL + meta.json 派生 | §9.2 |
| M3 | 主要 | `startAnalyzingScan` 无条件扫描 analyzing 任务 | 引擎感知，pi 任务跳过扫描 | §10.1 |
| M4 | 主要 | `configManager` 强制 agent 须在 openclaw.json 注册 | `engine === 'pi'` 时跳过注册检查 | §8.2 |
| M5 | 主要 | `trigger.js` 命令预览端点耦合 openclaw CLI | 改为 `engine.buildCommand()` | §9.3 |
| m1 | 次要 | `restoreClassifier` 列为 Tier 1 却要在 §10 改 | 移到 Tier 2，引擎感知恢复策略 | §3.2 / §10 |
| m2 | 次要 | OpenViking `ov` 在 pi 上可用性存疑 | pi 不安装 `ov`，降级路径可接受 | §3.4 / §11 |
| m3 | 次要 | sessionKey UUID 截断 8 字符碰撞风险 | 完整 sessionKey 匹配 JSONL 首行 | §6.5 / §8.4 |
| m4 | 次要 | Dockerfile pi 包名可能错误 | S0 实测确认正确 npm 包名 | §12.2 |
| m5 | 次要 | no-auto-fail 对 pi 是否合理 | **pi 引擎 auto-fail**（`status='failed'`），openclaw 保留 no-auto-fail——pi 无 Gateway，进程退出即终态 | §6.3 / §4 |

### 2.3 三个关键设计决策（评审后确认）
1. **C1**：接口签名 `(taskId, meta)`，OpenClawEngine 内部桥接，openclaw 现有 `decideTerminalState(outputCheck, ctx)` 零改动。
2. **C2**：方案 A——独立 `taskDispatcher.js` 模块承载 `queueManager.on('dispatch')` 监听（避免 openclawRunner/engine 循环依赖）。
3. **m5**：pi 引擎自动失败，openclaw 保留 no-auto-fail。理由：pi 无 Gateway 进程，CLI 退出即最终状态，无恢复语义。

## 3. 未完成工作（实施阶段，未开始）

按设计文档 §13 的实施步骤，共 11 步 + S0 前置验证。全部未开始。

**S0 强制前置**（约 1 小时，必须先做）：
- 实测 pi `--mode json` 输出真实格式（确认 C3）
- 确认 pi npm 包名 / 安装方式（确认 m4）
- 确认 pi `--session-id` 与 JSONL 会话文件结构（确认 m2/m3）

**实施步骤（按序）**：
1. 接口骨架：`AgentEngine` / `SessionInspector` + `agentEngine.js` 工厂
2. `PiEngine.buildCommand()` + `parseCliResult()`
3. `PiSessionInspector`（JSONL 读取）
4. `OpenClawEngine` 适配（零侵入现有 openclawRunner/sqliteReader/sessionStore/trajectoryWatcher）
5. `config/agents.json` 加 `engine` 字段 + `configManager` 跳过 pi 注册检查（M4）
6. `meta.json` 记录引擎 + sessionKey 全量格式（m3）
7. `taskDispatcher.js` 提取 dispatch 监听（C2）
8. `childRegistry.js` + nudge/abort 引擎方法（M1）
9. 路由层：`session.js`/`agent.js` 引擎感知（M2）、`trigger.js` 改 `buildCommand()`（M5）、`stream.js`（§9.1）
10. 重启恢复：`restoreClassifier` 引擎感知 + `startAnalyzingScan` 跳过 pi（M3/m1）
11. SKILL.md 适配 + 容器方案（Dockerfile pi 包名，m2/m4）

## 4. 关键风险

- **C3 是最大不确定点**：pi `--mode json` 输出格式全部设计围绕它展开，若与预期不符需返回 §6.2 返工。
- **pi 无 Gateway**：所有会话恢复语义（metaToTerminal/startAnalyzingScan）需按"进程退出即终态"重新设计。
- **SKILL.md 工具名差异**：openclaw 用 `exec`，pi 用 `bash`；R8 用 OpenViking `ov` 在 pi 上不可用，需降级。
- **设计文档未提交**：当前 `skill-optimization` ahead 2，设计文档仍是 untracked，强烈建议先提交保存。

## 5. 仓库当前状态

```
M  CLAUDE.md          （已修改，未提交）
?? docs/reports/2026-08-05-pi-agent-migration-design.md   （设计文档，未提交）
?? .codebuddy/        （无关新目录）
?? graphify-out/      （无关新目录）
```

## 6. 建议下一步

**先提交设计文档**（保护已完成工作），再启动 S0 前置验证。S0 需要手工跑 pi CLI，约 1 小时。