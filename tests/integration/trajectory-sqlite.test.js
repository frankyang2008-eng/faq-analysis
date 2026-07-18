'use strict';

/**
 * L2 历史链路（beta.2 SQLite 迁移）集成测试：
 *   GET /:taskId/trajectory 改为直读 transcript_events（不再依赖 trajectory.jsonl）。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const request = require('supertest');

let app;
let tempDir;
let agentsDir;

// mock sqliteReader：隔离真实 python3/SQLite，只验证路由编排
const mockQueryReadOnly = jest.fn();
const mockReadTranscript = jest.fn();
jest.mock('../../src/services/sqliteReader', () => ({
  queryReadOnly: (...a) => mockQueryReadOnly(...a),
  readTranscriptEvents: (...a) => mockReadTranscript(...a),
  readRuntimeEvents: jest.fn()
}));

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-trajectory-test-'));
  agentsDir = path.join(tempDir, 'agents');
  process.env.DATA_DIR = path.join(tempDir, 'data');
  process.env.API_KEY = 'test-api-key-12345';
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach((key) => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });
  app = require('../../src/server');
});

afterAll(() => {
  if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
});

function createTaskMeta(taskId, extra = {}) {
  const dir = path.join(process.env.DATA_DIR, taskId);
  fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
  const meta = {
    id: taskId, status: 'analyzing', createdAt: new Date().toISOString(),
    triggeredAt: new Date().toISOString(), sessionKey: 'faq:task-x:123-abc', agentId: 'main', ...extra
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
}

// 造出 resolveDbPath 期望的 db 文件，让 fs.existsSync 通过
function seedDbFile(agentId = 'main') {
  const dbDir = path.join(agentsDir, agentId, 'agent');
  fs.mkdirSync(dbDir, { recursive: true });
  fs.writeFileSync(path.join(dbDir, 'openclaw-agent.sqlite'), '');
}

const auth = (req) => req.set('x-api-key', 'test-api-key-12345');

describe('GET /api/tasks/:taskId/trajectory （L2：读 transcript_events）', () => {
  beforeEach(() => {
    mockQueryReadOnly.mockReset();
    mockReadTranscript.mockReset();
  });

  test('解析到 session_id 并返回历史事件（前端 message/model_change 形状）', async () => {
    const taskId = 'task-20260718-001';
    createTaskMeta(taskId);
    seedDbFile('main');
    mockQueryReadOnly.mockResolvedValue([{ session_id: 'sid1' }]);
    mockReadTranscript.mockResolvedValue({
      events: [{ type: 'message', message: { role: 'user', content: '/status' } }, { type: 'model_change' }],
      cursor: { seq: 1 }
    });

    const res = await auth(request(app).get(`/api/tasks/${taskId}/trajectory`));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.sessionId).toBe('sid1');
    expect(res.body.events.map((e) => e.type)).toEqual(['message', 'model_change']);
    expect(mockReadTranscript).toHaveBeenCalledWith(expect.stringContaining('openclaw-agent.sqlite'), 'sid1');
  });

  test('会话库文件不存在 → 200 空事件 + 提示信息', async () => {
    const taskId = 'task-20260718-002';
    createTaskMeta(taskId, { agentId: 'no-such-agent' });

    const res = await auth(request(app).get(`/api/tasks/${taskId}/trajectory`));

    expect(res.status).toBe(200);
    expect(res.body.events).toEqual([]);
    expect(res.body.message).toContain('会话库尚未生成');
  });

  test('session_id 无法解析 → 200 空事件 + 提示信息', async () => {
    const taskId = 'task-20260718-003';
    createTaskMeta(taskId);
    seedDbFile('main');
    mockQueryReadOnly.mockResolvedValue([]); // routes + sessions 均无命中

    const res = await auth(request(app).get(`/api/tasks/${taskId}/trajectory`));

    expect(res.status).toBe(200);
    expect(res.body.events).toEqual([]);
    expect(res.body.message).toContain('session_id 无法解析');
  });
});
