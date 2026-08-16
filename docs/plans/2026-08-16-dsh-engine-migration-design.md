# dsh（deepseek-harness）引擎迁移设计

日期：2026-08-16 · 分支：skill-optimization · 状态：已批准

## 背景与动机

评估用 DeepSeek 官方开源 agent harness（deepseek-ai/deepseek-harness，下称 dsh，v0.1.0-rc.5）替换 pi coding agent 作为 FAQ-V2 平台的执行引擎。调研结论（本地克隆 master 47f943859b + 知识图谱 60,994 节点索引验证）：技术可行性高——dsh 本质是"DeepSeek 官方版 pi harness"，内嵌 pi 同族模型层（dsh-llm-pi-ai），提供官方无人值守集成路径（headless one-shot / SDK JSON-RPC）。

### 已锁定的决策（brainstorming 澄清结论）

| # | 决策点 | 结论 |
|---|---|---|
| 1 | nudge 语义 | SDK 命名会话，保留 kill+resume |
| 2 | pi 去留 | dsh 作为第三引擎共存，生产验证后再删 pi |
| 3 | 模型端点 | 官方 API / 火山方舟两者可按 agent 配置；默认模型 deepseek-v4-flash，可改 |
| 4 | 失败语义 | 跟随 pi：auto-fail（进程退出即终态），failCategory 从 turn/end.reason 分级 |
| 5 | 部署 | 独立 Dockerfile.dsh + compose.dsh.yml（学 pi 资产结构，不改 v2） |
| 6 | 代码组织 | 镜像式新增 DshEngine/DshSessionInspector，不做引擎参数化抽象 |

### 关键事实（调研摘要）

- dsh：pnpm monorepo ~55 包，vendored Cordis 插件架构；`ReactLoopAgent` 主循环；会话为 JSONL（默认 zstd）落 `$DSH_HOME/sessions`；权限三档沙箱 × ask/never 审批，`DSH_PERMISSION_MODE` 一键切换；AGENTS.md 自动注入（64KB 预算）；skill 目录约定 `.agents/skills`
- SDK：`@deepseek-ai/dsh-sdk-client`，stdio JSON-RPC 2.0，`DeepSeekHarness.run()` 返回 `{sessionId, finalResponse, events}`，支持命名会话
- 退出码二值化（completed=0，其余 1）；stdout 纯文本非 JSON
- Node 要求 ^22.19/>=24；rc 阶段承诺破坏性变更 → 版本必须钉死
- 平台侧：引擎抽象已存在（6 方法鸭子接口），pi 耦合面集中在 ~15 文件；pi 非常驻进程，为每任务 spawn 的一次性子进程

## 1. 总体架构与文件清单

运行时形态：每个 dsh 任务由 DshEngine spawn 一个 dsh 子进程（SDK stdio JSON-RPC），cwd=taskDir，会话命名 `faq-<taskId>-<ts>-<uuid8>`（沿用 pi sessionKey 规则）。任务完成/失败进程即退出，childRegistry 登记。openclaw/pi 路径零改动。

新增文件（5 源码 + 3 部署）：

| 文件 | 职责 |
|---|---|
| `src/services/agentEngine/DshEngine.js` | 镜像 PiEngine：6 方法接口 + _executeRun 终态流 + nudge kill+resume |
| `src/services/agentEngine/DshSessionInspector.js` | 读 `$DSH_HOME/sessions` JSONL（zstd 解码）+ dsh 版 summarizeEvents |
| `skills/faq-analysis/SKILL-dsh.md` | 从 SKILL-pi.md 平移（dsh skill frontmatter：name/description） |
| `Dockerfile.dsh` / `docker-compose.dsh.yml` / `deploy/supervisord.dsh.conf` | 从 pi 三件套复制改：node:22-bookworm-slim + npm i dsh（版本锁定）、DSH_HOME 卷、supervisord 只管 faq-web |

修改文件（6 个，均小改）：
- `agentEngine/index.js`：加 dsh 惰性加载分支（照 pi 写法）
- `configManager.js`：validEngines +`'dsh'`；pi 的 3 处豁免条件改 `['pi','dsh'].includes()`
- `restoreClassifier.js`：`meta.engine === 'pi'` → 含 dsh
- `server.js`：analyzing 定期扫描跳过条件含 dsh
- `routes/settings.js`：pi-monitor 端点按 engine 分发 inspector，路径不改名（前端零改）
- `package.json`：dependencies 加 `@deepseek-ai/dsh-sdk-client`（锁定 rc 版本）

