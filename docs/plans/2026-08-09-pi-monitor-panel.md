# pi 运行时监控面板 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在系统设置页新增「pi 运行时监控」面板——实时查看运行中 pi 任务的摘要级事件流，并支持催促/放弃/重试操作。

**Architecture:** 后端新增只读聚合端点 `GET /api/settings/pi-monitor`（childRegistry 存活进程 ∩ meta.engine=pi → PiSessionInspector JSONL 增量解析 → 服务端摘要化）；写操作全复用现有 nudge/abort/trigger 端点。前端 Alpine.js 面板 4s 轮询，离开视图或无运行任务自动停止。

**Tech Stack:** Node.js/Express、Jest/supertest、Alpine.js（现有单页前端）、pi 会话 JSONL。

设计文档：`docs/plans/2026-08-09-pi-monitor-panel-design.md`（已批准）。

**已核实环境事实（实现时直接用，不必重查）：**
- JSONL 事件结构（task-006 会话实测）：`message:assistant` content 块为 `{type:'thinking'|'text'|'toolCall'}`，toolCall 含 `{name, arguments:{command|path|content}}`；`message:toolResult` 为 `{role, toolName, isError, timestamp, content:[{type:'text',text}]}`
- `childRegistry.listRunning()` 返回 taskId 数组（src/services/childRegistry.js:50）
- `fileManager.listTasks()` 按 createdAt 降序返回完整 meta
- 前端：public/index.html（Alpine，settings 视图 :804，agents 区 :877 起）+ public/js/app.js（`apiFetch` 鉴权 helper、`switchView` :1479、state `settingsAgents` :87）
- 本地 pi 容器运行中（docker-compose.pi.yml，127.0.0.1:33991，API_KEY 在 /tmp/faq-pi-apikey.txt）

---

### Task 1: summarizeEvents 纯函数（TDD）

**Files:**
- Modify: `src/services/agentEngine/PiSessionInspector.js`（文件末尾加纯函数 + 导出）
- Test: `tests/unit/engines/piSessionSummary.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/engines/piSessionSummary.test.js
'use strict';
const { summarizeEvents } = require('../../../src/services/agentEngine/PiSessionInspector');

describe('summarizeEvents 摘要映射', () => {
  test('toolCall → tool 摘要（arguments.command 截断 80）', () => {
    const long = 'x'.repeat(200);
    const out = summarizeEvents([{
      type: 'message', timestamp: 't1',
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: long } }] }
    }]);
    expect(out).toEqual([{ ts: 't1', type: 'tool', label: 'bash', detail: 'x'.repeat(80) }]);
  });

  test('text 块截断 200、thinking 块跳过', () => {
    const out = summarizeEvents([{
      type: 'message', timestamp: 't2',
      message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'y'.repeat(500) },
        { type: 'text', text: 'z'.repeat(300) }
      ] }
    }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ ts: 't2', type: 'text', label: 'z'.repeat(200) });
  });

  test('toolResult → tool-result（isError 标记 + 120 截断）', () => {
    const out = summarizeEvents([{
      type: 'message',
      message: { role: 'toolResult', toolName: 'bash', isError: true, timestamp: 123,
        content: [{ type: 'text', text: 'e'.repeat(300) }] }
    }]);
    expect(out).toEqual([{ ts: 123, type: 'tool-result', label: 'error', detail: 'e'.repeat(120) }]);
  });

  test('截尾 50 条', () => {
    const evts = Array.from({ length: 60 }, (_, i) => ({
      type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: `m${i}` }] }
    }));
    const out = summarizeEvents(evts);
    expect(out).toHaveLength(50);
    expect(out[49].label).toBe('m59');
  });

  test('非法输入容忍（非数组/坏元素/非 message）', () => {
    expect(summarizeEvents(null)).toEqual([]);
    expect(summarizeEvents([null, { type: 'session' }, { type: 'message' }])).toEqual([]);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/engines/piSessionSummary.test.js`
Expected: FAIL（summarizeEvents 未定义）

- [ ] **Step 3: 实现**

在 `PiSessionInspector.js` 的 `module.exports` 之前加：

