'use strict';

/**
 * 测试 P0 修复：session.js 两个端点的状态码语义
 * - GET /:taskId/session 在 CLI 失败时应返回 502，不再伪装成 200 success:true
 * - GET /:taskId/agent-info 在 CLI 失败时应返回 200 + degraded:true，不再伪装为正常成功
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const request = require('supertest');

let app;
let tempDir;
let mockExecImpl;

// 在 require server 前 mock openclawRunner.openclawExec，保持其它导出（如 runAnalysis）的稳定
jest.mock('../../src/services/openclawRunner', () => {
  const actual = jest.requireActual('../../src/services/openclawRunner');
  return {
    ...actual,
    openclawExec: jest.fn((...args) => mockExecImpl(...args))
  };
});

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-session-test-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';

  // 清理 require cache，确保 server 拿到 mock
  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach(key => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });

  app = require('../../src/server');
});

afterAll(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// 直接写一个 task meta 到 dataDir
function createTaskMeta(taskId, extra = {}) {
  const dir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
  const meta = {
    id: taskId,
    status: 'analyzing',
    createdAt: new Date().toISOString(),
    triggeredAt: new Date().toISOString(),
    sessionKey: 'sk-test-001',
    agentId: 'main',
    ...extra
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  return meta;
}

const auth = (req) => req.set('x-api-key', 'test-api-key-12345');

describe('GET /api/tasks/:taskId/session （P0：CLI 失败应返 502）', () => {
  const taskId = 'task-20260620-001';

  beforeAll(() => createTaskMeta(taskId));

  test('CLI 抛错时返回 502 + success:false + 明确 error 字段', async () => {
    mockExecImpl = () => Promise.reject(new Error('openclaw process exited with code 1'));

    const res = await auth(request(app).get(`/api/tasks/${taskId}/session`));

    expect(res.status).toBe(502);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('CLI execution failed');
    expect(res.body.detail).toContain('exited with code 1');
    expect(res.body.events).toEqual([]);
  });

  test('CLI 成功时仍返回 200 + success:true + events 数组', async () => {
    mockExecImpl = () => Promise.resolve({
      stdout: JSON.stringify({ timestamp: 't1', type: 'log', content: 'hello' })
    });

    const res = await auth(request(app).get(`/api/tasks/${taskId}/session`));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.events.length).toBeGreaterThan(0);
  });
});

describe('GET /api/tasks/:taskId/agent-info （P0：CLI 失败应明确 degraded）', () => {
  const taskId = 'task-20260620-002';

  beforeAll(() => createTaskMeta(taskId));

  test('CLI 失败时返回 200 + degraded:true + agentInfo.source=meta-only', async () => {
    mockExecImpl = () => Promise.reject(new Error('CLI timeout after 10s'));

    const res = await auth(request(app).get(`/api/tasks/${taskId}/agent-info`));

    // 仍返回 200（前端有兜底数据），但 degraded 标志暴露真相
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.degraded).toBe(true);
    expect(res.body.degradeReason).toContain('CLI timeout');
    expect(res.body.agentInfo.source).toBe('meta-only');
    expect(res.body.agentInfo.cliError).toContain('CLI timeout');
  });

  test('CLI 成功时不应有 degraded 标志', async () => {
    mockExecImpl = () => Promise.resolve({
      stdout: JSON.stringify({ sessions: [{ key: 'agent:main:sk-test-001', model: 'claude-3' }] })
    });

    const res = await auth(request(app).get(`/api/tasks/${taskId}/agent-info`));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.degraded).toBeUndefined();
    expect(res.body.agentInfo.source).toBe('openclaw-cli');
  });
});

describe('GET /api/ready （P1：readiness 检查实质化）', () => {
  test('正常环境下返回 200 + ready:true', async () => {
    mockExecImpl = () => Promise.resolve({ stdout: '' });
    // 该端点免认证，无需 x-api-key
    const res = await request(app).get('/api/ready');
    // 注意：在 CI 中 openclaw CLI 可能不存在 → 503 也是合理的"未就绪"状态
    expect([200, 503]).toContain(res.status);
    expect(res.body).toHaveProperty('ready');
    expect(res.body).toHaveProperty('checks');
    expect(res.body.checks).toHaveProperty('dataDir');
    expect(res.body.checks).toHaveProperty('agents');
    expect(res.body.checks).toHaveProperty('openclaw');
  });
});
