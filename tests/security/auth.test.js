const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-auth-test-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';
  
  // Clear module cache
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

describe('Authentication Security', () => {
  describe('API Key required', () => {
    test('returns 401 when no API Key provided', async () => {
      const res = await request(app).get('/api/tasks');
      expect(res.status).toBe(401);
      expect(res.body.error).toContain('missing API key');
    });

    test('returns 401 when wrong API Key provided', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'wrong-key');
      expect(res.status).toBe(401);
      expect(res.body.error).toContain('invalid API key');
    });

    test('passes authentication with correct API Key', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe('Only header auth accepted', () => {
    test('rejects API Key passed as query string', async () => {
      const res = await request(app)
        .get('/api/tasks?api_key=test-api-key-12345');
      expect(res.status).toBe(401);
    });

    test('rejects API Key passed in body', async () => {
      const res = await request(app)
        .post('/api/tasks')
        .send({ apiKey: 'test-api-key-12345' });
      expect(res.status).toBe(401);
    });
  });

  describe('Health check is public', () => {
    test('health endpoint requires no authentication', async () => {
      const res = await request(app).get('/api/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.timestamp).toBeDefined();
    });
  });

  describe('Auth verify endpoint', () => {
    test('returns valid:true for correct key', async () => {
      const res = await request(app)
        .post('/api/auth/verify')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
    });

    test('returns 401 for incorrect key', async () => {
      const res = await request(app)
        .post('/api/auth/verify')
        .set('x-api-key', 'wrong-key');
      expect(res.status).toBe(401);
      expect(res.body.valid).toBe(false);
    });

    test('returns valid:true when API_KEY env is not set', async () => {
      // 新语义：启动期已 fail-fast，运行时 API_KEY 不应为空。
      // 但若被外部恶意 unset（防御性场景），应返回 503，而不是放行
      const originalKey = process.env.API_KEY;
      delete process.env.API_KEY;

      const res = await request(app)
        .post('/api/auth/verify')
        .set('x-api-key', 'any-key-doesnt-matter');
      expect(res.status).toBe(503);
      expect(res.body.valid).toBe(false);
      expect(res.body.error).toContain('API_KEY missing');

      process.env.API_KEY = originalKey;
    });

    test('accepts apiKey from request body', async () => {
      const res = await request(app)
        .post('/api/auth/verify')
        .send({ apiKey: 'test-api-key-12345' });
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
    });
  });

  describe('404 handling', () => {
    test('returns 404 for non-existent API endpoint', async () => {
      const res = await request(app)
        .get('/api/nonexistent-endpoint')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(404);
      expect(res.body.error).toContain('not found');
    });
  });

  describe('Server config error', () => {
    test('returns 503 when API_KEY env is unset at runtime (防御性兜底)', async () => {
      // 新语义：启动期已 fail-fast 保证 API_KEY 配置；运行时若被 unset，
      // 应该返回 503（服务不可用）而不是 500（500 是内部 bug 语义）
      const originalKey = process.env.API_KEY;
      delete process.env.API_KEY;

      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'any-key');
      expect(res.status).toBe(503);
      expect(res.body.error).toContain('API_KEY missing');

      process.env.API_KEY = originalKey;
    });
  });

  describe('assertApiKeyConfigured (启动期断言)', () => {
    const { assertApiKeyConfigured } = require('../../src/middleware/auth');

    test('返回 ok=false 当 API_KEY 未设置', () => {
      const original = process.env.API_KEY;
      delete process.env.API_KEY;
      const result = assertApiKeyConfigured();
      expect(result.ok).toBe(false);
      expect(result.message).toContain('API_KEY 环境变量未配置');
      process.env.API_KEY = original;
    });

    test('返回 ok=false 当 API_KEY 为空串', () => {
      const original = process.env.API_KEY;
      process.env.API_KEY = '';
      const result = assertApiKeyConfigured();
      expect(result.ok).toBe(false);
      process.env.API_KEY = original;
    });

    test('返回 ok=false 当 API_KEY 长度过短', () => {
      const original = process.env.API_KEY;
      process.env.API_KEY = 'short';
      const result = assertApiKeyConfigured();
      expect(result.ok).toBe(false);
      expect(result.message).toContain('长度过短');
      process.env.API_KEY = original;
    });

    test('返回 ok=true 当 API_KEY 配置且足够长', () => {
      const original = process.env.API_KEY;
      process.env.API_KEY = 'this-is-a-strong-key';
      const result = assertApiKeyConfigured();
      expect(result.ok).toBe(true);
      process.env.API_KEY = original;
    });
  });
});