```javascript
// 监控面板摘要化：JSONL 事件 → 结构化摘要（tool/text/tool-result），thinking 跳过
// 截断阈值：tool arguments 80、text 200、toolResult 120；截尾 limit 条
function summarizeEvents(events, limit = 50) {
  const out = [];
  for (const evt of Array.isArray(events) ? events : []) {
    if (!evt || evt.type !== 'message' || !evt.message) continue;
    const msg = evt.message;
    const ts = evt.timestamp || msg.timestamp || null;
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'toolCall') {
          const raw = block.arguments && typeof block.arguments === 'object'
            ? (block.arguments.command || block.arguments.path || JSON.stringify(block.arguments))
            : String(block.arguments || '');
          out.push({ ts, type: 'tool', label: String(block.name || 'tool'), detail: String(raw).slice(0, 80) });
        } else if (block.type === 'text' && block.text) {
          out.push({ ts, type: 'text', label: String(block.text).slice(0, 200) });
        }
      }
    } else if (msg.role === 'toolResult') {
      const text = Array.isArray(msg.content)
        ? msg.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('')
        : '';
      out.push({ ts, type: 'tool-result', label: msg.isError ? 'error' : 'ok', detail: text.slice(0, 120) });
    }
  }
  return out.slice(-limit);
}

module.exports = PiSessionInspector;
module.exports.summarizeEvents = summarizeEvents;
```

（替换原 `module.exports = PiSessionInspector;` 行。）

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/piSessionSummary.test.js`
Expected: PASS（5 用例）

- [ ] **Step 5: 提交**

```bash
git add src/services/agentEngine/PiSessionInspector.js tests/unit/engines/piSessionSummary.test.js
git commit -m "feat(engine): summarizeEvents 摘要化纯函数——pi 监控面板事件映射（TDD）"
```

---

### Task 2: GET /api/settings/pi-monitor 聚合端点（TDD）

**Files:**
- Modify: `src/routes/settings.js`（头部 require + 新路由）
- Test: `tests/unit/settingsPiMonitor.test.js`
- Test: `tests/integration/engine-routes-pi.test.js`（追加集成用例）

- [ ] **Step 1: 写失败单测**

```javascript
// tests/unit/settingsPiMonitor.test.js
'use strict';

const mockListRunning = jest.fn(() => ['t-run']);
jest.mock('../../src/services/childRegistry', () => ({
  listRunning: (...a) => mockListRunning(...a)
}));
const metaStore = {
  't-run': { id: 't-run', status: 'analyzing', engine: 'pi', model: 'p/m', sessionKey: 'sk1', triggeredAt: '2026-08-09T00:00:00.000Z' },
  't-oc': { id: 't-oc', status: 'analyzing', engine: 'openclaw' }
};
jest.mock('../../src/services/fileManager', () => ({
  getMeta: jest.fn(async (id) => metaStore[id]),
  getTaskDir: (id) => `/tmp/${id}`,
  listTasks: jest.fn(async () => [
    { id: 't-done', engine: 'pi', status: 'completed', completedAt: 'x' },
    { id: 't-fail', engine: 'pi', status: 'failed', failCategory: 'pi-model-error', failReason: '401' },
    { id: 't-oc2', engine: 'openclaw', status: 'completed' }
  ])
}));
const mockGetTranscript = jest.fn(async () => ({ sessionId: 'sk1', events: [
  { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }
] }));
jest.mock('../../src/services/agentEngine', () => ({
  getEngine: () => ({ getSessionInspector: () => ({ getTranscript: (...a) => mockGetTranscript(...a) }) })
}));

const router = require('../../src/routes/settings');

function findRoute(method, path) {
  return router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
}

