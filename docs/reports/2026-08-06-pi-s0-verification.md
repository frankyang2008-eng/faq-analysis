# S0 前置验证报告——pi agent CLI 实测

日期：2026-08-06 ｜ 对应设计文档：`2026-08-05-pi-agent-migration-design.md` §13 S0
结论：**S0 通过，C3/m4/m2/m3 全部落实；发现 1 项设计前提修正（输出为 NDJSON 而非单 JSON）**

## 1. S0-1 安装形态（m4 已解决）

- 本机：`~/.local/bin/pi` → symlink 到 `~/Desktop/work/dev_proj/pi/out/darwin-arm64/pi`
- 形态：**Mach-O arm64 单文件二进制**（Bun compile 产物，非 Node 脚本），v0.83.0
- 源码仓 `pi-monorepo` 的 `out/` 已含全平台预编译产物：`linux-x64`、`linux-arm64`、darwin、windows 及 tar.gz
- **对 Dockerfile.pi 的影响**：无需容器内构建（m4 原候选方案全部作废），直接 `COPY out/linux-x64/pi /usr/local/bin/pi`。OrbStack x64 用 linux-x64，arm 用 linux-arm64。二进制动态链接 glibc，基础镜像需非 musl（debian/ubuntu 系）

## 2. S0-2 `--mode json` 输出 schema（C3 已解决，⚠️ 设计前提修正）

**实测命令**：`pi --print --mode json --session-id <id> --no-context-files --no-extensions "<prompt>"`，exit=0。

**关键发现：stdout 是 NDJSON 事件流（每行一个 JSON），不是单个 JSON 对象**——设计文档 §6.2 假设的"最终 JSON"不成立，`parseCliResult()` 必须按行解析。

事件序列（34 行样例）：

```
session → agent_start → turn_start
→ message_start / message_update×N / message_end
→ turn_end → agent_end → agent_settled
```

### 字段映射表（PiEngine.parseCliResult 实现依据）

| 平台契约（openclaw 现状） | pi 实测来源 |
|---|---|
| `json.status === 'ok'` | exit code 0 **且** 收到 `agent_end`（`willRetry: false`） |
| `json.result.finalAssistantVisibleText` | `agent_end.messages` 中最后一个 `role=assistant` 消息的 `content[]` 里 `type=text` 块拼接（thinking 块忽略） |
| `json.result.payloads` | **无对应物**——pi 无 channel payload 概念；产物验证继续走 `fileManager.checkOutput()` 三文件契约，不依赖此字段 |
| sessionId | 首行 `session` 事件：`{type, version:3, id, timestamp, cwd}`，`id` 与 `--session-id` 精确相等（m3 验证：无截断碰撞风险） |
| 工具调用审计 | `turn_end.toolResults`（数组） |
| token 用量 | 末条 assistant message 的 `usage` 字段 |

辅助事件：`message_update.assistantMessageEvent`（流式增量）、`model_change`/`thinking_level_change`（仅 JSONL 文件有）。
告警信息（如新建 session 提示）走 stderr，不污染 stdout 事件流。

## 3. S0-3 会话文件结构（m2/m3 已解决）

- 路径：`~/.pi/agent/sessions/<cwd编码>/<timestamp>_<session-id>.jsonl`
- **cwd 编码规则**：进程工作目录的 `/` 与 `.` 替换为 `-`（如 `/private/tmp` → `--private-tmp--`）
- 文件名：`<ISO时间戳>_<session-id>.jsonl`（session-id 原样保留在文件名尾部）
- JSONL 首行与 stdout 首行**逐字节同构**（`type=session, id=<session-id>`），后续行是 message 形态（与 stdout 的 message_start/update/end 不同，已合并为整条 message）
- **对 PiSessionInspector 的影响**：
  - 定位 = 在 `<cwd编码>/` 目录内按文件名后缀 `_<fullSessionKey>.jsonl` 匹配（比扫首行更快）
  - **pi 必须以 `cwd=任务目录` 启动**（`/app/data/tasks/<taskId>`），否则会话落到错误编码目录且 pi 读不到 original.md
  - 容器需挂载 pi home 下的 `.pi` 目录以持久化会话（对应 openclaw 的 openclaw-data 挂载）

## 4. 对实施计划的影响

| 步骤 | 影响 |
|---|---|
| S4 parseCliResult | 按 NDJSON 逐行解析（readline），终态取 `agent_end`；工时预估不变 |
| S5 PiSessionInspector | 增加 cwd 编码函数；文件名后缀匹配优先 |
| S10 Dockerfile.pi | 简化为 COPY 预编译二进制；基础镜像避开 musl；新增 `.pi` 卷挂载 |
| 其余 S1-S3/S6-S9 | 无影响 |

## 5. 遗留验证项（不阻塞，S11 前完成）

- 失败路径 exit code 与 stderr 形态（模型 401/超时/无网络）
- `--session-id` 复用已存在会话时的 resume 语义（重启恢复路径依赖）
- pi 访问 volcengine-agent-plan 模型的 provider 配置方式（pi 默认 provider=google；模型目录/自定义 provider 接入待 S4 一并实测）

## 6. 补充验证（2026-08-06 晚）：provider 三层验证通过

- **配置层**：`~/.pi/agent/models.json` 已含 `volcengine-agent-plan` provider（baseUrl=Ark、`api: openai-completions`、authHeader、10 模型含 contextWindow/maxTokens/reasoning 元数据）——无需新增配置
- **参数层**：`thinkingLevelMap` 已定义映射（deepseek-v4-flash：off/minimal/low/medium→无推理参数，high→"high"，max→"max"）；实测 `--thinking high` 时 usage 含 `reasoning: 13` tokens，映射生效
- **能力层（核心门槛）**：实测带工具调用的完整 agent 回合——模型经 Ark 发出 `bash` tool_call，pi 执行并回传 `PI_TOOL_OK`，模型正确总结，`stopReason=stop`，exit=0。事件流新增 `tool_execution_start/update/end` 三类事件，`turn_end.toolResults` 含工具名与结果

**结论**：pi + volcengine 模型可完整执行 SKILL 所需的"推理+工具调用"循环，迁移可行性门槛通过。
§5 遗留项更新：~~volcengine provider 接入~~、~~thinking 档位映射~~ 已确认；剩余：失败路径 exit code、resume 语义、nudge 并发、容器拓扑。
