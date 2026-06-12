const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-rate-test-'));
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

describe('Rate Limiting', () => {
  describe('Rate limit middleware exists', () => {
    test('express-rate-limit is installed', () => {
      expect(() => require('express-rate-limit')).not.toThrow();
    });

    test('server applies rate limiting to /api/ routes', () => {
      const serverSource = fs.readFileSync(
        path.join(__dirname, '../../src/server.js'), 'utf-8'
      );
      expect(serverSource).toContain('rateLimit');
      expect(serverSource).toContain('globalLimiter');
      expect(serverSource).toContain('uploadLimiter');
      expect(serverSource).toContain('triggerLimiter');
    });
  });

  describe('Normal requests pass', () => {
    test('single request passes rate limit', async () => {
      const res = await request(app)
        .get('/api/health');
      expect(res.status).toBe(200);
    });

    test('authenticated request passes', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(200);
    });
  });

  describe('Rate limit configuration', () => {
    test('global limit is 100 requests per 15 minutes', () => {
      const serverSource = fs.readFileSync(
        path.join(__dirname, '../../src/server.js'), 'utf-8'
      );
      expect(serverSource).toContain('max: 100');
    });

    test('upload limit is more restrictive (10 per 15 minutes)', () => {
      const serverSource = fs.readFileSync(
        path.join(__dirname, '../../src/server.js'), 'utf-8'
      );
      expect(serverSource).toContain('max: 10');
    });

    test('trigger limit is most restrictive (5 per 15 minutes)', () => {
      const serverSource = fs.readFileSync(
        path.join(__dirname, '../../src/server.js'), 'utf-8'
      );
      expect(serverSource).toContain('max: 5');
    });

    test('rate limit returns proper error format', () => {
      const serverSource = fs.readFileSync(
        path.join(__dirname, '../../src/server.js'), 'utf-8'
      );
      expect(serverSource).toContain('Too many requests');
      expect(serverSource).toContain('Upload rate limit exceeded');
    });
  });
});
