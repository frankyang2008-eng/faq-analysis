# pi 运行时监控面板设计（系统设置内）

日期：2026-08-09
分支：skill-optimization
状态：已批准，待 writing-plans

## 背景与目标

pi 引擎迁移（T1-T11）完成后，本地 OrbStack 环境已可运行 pi 单容器。E2E 验证期间观察任务状态依赖 curl + docker logs，缺少产品化入口。本设计在系统设置页新增「pi 运行时监控」面板：实时查看运行中 pi 任务的执行情况（摘要级事件流），并支持催促/放弃/重试操作。

已确认 pi 支持该能力：会话 JSONL 以 appendFileSync 逐事件增量落盘（message:assistant/toolResult 等），PiSessionInspector 已实现增量解析；childRegistry 可列存活子进程；nudge/abort/trigger 端点已引擎感知。

## 决策记录

- 入口：系统设置页内新增区块（用户指定），非独立页面
- 范围：监控 + 操作（nudge/abort/重试），不含历史会话回放
- 粒度：摘要级（turn/工具调用/终态文本），不含逐字流式
- 实时机制：4s 轮询聚合 API（方案 A），不引 SSE（摘要级粒度下收益小、复杂度高）

## §1 架构与数据流

```
前端 settings「pi 运行时」面板
   │  4s 轮询（有运行任务时）/ 操作按钮直调现有端点
   ▼
GET /api/settings/pi-monitor          ← 新增聚合端点（src/routes/settings.js）
   │  组装：
   ├─ childRegistry.listRunning()    → 存活 pi 子进程 taskId 列表
   ├─ fileManager.getMeta(taskId)    → status/engine/sessionKey/耗时/failReason
   └─ PiSessionInspector.getTranscript(sessionKey, taskDir)
        → 服务端摘要化 summarizeEvents()：turn/工具/终态文本，截尾 50 条
   ▼
JSON → Alpine 组件渲染任务卡片 + 事件时间线
操作：nudge/abort 复用 POST /api/tasks/:id/{nudge,abort}；失败重试复用 POST /api/trigger/:id
```

- 零新协议：只加 1 个只读聚合 GET；写操作全复用
- 摘要化在服务端：前端拿结构化摘要（type/label/detail/ts），不碰原始 NDJSON
- 面板只展示 engine==='pi' 任务（聚合函数按 engine 过滤，非硬编码）

## §2 后端 API 契约

`GET /api/settings/pi-monitor`（x-api-key 鉴权，与 settings 路由一致）：

```json
{
  "success": true,
  "running": [{
    "taskId": "task-20260808-006",
    "status": "analyzing", "engine": "pi",
    "model": "volcengine-agent-plan/deepseek-v4-flash",
    "sessionKey": "faq-task-...-e2edac39",
    "startedAt": "...", "elapsedSec": 167,
    "turns": 8,
    "events": [
      {"ts":"...","type":"tool","label":"bash","detail":"ls -la …/output/"},
      {"ts":"...","type":"tool-result","label":"ok","detail":"前 120 字符"},
      {"ts":"...","type":"text","label":"最终总结前 200 字"}
    ],
    "eventCount": 87
  }],
  "recent": [{ "taskId","status","failCategory","failReason","completedAt" }]
}
```

摘要映射（基于实测 JSONL 结构，task-006 会话验证）：

| JSONL 事件 | 摘要 |
|---|---|
| `message:assistant` content[].toolCall | `{type:'tool', label:工具名, detail:arguments 截断 80 字符}` |
| `message:assistant` content[].text | `{type:'text', label:前 200 字}`（thinking 块跳过） |
| `message:toolResult` | `{type:'tool-result', detail:输出截断 120 字符 + isError 标记}` |
| session/model_change/thinking_level_change | 不进事件流，进卡片头部元信息 |

- running = childRegistry.listRunning() ∩ meta.engine==='pi'
- recent = listTasks 过滤 pi 终态（completed/failed/aborted）取最近 10
- summarizeEvents 做成 PiSessionInspector 模块的纯函数导出，便于单测

## §3 前端 UI 结构

位置：settings 视图内、agents 编辑区之后新增「pi 运行时监控」区块（Alpine.js，与现有风格一致）。

- 区块头：标题 + 自动刷新指示（4s，运行中任务存在时启用）
- 任务卡片：头部行（taskId、status 徽章、elapsedSec、model）；事件时间线（等宽字体、max-height 320px、自动滚底）；操作按钮（催促/放弃，放弃带二次确认）
- 最近结束列表：status 徽章 + failReason + 重试按钮（调 trigger）
- app.js 状态：`piMonitor: {running, recent, polling, failStreak}` + 方法 `loadPiMonitor / nudge / abort / retry`
- 轮询生命周期：进入 settings 视图且有运行任务 → 4s 轮询；离开视图或无运行任务 → 停止
- 时间线自动滚底：x-effect 监听 events 长度变化
- 空态：无运行任务显示"当前无 pi 任务运行"；recent 仍展示
- 样式复用现有 css 变量/卡片类，不引新框架

## §4 错误处理与边界

- 聚合端点逐任务 try/catch：单任务异常 → 卡片降级 `{taskId, error}` 占位，不拖垮整体
- 轮询间任务转终态 → 前端按 taskId 差分移入 recent；操作打到已终态任务 → 端点返错 toast 展示
- pi 初始化期 JSONL 未生成 → events=[]，卡片显示"初始化中"
- 事件截尾 50 + eventCount 显示总数；detail 截断防大内容泄漏
- 轮询失败静默跳过；连续 3 次失败面板顶部警告条
- 端点只读幂等，多标签页各自轮询无副作用；走 settings 既有鉴权与限流

## §5 review 结论（2026-08-09 双维度审查后定稿）

采纳修正：
1. 错误占位不泄漏 `err.message`：响应只给通用「读取失败」，细节服务端 log.warn（security S2，降级 Minor 但修复）
2. 测试策略：废弃 router.stack 内部结构单测（Express 版本耦合），T2 覆盖整体移入集成套件 supertest（architect A5）
3. 前端类名：task-card/btn-sm/settings-section 不存在，改用现有 utility 类（flex/text-sm/btn-secondary/badge-*/empty-state/input-field）；toast 用现有 `_showToast`（architect A6）

降级/不修（记录为已知限制）：
- listTasks 全量扫描随 4s 轮询执行（security S4）：本地任务量级可接受；若任务数上百需加缓存或降频
- listRunning 与终态写入竞态（architect A4）：卡片可能提前移入 recent，下一轮询自愈，展示语义可接受
- retry 对 completed 任务=重跑（security S5）：trigger 仅拒 analyzing/queued，重试按钮只出现在终态列表，属设计语义

核实无问题：auth 保护范围（server.js apiKeyAuth 先于 settings 挂载）、XSS 全 x-text 闭合、PiSessionInspector 导出兼容（仅 PiEngine 引用）、无循环依赖。

## §6 测试策略

- 单测：summarizeEvents 纯函数（各事件映射/截断/thinking 跳过/isError 标记）
- 集成：supertest GET /api/settings/pi-monitor（401 无 key / running 仅 pi 存活 / recent 过滤 pi 终态）
- 手工 E2E：本地容器跑夹具任务，设置页观察卡片+时间线+催促/放弃/重试三按钮实测
- 回归：npm test 全绿
