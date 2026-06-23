const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

let app;
let tempDir;
let configDir;
let originalConfigContent;
let _prevOpenclawEnv;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-settings-int-'));
  configDir = path.join(__dirname, '../../config');
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';

  // 隔离本机真实 ~/.openclaw/openclaw.json：指向不存在的路径，
  // 让 configManager 注册校验跳过、_syncToOpenclawJson 跳过同步。
  // 必须在 require('../../src/server') 之前设置（configManager 模块加载时固化 OPENCLAW_JSON）
  _prevOpenclawEnv = process.env.OPENCLAW_CONFIG_FILE;
  process.env.OPENCLAW_CONFIG_FILE = path.join(tempDir, 'nonexistent-openclaw.json');

  // Ensure config exists and backup original
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const agentsPath = path.join(configDir, 'agents.json');
  if (fs.existsSync(agentsPath)) {
    originalConfigContent = fs.readFileSync(agentsPath, 'utf-8');
  }
  
  const srcDir = path.resolve(__dirname, '../../src');
  Object.keys(require.cache).forEach(key => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });
  
  app = require('../../src/server');
});

afterAll(() => {
  // Restore original config
  if (originalConfigContent) {
    const agentsPath = path.join(configDir, 'agents.json');
    fs.writeFileSync(agentsPath, originalConfigContent, 'utf-8');
  }
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  // 还原 OPENCLAW_CONFIG_FILE
  if (_prevOpenclawEnv === undefined) {
    delete process.env.OPENCLAW_CONFIG_FILE;
  } else {
    process.env.OPENCLAW_CONFIG_FILE = _prevOpenclawEnv;
  }
});

describe('Settings Integration', () => {
  describe('GET /api/settings/agents', () => {
    test('returns agents list', async () => {
      const res = await request(app)
        .get('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.agents)).toBe(true);
    });
  });

  describe('GET /api/settings/config', () => {
    test('returns full config', async () => {
      const res = await request(app)
        .get('/api/settings/config')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.config).toBeDefined();
      expect(res.body.config.agents).toBeDefined();
    });
  });

  describe('PUT /api/settings/agents', () => {
    test('saves valid agents list', async () => {
      const agents = [
        { id: 'put-agent', name: 'Put Agent', model: 'model/v1', thinking: 'high', timeout: 600, default: true }
      ];
      
      const res = await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents });
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    test('rejects empty agents array', async () => {
      const res = await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [] });
      
      expect(res.status).toBe(400);
    });

    test('rejects invalid agent config', async () => {
      const res = await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [{ id: '', name: 'Bad', model: '' }] });
      
      expect(res.status).toBe(400);
    });

    test('rejects invalid thinking value', async () => {
      const res = await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [{ id: 'test', name: 'Test', model: 'model/v1', thinking: 'invalid' }] });
      
      expect(res.status).toBe(400);
    });

    test('rejects invalid timeout', async () => {
      const res = await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [{ id: 'test', name: 'Test', model: 'model/v1', timeout: 5 }] });
      
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/settings/agents', () => {
    test('adds a new agent', async () => {
      // First ensure we have a base agent
      await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [{ id: 'base-agent', name: 'Base', model: 'model/v1', thinking: 'high', default: true }] });

      const res = await request(app)
        .post('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ id: 'new-agent', name: 'New Agent', model: 'new-model/v2', thinking: 'medium' });
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    test('rejects invalid agent id format', async () => {
      const res = await request(app)
        .post('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ id: 'has spaces!', name: 'Bad', model: 'model/v1' });
      
      expect(res.status).toBe(400);
    });

    test('rejects agent name too long', async () => {
      const res = await request(app)
        .post('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ id: 'longname', name: 'A'.repeat(101), model: 'model/v1' });
      
      expect(res.status).toBe(400);
    });
  });

  describe('DELETE /api/settings/agents/:id', () => {
    test('deletes an agent', async () => {
      // Ensure we have at least 2 agents
      await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [
          { id: 'keep-me', name: 'Keep', model: 'model/v1', default: true },
          { id: 'delete-me', name: 'Delete', model: 'model/v2' }
        ]});

      const res = await request(app)
        .delete('/api/settings/agents/delete-me')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    test('rejects deleting last agent', async () => {
      // Ensure only 1 agent
      await request(app)
        .put('/api/settings/agents')
        .set('x-api-key', 'test-api-key-12345')
        .send({ agents: [{ id: 'only-one', name: 'Only', model: 'model/v1', default: true }] });

      const res = await request(app)
        .delete('/api/settings/agents/only-one')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(400);
    });
  });
});
