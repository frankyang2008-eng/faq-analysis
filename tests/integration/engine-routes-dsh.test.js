'use strict';

/**
 * T8 dsh 引擎路由全链路集成测试（与 engine-routes-pi.test.js 互补，不重复其用例）
 * - trigger → queueManager 槽位占用 → DshEngine（mock SDK）运行 → completed / auto-fail 终态 + 槽位释放
 * - nudge：kill 旧 run 等待退出 → 同 sessionKey + 催促消息重跑
 * - abort：真实 childRegistry 的 wrapper kill 转发（killOk）与 ESRCH 无害分支
 * - trigger 命令预览：dsh 默认 agent（SDK 进程内运行，无 CLI）
 * - pi-monitor：dsh 全链路终态任务进入 recent
 * SDK 全 mock（DshEngine._loadSdk 为方法内惰性 require，jest.mock 工厂可拦截）；
 * childRegistry / queueManager 用真实实例，覆盖 wrapper 句柄与真实 abort 语义的组合。
 */

const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

const mockSdk = {
  harnesses: [],
  runImpl: null
};
jest.mock('@deepseek-ai/dsh-sdk-client', () => {
  class FakeHarness {
    constructor(opts) {
      this.opts = opts;
      this.closed = false;
      this.onKill = null;
      this.childKillImpl = null; // 逐用例注入 kill 行为（如 ESRCH）
      this.client = {
        start: () => {},
        child: {
          exitCode: null,
          signalCode: null,
          kill: (sig) => {
            if (this.childKillImpl) return this.childKillImpl(sig, this);
            this.client.child.signalCode = sig;
            if (this.onKill) this.onKill();
            return true;
          }
        }
      };
      mockSdk.harnesses.push(this);
    }
    async close() { this.closed = true; }
    run(input, options) {
      this.lastInput = input;
      this.lastOptions = options;
      if (mockSdk.runImpl) return mockSdk.runImpl(input, options, this);
      return Promise.resolve({ sessionId: options.sessionId, finalResponse: 'done', events: [], notifications: [] });
    }
  }
  return { DeepSeekHarness: FakeHarness };
});

const API_KEY_HEADER = { 'x-api-key': 'test-api-key-12345' };
const DSH_AGENT = {
  id: 'dsh-agent',
  name: 'dsh-test',
  engine: 'dsh',
  model: 'deepseek/deepseek-v4-flash',
  thinking: 'high',
  timeout: 600,
  default: true
};

let app;
let tempDir;
let configManager;
let queueManager;
let childRegistry;
let fileManager;
let origGetAgent;
let origGetDefaultAgent;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-dsh-routes-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';

  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach((key) => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });

  app = require('../../src/server');
  configManager = require('../../src/services/configManager');
  queueManager = require('../../src/services/queueManager');
  childRegistry = require('../../src/services/childRegistry');
  fileManager = require('../../src/services/fileManager');
  // 测试环境 require.main !== module，server.js 不会自行注册 dispatch 消费者
  require('../../src/services/taskDispatcher').initDispatcher();
  origGetAgent = configManager.getAgent;
  origGetDefaultAgent = configManager.getDefaultAgent;
});

afterAll(() => {
  if (configManager) {
    configManager.getAgent = origGetAgent;
    configManager.getDefaultAgent = origGetDefaultAgent;
  }
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  mockSdk.runImpl = null;
  mockSdk.harnesses.length = 0;
});

// 补丁 agent 配置：路由/dispatcher/DshEngine 均通过 configManager 读取
function useDshAgent() {
  configManager.getAgent = (id) => (id === DSH_AGENT.id ? DSH_AGENT : null);
  configManager.getDefaultAgent = () => DSH_AGENT;
  return () => {
    configManager.getAgent = origGetAgent;
    configManager.getDefaultAgent = origGetDefaultAgent;
  };
}

function createTask(taskId, opts = {}) {
  const taskDir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'original.md'), '# Original Document\ncontent');
  fs.writeFileSync(path.join(taskDir, 'faq.md'), '## Q1\nA1');
  const meta = {
    id: taskId,
    status: opts.status || 'pending',
    createdAt: new Date().toISOString(),
    ...opts
  };
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

function writeFullOutput(taskId) {
  const outDir = path.join(tempDir, taskId, 'output');
  fs.writeFileSync(path.join(outDir, 'revised-faq.md'), '## Q1\nrevised');
  fs.writeFileSync(path.join(outDir, 'analysis-report.md'), '# report');
  fs.writeFileSync(path.join(outDir, 'score-summary.json'), JSON.stringify({ total_questions: 1, per_question_scores: [1] }));
}

// run 挂起直至被 kill（reject TransportClosedError）或外部 resolve；返回控制句柄
function hangRun() {
  const ctl = { harness: null, resolve: null };
  mockSdk.runImpl = (input, options, harness) => new Promise((resolve, reject) => {
    ctl.harness = harness;
    ctl.resolve = (v) => resolve(v || { sessionId: options.sessionId, finalResponse: 'done', events: [], notifications: [] });
    harness.onKill = () => reject(Object.assign(new Error('transport closed'), { name: 'TransportClosedError' }));
  });
  return ctl;
}