describe('GET /api/settings/pi-monitor', () => {
  test('路由已注册', () => {
    expect(findRoute('get', '/pi-monitor')).toBeTruthy();
  });

  test('聚合：仅 pi 运行任务 + recent 过滤 pi 终态', async () => {
    const layer = findRoute('get', '/pi-monitor');
    const req = {}; const res = { json: jest.fn() };
    mockListRunning.mockReturnValue(['t-run', 't-oc', 't-missing']);
    await layer.route.stack[0].handle(req, res);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.running.map((r) => r.taskId)).toEqual(['t-run']);
    expect(body.running[0]).toMatchObject({ status: 'analyzing', engine: 'pi', model: 'p/m', sessionKey: 'sk1' });
    expect(body.running[0].events[0]).toMatchObject({ type: 'text', label: 'hi' });
    expect(body.running[0].turns).toBe(1);
    expect(body.recent.map((r) => r.taskId)).toEqual(['t-done', 't-fail']);
  });

  test('单任务异常隔离：坏任务降级占位不影响整体', async () => {
    const layer = findRoute('get', '/pi-monitor');
    mockGetTranscript.mockRejectedValueOnce(new Error('boom'));
    const req = {}; const res = { json: jest.fn() };
    await layer.route.stack[0].handle(req, res);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.running[0]).toMatchObject({ taskId: 't-run', error: 'boom' });
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/settingsPiMonitor.test.js`
Expected: FAIL（路由未注册）

- [ ] **Step 3: 实现路由**

`src/routes/settings.js` 头部追加 require：

```javascript
const fileManager = require('../services/fileManager');
const childRegistry = require('../services/childRegistry');
const { getEngine } = require('../services/agentEngine');
```

在 `router.get('/config', ...)` 之后追加：

```javascript
// GET /api/settings/pi-monitor — pi 运行时监控聚合（只读；设计 docs/plans/2026-08-09-pi-monitor-panel-design.md）
router.get('/pi-monitor', async (req, res) => {
  try {
    const { summarizeEvents } = require('../services/agentEngine/PiSessionInspector');
    const running = [];
    for (const taskId of childRegistry.listRunning()) {
      try {
        const meta = await fileManager.getMeta(taskId);
        if (!meta || meta.engine !== 'pi') continue;
        const inspector = getEngine('pi').getSessionInspector();
        const { events } = await inspector.getTranscript(meta.sessionKey, fileManager.getTaskDir(taskId));
        const startedAt = meta.triggeredAt || null;
        running.push({
          taskId,
          status: meta.status,
          engine: 'pi',
          model: meta.model || null,
          sessionKey: meta.sessionKey || null,
          startedAt,
          elapsedSec: startedAt ? Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000)) : null,
          turns: events.filter((e) => e && e.type === 'message' && e.message && e.message.role === 'assistant').length,
          events: summarizeEvents(events),
          eventCount: events.length
        });
      } catch (err) {
        running.push({ taskId, error: err.message });
      }
    }
    const tasks = await fileManager.listTasks();
    const recent = tasks
      .filter((t) => t.engine === 'pi' && ['completed', 'failed', 'aborted'].includes(t.status))
      .slice(0, 10)
      .map((t) => ({
        taskId: t.id, status: t.status,
        failCategory: t.failCategory || null, failReason: t.failReason || null,
        completedAt: t.completedAt || null
      }));
    res.json({ success: true, running, recent });
  } catch (err) {
    log.error('Get pi-monitor error:', err);
    res.status(500).json({ error: 'Failed to get pi monitor' });
  }
});
```

- [ ] **Step 4: 追加集成用例**

在 `tests/integration/engine-routes-pi.test.js` 的 describe 内追加：

```javascript
  test('pi-monitor：401 无 key / 200 形状（running+recent 数组）', async () => {
    const noAuth = await request(app).get('/api/settings/pi-monitor');
    expect(noAuth.status).toBe(401);

    const res = await request(app)
      .get('/api/settings/pi-monitor')
      .set('x-api-key', 'test-api-key-12345');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.running)).toBe(true);
    expect(Array.isArray(res.body.recent)).toBe(true);
  });
```

- [ ] **Step 5: 运行测试**

Run: `npx jest tests/unit/settingsPiMonitor.test.js tests/integration/engine-routes-pi.test.js`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add src/routes/settings.js tests/unit/settingsPiMonitor.test.js tests/integration/engine-routes-pi.test.js
git commit -m "feat(engine): GET /api/settings/pi-monitor 聚合端点——运行中 pi 任务摘要+recent（TDD）"
```

---

### Task 3: 前端面板（settings 区块 + 轮询 + 操作）

**Files:**
- Modify: `public/js/app.js`（state、switchView、方法）
- Modify: `public/index.html`（settings 视图内 agents 区之后）

无自动化测试（Alpine 单页），T4 手工 E2E 覆盖。

- [ ] **Step 1: app.js state 与方法**

在 app.js `settingsAgents: [],`（:87 附近）后追加：

```javascript
    piMonitor: { running: [], recent: [], polling: false, warn: false, failStreak: 0 },
    _piMonitorTimer: null,
```

在 `switchView(view)`（:1479）内：`if (view === 'settings') this.loadSettingsAgents();` 改为：

```javascript
      if (view === 'settings') {
        this.loadSettingsAgents();
        this.loadPiMonitor();
      } else {
        clearTimeout(this._piMonitorTimer);
        this.piMonitor.polling = false;
      }
```

在 `loadSettingsAgents`（:1525 附近）后追加方法：

