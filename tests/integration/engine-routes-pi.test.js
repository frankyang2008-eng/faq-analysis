'use strict';

/**
 * T8 路由层引擎感知：pi 分支最小路由测试
 * - GET /api/trigger/:taskId/message：默认 agent 为 pi 时返回 timeout 包裹的命令串
 * - GET /api/tasks/:taskId/agent-info：meta.engine=pi 时走 PiSessionInspector 返回 messages
 */

const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

const mockListRunning = jest.fn(() => []);
jest.mock('../../src/services/childRegistry', () => ({
  listRunning: (...a) => mockListRunning(...a),
  register: jest.fn(),
  unregister: jest.fn(),
  get: jest.fn(() => null),
  abort: jest.fn(() => false)
}));

let app;
let tempDir;
let configManager;
let PiSessionInspector;
let DshSessionInspector;
let origGetDefaultAgent;
let origGetTranscript;
let origDshGetTranscript;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-engine-routes-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';

  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach((key) => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });

  app = require('../../src/server');
  configManager = require('../../src/services/configManager');
  PiSessionInspector = require('../../src/services/agentEngine/PiSessionInspector');
  DshSessionInspector = require('../../src/services/agentEngine/DshSessionInspector');
  origGetDefaultAgent = configManager.getDefaultAgent;
  origGetTranscript = PiSessionInspector.prototype.getTranscript;
  origDshGetTranscript = DshSessionInspector.prototype.getTranscript;
});

