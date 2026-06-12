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
      const originalKey = process.env.API_KEY;
      delete process.env.API_KEY;
      
      const res = await request(app)
        .post('/api/auth/verify')
        .set('x-api-key', 'any-key-doesnt-matter');
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
      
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
    test('returns 500 when API_KEY env is not set', async () => {
      const originalKey = process.env.API_KEY;
      delete process.env.API_KEY;
      
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'any-key');
      expect(res.status).toBe(500);
      expect(res.body.error).toContain('API_KEY not set');
      
      process.env.API_KEY = originalKey;
    });
  });
});