```javascript
    async loadPiMonitor() {
      try {
        const res = await this.apiFetch('/api/settings/pi-monitor');
        const data = await res.json();
        if (data.success) {
          this.piMonitor.running = data.running || [];
          this.piMonitor.recent = data.recent || [];
          this.piMonitor.failStreak = 0;
          this.piMonitor.warn = false;
        }
      } catch (e) {
        this.piMonitor.failStreak++;
        if (this.piMonitor.failStreak >= 3) this.piMonitor.warn = true;
      }
      this._piMonitorTick();
    },

    // 有运行任务且停留在 settings 视图时 4s 轮询，否则停止
    _piMonitorTick() {
      clearTimeout(this._piMonitorTimer);
      const active = this.currentView === 'settings' && this.piMonitor.running.length > 0;
      this.piMonitor.polling = active;
      if (active) this._piMonitorTimer = setTimeout(() => this.loadPiMonitor(), 4000);
    },

    async piMonitorNudge(taskId) {
      const res = await this.apiFetch(`/api/tasks/${taskId}/nudge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '请尽快完成分析并产出三个输出文件' })
      });
      const data = await res.json().catch(() => ({}));
      this.showToast(data.success ? '催促已发送' : (data.error || '催促失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },

    async piMonitorAbort(taskId) {
      if (!confirm(`确认放弃任务 ${taskId}？`)) return;
      const res = await this.apiFetch(`/api/tasks/${taskId}/abort`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      this.showToast(data.success ? '任务已放弃' : (data.error || '放弃失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },

    async piMonitorRetry(taskId) {
      const res = await this.apiFetch(`/api/trigger/${taskId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      this.showToast(data.success ? '已重新触发' : (data.error || '触发失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },
```

注意：先确认 app.js 现有 toast 方法名（grep `showToast`；若现有实现叫别的名字如 `toast(...)`，用现有名）。

- [ ] **Step 2: index.html 面板区块**

在 settings 视图（:804 起）agents 编辑区容器**之后**追加：

```html
            <!-- pi 运行时监控（设计 docs/plans/2026-08-09-pi-monitor-panel-design.md） -->
            <div class="settings-section" x-show="true" style="margin-top:24px">
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
                <h3 style="margin:0">pi 运行时监控</h3>
                <span class="badge" x-show="piMonitor.polling">自动刷新 4s</span>
              </div>
              <div x-show="piMonitor.warn" class="empty-state" style="color:var(--danger)">监控刷新连续失败，请检查服务状态</div>
              <div x-show="piMonitor.running.length === 0" class="empty-state">当前无 pi 任务运行</div>

              <template x-for="task in piMonitor.running" :key="task.taskId">
                <div class="task-card" style="margin-bottom:12px">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <strong x-text="task.taskId"></strong>
                    <span class="badge" :class="'badge-' + task.status" x-text="task.error ? 'error' : task.status"></span>
                    <span x-show="task.elapsedSec !== null" x-text="(task.elapsedSec || 0) + 's'"></span>
                    <span x-show="task.model" x-text="task.model" style="opacity:.7;font-size:12px"></span>
                    <span style="margin-left:auto;display:flex;gap:8px">
                      <button class="btn btn-sm" @click="piMonitorNudge(task.taskId)">催促</button>
                      <button class="btn btn-sm btn-danger" @click="piMonitorAbort(task.taskId)">放弃</button>
                    </span>
                  </div>
                  <div x-show="task.error" x-text="'读取失败: ' + task.error" style="color:var(--danger);margin-top:8px"></div>
                  <div x-show="!task.error && task.events.length === 0" style="opacity:.7;margin-top:8px">初始化中（会话尚未生成）</div>
                  <div x-show="!task.error && task.events.length > 0"
                       style="margin-top:8px;max-height:320px;overflow-y:auto;font-family:monospace;font-size:12px;background:var(--bg-secondary,#111);padding:8px;border-radius:6px"
                       x-effect="task.events.length; $el.scrollTop = $el.scrollHeight">
                    <template x-for="(ev, i) in task.events" :key="i">
                      <div style="display:flex;gap:8px;white-space:pre-wrap">
                        <span style="opacity:.6" x-text="ev.type"></span>
                        <span x-text="(ev.label || '') + (ev.detail ? ' — ' + ev.detail : '')"></span>
                      </div>
                    </template>
                  </div>
                  <div x-show="task.eventCount" style="opacity:.6;font-size:11px;margin-top:4px">
                    事件总数 <span x-text="task.eventCount"></span> · turns <span x-text="task.turns"></span>
                  </div>
                </div>
              </template>

              <h4 style="margin:16px 0 8px">最近结束</h4>
              <div x-show="piMonitor.recent.length === 0" class="empty-state">暂无 pi 任务记录</div>
              <template x-for="r in piMonitor.recent" :key="r.taskId">
                <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border,#333)">
                  <span x-text="r.taskId"></span>
                  <span class="badge" :class="'badge-' + r.status" x-text="r.status"></span>
                  <span x-show="r.failReason" x-text="(r.failCategory || '') + ': ' + (r.failReason || '').slice(0, 60)" style="opacity:.7;font-size:12px"></span>
                  <button class="btn btn-sm" style="margin-left:auto" @click="piMonitorRetry(r.taskId)">重试</button>
                </div>
              </template>
            </div>
```

注意：类名（task-card/btn-sm/badge-*/empty-state/settings-section）以 index.html 现有 css 为准——先 grep 确认存在性，不存在的类用现有近似类替换（不新增 css 文件）。

- [ ] **Step 3: 提交**

```bash
git add public/js/app.js public/index.html
git commit -m "feat(ui): settings 新增 pi 运行时监控面板——摘要事件流+催促/放弃/重试（4s 轮询）"
```

---

### Task 4: 手工 E2E + 回归 + 记录

**Files:** 无新增代码。

- [ ] **Step 1: 全量单测**

Run: `npm test`
Expected: 全绿（基线 556 + 新增约 8）。

- [ ] **Step 2: 容器重建并触发任务**

```bash
export API_KEY=$(cat /tmp/faq-pi-apikey.txt)
docker compose -f docker-compose.pi.yml up -d --build
KEY=$(cat /tmp/faq-pi-apikey.txt)
# 设置 engine=pi（经 API）
curl -s -X PUT http://127.0.0.1:33991/api/settings/agents -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -d '{"agents":[{"id":"faq-analysis-v2","name":"FAQ-V2 文档分析专家","model":"volcengine-agent-plan/deepseek-v4-flash","thinking":"medium","timeout":1800,"default":true,"engine":"pi"}]}'
TID=$(curl -s -X POST http://127.0.0.1:33991/api/upload -H "x-api-key: $KEY" -F "original=@test-files/original.md" -F "faq=@test-files/faq.md" | python3 -c "import json,sys; print(json.load(sys.stdin)['task']['id'])")
curl -s -X POST http://127.0.0.1:33991/api/trigger/$TID -H "x-api-key: $KEY" -H "Content-Type: application/json" -d '{}'
```

- [ ] **Step 3: 浏览器验收**

打开 http://127.0.0.1:33991（API Key 见 /tmp/faq-pi-apikey.txt）→ 系统设置 → 「pi 运行时监控」：
1. 运行中卡片出现，4s 轮询指示亮起，时间线增量出现 tool/tool-result/text 摘要，自动滚底
2. 点「催促」→ toast 成功，任务继续
3. 任务完成后卡片移入「最近结束」（completed）；轮询自动停止
4. 对 failed 任务点「重试」→ 重新进入 running（可用错 key 制造 failed：容器内改 auth.json 后恢复，参照 T11 流程；可选）
5. 点「放弃」带二次确认，任务 aborted

- [ ] **Step 4: 恢复 agents.json（去 engine 字段，同 T11 恢复流程）并提交记录**

```bash
curl -s -X PUT http://127.0.0.1:33991/api/settings/agents -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -d '{"agents":[{"id":"faq-analysis-v2","name":"FAQ-V2 文档分析专家","model":"volcengine-agent-plan/deepseek-v4-flash","thinking":"medium","timeout":1800,"default":true}]}'
git commit --allow-empty -m "test(ui): pi 监控面板 E2E 验收通过（卡片/时间线/催促/放弃/重试/轮询停止）"
```

---

## 自审清单

- 规格覆盖：设计 §1→T2、§2→T1+T2、§3→T3、§4→T2（异常隔离/截断）+T3（warn/空态）、§5→T1/T2 单测+T4 E2E
- 占位符：无 TBD；toast 方法名与 css 类名已限定"以现有为准"并给出核查指令
- 一致性：summarizeEvents 导出方式（类+静态函数）与 PiSessionInspector 既有 `module.exports = 类` 兼容；路由鉴权走 settings 既有中间件