不动：openclaw 全家、queueManager、fileManager、前端面板、routes/tasks/agent.js。

## 2. DshEngine 生命周期

执行流（对照 PiEngine._executeRun 结构）：

```
safeRunAnalysis(taskId)
  ├─ sessionKey = faq-<taskId>-<ts>-<uuid8>，写入 meta.dshSessionId
  ├─ spawn：new DeepSeekHarness(...)（SDK 内部 spawn dsh 子进程，stdio JSON-RPC）
  │    env: DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL（按 agent 配置）
  │         DSH_PERMISSION_MODE=danger-full-access（无人值守，approval=never）
  │         DSH_HOME=容器卷目录
  │    cwd=taskDir，进程登记 childRegistry
  ├─ 提示词注入：任务目录写 AGENTS.md（自 SKILL-dsh.md）→ dsh 自动注入
  ├─ await harness.run(prompt, { session: sessionKey })
  │    超时 = agents.json timeout，Promise.race（超时→abort）
  └─ 终态（auto-fail）：RunResult 后 checkOutput() 三文件齐全→completed，
       否则 failed + failCategory；_finalize() 沿用 _runGen 代际校验 + abort 保护
```

failCategory 映射：

| 情形 | failCategory |
|---|---|
| SDK 超时（Promise.race） | dsh-timeout |
| reason.kind=error 且模型/限流特征 | dsh-model-error |
| 其他异常退出/JSON-RPC 断流 | dsh-runtime-error |
| 用户 abort | killed-by-user |

nudge：childRegistry.abort() 杀进程 → 轮询 ≤6s 等退出（照搬 pi）→ 同 sessionKey 重跑 harness.run(催促prompt)。SDK 命名会话使 dsh 从已有 session log 续上下文——选 SDK 路线的核心收益。

abort：SIGTERM→5s→SIGKILL，写 killOk，childRegistry 现有实现零改动。

不做：mid-turn cancel（SDK 不支持）；常驻 dsh 服务进程（已否决）。

## 3. 会话监控与摘要

DshSessionInspector（镜像 PiSessionInspector 接口）：
- 定位会话文件：`$DSH_HOME/sessions/` 下按 sessionKey 匹配（文件布局为最大未知点，实现时先写定位探针测试验证）
- 解码：Node 内置 `zlib.zstdDecompressSync`（Node ≥22.15 原生，零新依赖）；增量解析沿用 offset/remainder 缓存模式
- getTranscript()：解析 dsh SessionEvent 序列，返回与 pi inspector 同构的消息数组
- 终态查询：读 turn/end.reason

summarizeEvents（dsh 版）：输出形状与 pi 版完全一致（前端零改的关键）。

| dsh 事件 | 摘要类型 |
|---|---|
| assistant/message（文本块） | text |
| tool/call | tool（工具名+参数摘要） |
| tool/result | tool-result |
| turn/end | 终态标记 |

监控端点：`GET /api/settings/pi-monitor` 路径不改名，内部按 meta.engine 分发 inspector（pi→PiSessionInspector，dsh→DshSessionInspector，openclaw 跳过）。recent 终态列表同理。

不做：端点改名（改名要动前端+测试，收益为零，ponytail 注释说明）；zstd 压缩关闭配置。

## 4. 配置面

agents.json dsh agent 条目形态：

```json
{
  "id": "dsh-flash",
  "name": "DeepSeek 分析员",
  "engine": "dsh",
  "model": "deepseek-v4-flash",
  "thinking": "high",
  "timeout": 1800,
  "baseUrl": ""
}
```

- model：默认 deepseek-v4-flash，可改（如 deepseek-v4-pro）
- baseUrl（新增，可选）：留空=DeepSeek 官方 API；填火山方舟 OpenAI 兼容端点即切换网关——spawn 时注入为该子进程的 DEEPSEEK_BASE_URL，每 agent 独立生效
- API key：全局 DEEPSEEK_API_KEY（.env.v2），所有 dsh agent 共用。ponytail 天花板：双端点需各自独立 key 时加 per-agent keyEnv 字段
- thinking：沿用 pi 的 _mapThinking 分级思路映射到 dsh 模型参数；具体字段实现时对照 dsh-llm-deepseek 配置验证