async function waitFor(fn, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const getMeta = (taskId) => fileManager.getMeta(taskId);

describe('T8 dsh 引擎路由全链路', () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  test('trigger 全链路：入队→调度→槽位占用→dsh 运行→产物齐全→completed + 槽位释放', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-060`;
    createTask(taskId);
    const ctl = hangRun();

    try {
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set(API_KEY_HEADER)
        .send({ agentId: DSH_AGENT.id });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.status).toBe('queued');
      expect(res.body.agent.id).toBe(DSH_AGENT.id);

      // run 启动标志：wrapper 句柄登记进真实 childRegistry
      await waitFor(() => childRegistry.get(taskId));
      expect(queueManager.isRunning(taskId)).toBe(true); // 槽位占用
      let meta = await getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.engine).toBe('dsh');
      expect(meta.sessionKey).toMatch(/^faq-/);
      expect(meta.dshSessionId).toBe(meta.sessionKey);

      // SDK 透传：launch.command 默认打包 runtime、args=cordis.yml、cwd=任务目录、provider/model 拆分、命名会话
      const harness = ctl.harness;
      expect(harness.opts.launch.command).toBe('/opt/dsh-runtime/dsh-jsonrpc-agent');
      expect(harness.opts.launch.args).toEqual(['/opt/dsh-runtime/cordis.yml']);
      expect(harness.opts.launch.cwd).toBe(fileManager.getTaskDir(taskId));
      expect(harness.opts.provider).toBe('deepseek');
      expect(harness.opts.model).toBe('deepseek-v4-flash');
      expect(harness.lastOptions.sessionId).toBe(meta.sessionKey);
      expect(harness.lastInput).toContain('任务目录');
      // 提示词注入：任务目录 AGENTS.md（SKILL-dsh.md 内容）
      expect(fs.existsSync(path.join(tempDir, taskId, 'AGENTS.md'))).toBe(true);

      // 产物齐全后放行 run → completed
      writeFullOutput(taskId);
      ctl.resolve();
      await waitFor(async () => (await getMeta(taskId)).status === 'completed');
      meta = await getMeta(taskId);
      expect(meta.failReason).toBeNull();
      expect(meta.completedAt).toBeTruthy();
      expect(queueManager.isRunning(taskId)).toBe(false); // 槽位释放
      expect(childRegistry.get(taskId)).toBeUndefined();
      expect(harness.closed).toBe(true);
    } finally {
      restore();
    }
  });

  test('auto-fail：run 正常结束但产物不齐 → failed(dsh-runtime-error) + 槽位释放', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-061`;
    createTask(taskId);

    try {
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set(API_KEY_HEADER)
        .send({ agentId: DSH_AGENT.id });
      expect(res.status).toBe(200);

      await waitFor(async () => (await getMeta(taskId)).status === 'failed');
      const meta = await getMeta(taskId);
      expect(meta.runtimeFailed).toBe(true);
      expect(meta.failCategory).toBe('dsh-runtime-error');
      expect(queueManager.isRunning(taskId)).toBe(false);
    } finally {
      restore();
    }
  });

  test('nudge：kill 旧 run → 新 sessionKey + 催促消息重跑 → completed（runtime 不支持同 id resume）', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-062`;
    createTask(taskId);
    hangRun();

    try {
      let res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set(API_KEY_HEADER)
        .send({ agentId: DSH_AGENT.id });
      expect(res.status).toBe(200);
      await waitFor(() => childRegistry.get(taskId));
      const sessionKey = (await getMeta(taskId)).sessionKey;

      // 第二 run 立即结束且产物已齐全 → 重跑后 completed
      writeFullOutput(taskId);
      mockSdk.runImpl = (input, options) => Promise.resolve({ sessionId: options.sessionId, finalResponse: 'done', events: [], notifications: [] });

      res = await request(app)
        .post(`/api/tasks/${taskId}/nudge`)
        .set(API_KEY_HEADER)
        .send({ message: '请尽快产出文件' });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      await waitFor(async () => (await getMeta(taskId)).status === 'completed');
      // 共两次 run：旧 harness 已关闭；新 run 用新 sessionKey（同 id resume 会 id collision），prompt 带任务目录
      expect(mockSdk.harnesses.length).toBe(2);
      expect(mockSdk.harnesses[0].closed).toBe(true);
      expect(mockSdk.harnesses[1].lastOptions.sessionId).not.toBe(sessionKey);
      expect(mockSdk.harnesses[1].lastOptions.sessionId).toMatch(new RegExp(`^faq-${taskId}-`));
      expect(mockSdk.harnesses[1].lastInput).toContain('请尽快产出文件');
      expect(mockSdk.harnesses[1].lastInput).toContain('任务目录：');
      const meta = await getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.dshSessionId).toBe(mockSdk.harnesses[1].lastOptions.sessionId);
      expect(meta.failReason).toBeNull();
      expect(queueManager.isRunning(taskId)).toBe(false);
    } finally {
      restore();
    }
  });

  test('abort（killOk）：真实 childRegistry kill 转发 wrapper → aborted + 槽位释放，终态不被旧 run 覆盖', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-063`;
    createTask(taskId);
    const ctl = hangRun();

    try {
      expect(queueManager.enqueue(taskId, DSH_AGENT.id).success).toBe(true);
      queueManager.tryDispatch();
      await waitFor(() => childRegistry.get(taskId));
      expect(queueManager.isRunning(taskId)).toBe(true);

      const res = await request(app)
        .post(`/api/tasks/${taskId}/abort`)
        .set(API_KEY_HEADER)
        .send({});
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.childKilled).toBe(true);
      expect(res.body.detail).toBe('SIGTERM 已发送');

      let meta = await getMeta(taskId);
      expect(meta.status).toBe('aborted');
      expect(meta.failCategory).toBe('user-aborted');
      expect(meta.childKilled).toBe(true);
      expect(meta.childKillOk).toBe(true);
      expect(queueManager.isRunning(taskId)).toBe(false); // 槽位释放
      // wrapper 把 SIGTERM 转发给了 SDK child 句柄
      expect(ctl.harness.client.child.signalCode).toBe('SIGTERM');

      // 旧 run 善后（关闭 + 注销）后终态仍为 aborted（代际 + abort 双守卫）
      await waitFor(() => ctl.harness.closed === true);
      await waitFor(() => childRegistry.get(taskId) === undefined);
      meta = await getMeta(taskId);
      expect(meta.status).toBe('aborted');
    } finally {
      restore();
    }
  });

  test('abort ESRCH：child.kill 抛 ESRCH → 真实 registry 判无害，路由仍 200 且 childKillOk=true', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-064`;
    createTask(taskId);
    mockSdk.runImpl = (input, options, harness) => new Promise((resolve, reject) => {
      let settled = false;
      const closed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(Object.assign(new Error('transport closed'), { name: 'TransportClosedError' }));
      };
      harness.childKillImpl = () => {
        closed();
        const e = new Error('kill ESRCH');
        e.code = 'ESRCH';
        throw e;
      };
      const timer = setTimeout(closed, 2000); // 兜底 settle，防极端竞态下 run 悬挂
    });

    try {
      expect(queueManager.enqueue(taskId, DSH_AGENT.id).success).toBe(true);
      queueManager.tryDispatch();
      await waitFor(() => childRegistry.get(taskId));

      const res = await request(app)
        .post(`/api/tasks/${taskId}/abort`)
        .set(API_KEY_HEADER)
        .send({});
      expect(res.status).toBe(200); // ESRCH 无害 → 非 409
      expect(res.body.success).toBe(true);
      expect(res.body.childKilled).toBe(false);

      let meta = await getMeta(taskId);
      expect(meta.status).toBe('aborted');
      expect(meta.childKilled).toBe(false);
      expect(meta.childKillOk).toBe(true);

      await waitFor(() => childRegistry.get(taskId) === undefined);
      meta = await getMeta(taskId);
      expect(meta.status).toBe('aborted');
    } finally {
      restore();
    }
  });

  test('trigger 命令预览：dsh 默认 agent 无 CLI，返回描述性 preview（非 500）', async () => {
    const restore = useDshAgent();
    const taskId = `task-${today}-065`;
    createTask(taskId, { sessionKey: 'sk-dsh-preview' });

    try {
      const res = await request(app)
        .get(`/api/trigger/${taskId}/message`)
        .set(API_KEY_HEADER);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.command).toContain('deepseek-v4-flash');
      expect(res.body.command).toContain('sk-dsh-preview');
    } finally {
      restore();
    }
  });

  test('pi-monitor：全链路 dsh 终态任务进入 recent（running 无残留）', async () => {
    // 显式等待全链路终态落盘，避免负载下前置用例写入延迟造成误判
    const terminalIds = [
      `task-${today}-060`, `task-${today}-061`, `task-${today}-062`,
      `task-${today}-063`, `task-${today}-064`
    ];
    await waitFor(async () => {
      const statuses = await Promise.all(terminalIds.map(async (id) => (await getMeta(id)).status));
      return statuses.every((s) => ['completed', 'failed', 'aborted'].includes(s));
    });

    const res = await request(app)
      .get('/api/settings/pi-monitor')
      .set(API_KEY_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.running).toEqual([]);
    const recentIds = res.body.recent.map((r) => r.taskId);
    for (const id of terminalIds) expect(recentIds).toContain(id);
    expect(recentIds).not.toContain(`task-${today}-065`); // pending 非终态
    const failed = res.body.recent.find((r) => r.taskId === `task-${today}-061`);
    expect(failed.failCategory).toBe('dsh-runtime-error');
    const aborted = res.body.recent.find((r) => r.taskId === `task-${today}-063`);
    expect(aborted.failCategory).toBe('user-aborted');
  });
});