afterAll(() => {
  if (configManager) configManager.getDefaultAgent = origGetDefaultAgent;
  if (PiSessionInspector) PiSessionInspector.prototype.getTranscript = origGetTranscript;
  if (DshSessionInspector) DshSessionInspector.prototype.getTranscript = origDshGetTranscript;
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function createTask(taskId, opts = {}) {
  const taskDir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
  const meta = {
    id: taskId,
    status: opts.status || 'analyzing',
    createdAt: new Date().toISOString(),
    ...opts
  };
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

describe('T8 路由层引擎感知（pi 分支）', () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  test('trigger 命令预览：pi 默认 agent 返回 timeout 包裹命令串', async () => {
    const taskId = `task-${today}-040`;
    createTask(taskId, { status: 'pending', sessionKey: 'sk-preview' });

    configManager.getDefaultAgent = () => ({
      id: 'pi-test-agent',
      name: 'pi-test',
      engine: 'pi',
      model: 'anthropic/claude-test-model',
      thinking: 'high',
      timeout: 900,
      default: true
    });

    try {
      const res = await request(app)
        .get(`/api/trigger/${taskId}/message`)
        .set('x-api-key', 'test-api-key-12345');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.command).toMatch(/^timeout 900 pi /);
      expect(res.body.command).toContain('--mode json');
      expect(res.body.command).toContain('--provider anthropic');
      expect(res.body.command).toContain('--model claude-test-model');
      expect(res.body.command).toContain('--session-id sk-preview');
    } finally {
      configManager.getDefaultAgent = origGetDefaultAgent;
    }
  });

  test('trigger 命令预览：无 engine 字段的默认 agent 仍走 openclaw', async () => {
    const taskId = `task-${today}-041`;
    createTask(taskId, { status: 'pending' });

    configManager.getDefaultAgent = () => ({
      id: 'openclaw-test-agent',
      name: 'openclaw-test',
      model: 'anthropic/claude-test-model',
      thinking: 'high',
      timeout: 600,
      default: true
    });

    try {
      const res = await request(app)
        .get(`/api/trigger/${taskId}/message`)
        .set('x-api-key', 'test-api-key-12345');

      expect(res.status).toBe(200);
      expect(res.body.command).toMatch(/^openclaw agent /);
      expect(res.body.command).toContain('--agent openclaw-test-agent');
    } finally {
      configManager.getDefaultAgent = origGetDefaultAgent;
    }
  });

  test('trajectory：meta.engine=pi 时返回 pi 转写 events（不走 openclaw sqlite）', async () => {
    const taskId = `task-${today}-043`;
    createTask(taskId, { status: 'analyzing', engine: 'pi', sessionKey: 'sk-pi-traj' });

    const fakeEvents = [{ type: 'session', id: 'sid-pi-traj' }, { type: 'message', role: 'assistant' }];
    PiSessionInspector.prototype.getTranscript = async () => ({ sessionId: 'sid-pi-traj', events: fakeEvents });

    try {
      const res = await request(app)
        .get(`/api/tasks/${taskId}/trajectory`)
        .set('x-api-key', 'test-api-key-12345');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.engine).toBe('pi');
      expect(res.body.sessionId).toBe('sid-pi-traj');
      expect(res.body.eventCount).toBe(2);
      expect(res.body.events).toEqual(fakeEvents);
    } finally {
      PiSessionInspector.prototype.getTranscript = origGetTranscript;
    }
  });

  test('session 信息：meta.engine=pi 时返回 pi 转写 messages（不调 openclaw CLI）', async () => {
    const taskId = `task-${today}-042`;
    createTask(taskId, { status: 'analyzing', engine: 'pi', sessionKey: 'sk-pi-1' });

    const fakeEvents = [{ type: 'session', id: 'sid-pi-1' }, { type: 'message', role: 'assistant' }];
    PiSessionInspector.prototype.getTranscript = async () => ({ sessionId: 'sid-pi-1', events: fakeEvents });

    try {
      const res = await request(app)
        .get(`/api/tasks/${taskId}/agent-info`)
        .set('x-api-key', 'test-api-key-12345');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.engine).toBe('pi');
      expect(res.body.sessionId).toBe('sid-pi-1');
      expect(res.body.messages).toEqual(fakeEvents);
    } finally {
      PiSessionInspector.prototype.getTranscript = origGetTranscript;
    }
  });

  test('SSE stream：首轮 getTranscript reject 不崩站，后续轮询事件与 terminal 仍送达', async () => {
    const taskId = `task-${today}-043`;
    createTask(taskId, { status: 'completed', engine: 'pi', sessionKey: 'sk-pi-stream' });

    // 首轮抛错（模拟转写文件轮转/截断/坏读），之后正常返回
    let calls = 0;
    PiSessionInspector.prototype.getTranscript = async () => {
      calls += 1;
      if (calls === 1) throw new Error('simulated jsonl truncated read');
      return { sessionId: 'sid-pi-stream', events: [{ type: 'message', role: 'assistant', n: 1 }] };
    };
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});

    try {
      const res = await request(app)
        .get(`/api/tasks/${taskId}/stream`)
        .set('x-api-key', 'test-api-key-12345');

      // 首轮 reject 被逐轮 try/catch 吞掉并重试：第二轮事件与终态仍到达
      expect(res.status).toBe(200);
      expect(res.text).toContain('event: subscribed');
      expect(res.text).toContain('event: trajectory');
      expect(res.text).toContain('event: terminal');
      expect(res.text).toContain('"status":"completed"');
      expect(calls).toBeGreaterThanOrEqual(2);
      // unhandledRejection 会触发 process.exit(1)——此处必须未被调用
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
      PiSessionInspector.prototype.getTranscript = origGetTranscript;
    }
  });

  test('pi-monitor：401 无 key', async () => {
    const noAuth = await request(app).get('/api/settings/pi-monitor');
    expect(noAuth.status).toBe(401);
  });

  test('pi-monitor：running 仅含存活 pi 任务 + recent 过滤 pi 终态', async () => {
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    createTask(`task-${today}-050`, { status: 'analyzing', engine: 'pi', sessionKey: 'sk-mon-1', triggeredAt: new Date().toISOString() });
    createTask(`task-${today}-051`, { status: 'analyzing', engine: 'openclaw' });
    createTask(`task-${today}-052`, { status: 'failed', engine: 'pi', failCategory: 'pi-model-error', failReason: '401' });
    mockListRunning.mockReturnValue([`task-${today}-050`, `task-${today}-051`]);

    const res = await request(app)
      .get('/api/settings/pi-monitor')
      .set('x-api-key', 'test-api-key-12345');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.running.map((r) => r.taskId)).toEqual([`task-${today}-050`]);
    expect(res.body.running[0]).toMatchObject({ status: 'analyzing', engine: 'pi' });
    expect(Array.isArray(res.body.running[0].events)).toBe(true);
    const recentIds = res.body.recent.map((r) => r.taskId);
    expect(recentIds).toContain(`task-${today}-052`);
    expect(recentIds).not.toContain(`task-${today}-051`);
  });

  test('pi-monitor：运行中 dsh 任务进入摘要且 engine 标记 dsh（inspector 按 engine 分发）', async () => {
    createTask(`task-${today}-053`, { status: 'analyzing', engine: 'dsh', sessionKey: 'sk-dsh-mon', triggeredAt: new Date().toISOString() });
    createTask(`task-${today}-054`, { status: 'completed', engine: 'dsh', completedAt: new Date().toISOString() });
    mockListRunning.mockReturnValue([`task-${today}-053`]);

    const dshEvents = [
      { type: 'assistant/message', time: 1, data: { message: { content: [{ type: 'text', text: 'dsh-hello' }] } } },
      { type: 'turn/end', time: 2, data: { reason: { kind: 'stop' } } }
    ];
    DshSessionInspector.prototype.getTranscript = async () => ({ sessionId: 'sid-dsh-mon', events: dshEvents });

    try {
      const res = await request(app)
        .get('/api/settings/pi-monitor')
        .set('x-api-key', 'test-api-key-12345');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.running.map((r) => r.taskId)).toEqual([`task-${today}-053`]);
      expect(res.body.running[0]).toMatchObject({ status: 'analyzing', engine: 'dsh', sessionKey: 'sk-dsh-mon', turns: 1 });
      expect(res.body.running[0].events).toEqual([
        { ts: 1, type: 'text', label: 'dsh-hello' },
        { ts: 2, type: 'turn-end', label: 'stop' }
      ]);
      const recentIds = res.body.recent.map((r) => r.taskId);
      expect(recentIds).toContain(`task-${today}-054`);
    } finally {
      DshSessionInspector.prototype.getTranscript = origDshGetTranscript;
      mockListRunning.mockReturnValue([]);
    }
  });
});