configManager.js 三处小改：
1. validEngines：['openclaw','pi'] → ['openclaw','pi','dsh']
2. openclaw.json 同步豁免：`engine === 'pi'` → `['pi','dsh'].includes(engine)`（saveAgents/addAgent/validate 三处）
3. dsh 与 openclaw.json 完全无关，同 pi 逻辑

settings API：/api/settings/agents 走现有路由；前端 agent 编辑表单 engine 下拉加 'dsh'（一行）。

凭据安全：key 只进子进程 env，不落 meta.json、不进日志（实现时抽查 logger 脱敏）。

## 5. 部署（B 方案三件套）

Dockerfile.dsh（基底从 Dockerfile.pi 改）：

```dockerfile
FROM node:22-bookworm-slim          # pi 版 node:20；dsh 要求 ≥22.19
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm i @deepseek-ai/dsh@<锁定版本> @deepseek-ai/dsh-sdk-client@<锁定版本>
COPY src/ public/ config/ skills/ ./
# supervisor 安装、node 用户、目录预建照 pi 版（.dsh 替代 .pi）
COPY deploy/supervisord.dsh.conf /etc/supervisor/conf.d/supervisord.conf
EXPOSE 3000
```

要点：
- 版本锁定：rc 阶段 dsh 与 SDK 钉死确切版本号（不用 ^/~），升级手动改 Dockerfile 重建（与 pi 升级同节奏）
- 不 COPY 二进制：dsh 是 npm 包，比 pi 交叉编译 COPY 更省事

docker-compose.dsh.yml（对照 compose.pi.yml）：
- 环境变量：API_KEY、DATA_DIR、HOST_DATA_DIR、DEEPSEEK_API_KEY、DSH_HOME=/home/node/.dsh、DSH_PERMISSION_MODE=danger-full-access
- 卷：`./data:/app/data` + `dsh-home:/home/node/.dsh`（会话持久化，重启后 monitor recent 可查）

deploy/supervisord.dsh.conf：与 pi 版同构——只管 faq-web + 注释"dsh 是被 node app spawn 的任务子进程，不需要监督项"。

权限说明（写进 Dockerfile 注释）：无人值守必须 danger-full-access+never，容器即隔离边界。

## 6. 测试与验收

单元测试（对照 pi 套件镜像）：
- tests/unit/engines/dshEngine.test.js：配置透传（model/baseUrl/thinking）、RunResult→终态、failCategory 四分支、nudge 时序、_runGen 代际校验
- tests/unit/engines/dshSessionInspector.test.js：zstd JSONL 解码、增量 offset 解析、summarizeEvents 映射（输出形状与 pi 版一致性断言）
- configManager 跳过逻辑：'dsh' 并入豁免分支用例
- restoreClassifier：dsh+产物不齐→立即 fail 用例

集成测试：
- tests/integration/engine-routes-dsh.test.js（对照 engine-routes-pi）：trigger→槽位→nudge/abort→pi-monitor 摘要
- SDK 交互用 mock：fake dsh 子进程（stdio JSON-RPC 回声脚本），CI 可跑不依赖真实 key

端到端验收（真实 API，手动）：
1. dev 环境 npm i SDK + 配 DEEPSEEK_API_KEY
2. 标准夹具 test-files/original.md + test-files/faq.md 上传→触发 dsh agent
3. 验收：~5–15min 产出 3 文件契约；meta 含 dshSessionId；pi-monitor 面板运行中摘要+终态；nudge 验证同会话续上下文；abort 验证 killOk
4. 火山方舟端点：换 baseUrl 重跑同夹具，确认 thinking 参数兼容（唯一未实测项）

回归底线：npm test 全绿（现有失败基线除外）；openclaw 路径抽查不受影响。

## 风险登记

| 风险 | 缓解 |
|---|---|
| dsh rc 破坏性变更 | 版本钉死；共存策略保留 pi 回退 |
| 会话文件布局未实测 | 实现第一步写定位探针测试 |
| 火山方舟 thinking 兼容 | E2E 第 4 步专项验证；必要时走 llm-pi-ai 适配器 |
| 无人值守全权限 | 容器隔离边界 + 一次性容器定位（dsh 官方建议） |
| 退出码二值化丢失败细节 | failCategory 从 session log turn/end.reason 二次解析 |
