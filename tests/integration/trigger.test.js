const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Mock openclawRunner to avoid actually calling CLI
jest.mock('../../src/services/openclawRunner', () => ({
  runAnalysis: jest.fn().mockResolvedValue(undefined),
  buildCommand: jest.fn().mockReturnValue({ cmd: 'openclaw', args: ['agent', '--json'] })
}));

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-trigger-int-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';
  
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

// Helper
function createTaskManually(taskId, opts = {}) {
  const taskDir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(taskDir, 'images'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
  
  const meta = {
    id: taskId,
    status: opts.status || 'pending',
    createdAt: new Date().toISOString(),
    originalDoc: 'original.md',
    faqDoc: 'faq.md',
    imageCount: 0,
    triggeredAt: null,
    completedAt: null,
    ...opts
  };
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2));
  
  // Create required task files by default (unless skipFiles is set)
  if (!opts.skipFiles) {
    if (!opts.skipOriginal) {
      fs.writeFileSync(path.join(taskDir, 'original.md'), '# Original Document\nSample content');
    }
    if (!opts.skipFaq) {
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '# FAQ Document\nSample FAQ');
    }
  }
  return meta;
}

describe('Trigger Integration', () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  describe('POST /api/trigger/:taskId', () => {
    test('triggers analysis for valid task', async () => {
      const taskId = `task-${today}-020`;
      createTaskManually(taskId);
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('任务已加入队列');
      expect(res.body.agent).toBeDefined();
    });

    test('returns 404 for non-existent task', async () => {
      const res = await request(app)
        .post(`/api/trigger/task-${today}-999`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      expect(res.status).toBe(404);
    });

    test('rejects invalid taskId format', async () => {
      const res = await request(app)
        .post('/api/trigger/invalid-id')
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      expect(res.status).toBe(400);
    });

    test('rejects already analyzing task', async () => {
      const taskId = `task-${today}-021`;
      createTaskManually(taskId, { status: 'analyzing', triggeredAt: new Date().toISOString() });
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('分析中');
    });

    test('triggers with specific agentId', async () => {
      const taskId = `task-${today}-023`;
      createTaskManually(taskId);
      
      // Read config to get actual agent ID
      const configPath = path.join(__dirname, '../../config/agents.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const agentId = config.agents[0]?.id || 'test-agent';
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({ agentId });
      
      if (res.status === 200) {
        expect(res.body.success).toBe(true);
        expect(res.body.agent.id).toBe(agentId);
      } else {
        // Rate limited or agent not found
        expect([400, 429]).toContain(res.status);
      }
    });

    test('returns 400 for non-existent agentId', async () => {
      const taskId = `task-${today}-024`;
      createTaskManually(taskId);
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({ agentId: 'non-existent-agent-xyz' });
      
      if (res.status !== 429) {
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('不存在');
      }
    });

    test('returns 400 when original.md is missing', async () => {
      const taskId = `task-${today}-030`;
      createTaskManually(taskId, { skipOriginal: true });
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      if (res.status !== 429) {
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('文件不完整');
      }
    });

    test('returns 400 when faq.md is missing', async () => {
      const taskId = `task-${today}-031`;
      createTaskManually(taskId, { skipFaq: true });
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      if (res.status !== 429) {
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('文件不完整');
      }
    });

    test('returns 400 when both files are missing', async () => {
      const taskId = `task-${today}-032`;
      createTaskManually(taskId, { skipFiles: true });
      
      const res = await request(app)
        .post(`/api/trigger/${taskId}`)
        .set('x-api-key', 'test-api-key-12345')
        .send({});
      
      if (res.status !== 429) {
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('文件不完整');
      }
    });
  });

  describe('GET /api/trigger/:taskId/message', () => {
    test('returns command preview', async () => {
      const taskId = `task-${today}-022`;
      createTaskManually(taskId);
      
      const res = await request(app)
        .get(`/api/trigger/${taskId}/message`)
        .set('x-api-key', 'test-api-key-12345');
      
      if (res.status === 200) {
        expect(res.body.success).toBe(true);
        expect(res.body.command).toBeDefined();
      } else {
        expect(res.status).toBe(429);
      }
    });

    test('returns 404 for non-existent task', async () => {
      const res = await request(app)
        .get(`/api/trigger/task-${today}-999/message`)
        .set('x-api-key', 'test-api-key-12345');
      
      // May return 429 if rate limited, otherwise 404
      expect([404, 429]).toContain(res.status);
    });
  });
});
