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

let app;
let tempDir;
let configManager;
let PiSessionInspector;
let origGetDefaultAgent;
let origGetTranscript;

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
  origGetDefaultAgent = configManager.getDefaultAgent;
  origGetTranscript = PiSessionInspector.prototype.getTranscript;
});

afterAll(() => {
  if (configManager) configManager.getDefaultAgent = origGetDefaultAgent;
  if (PiSessionInspector) PiSessionInspector.prototype.getTranscript = origGetTranscript;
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
});
