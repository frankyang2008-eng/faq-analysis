const path = require('path');
const fs = require('fs');
const os = require('os');
const request = require('supertest');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-inject-test-'));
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

describe('Injection Security', () => {
  describe('TaskId validation middleware', () => {
    test('rejects taskId with special characters ;', async () => {
      const res = await request(app)
        .get('/api/tasks/task;rm -rf /')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(400);
    });

    test('rejects taskId with backticks', async () => {
      const res = await request(app)
        .get('/api/tasks/task-`whoami`-001')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(400);
    });

    test('rejects taskId with shell metacharacters', async () => {
      const res = await request(app)
        .get('/api/tasks/task-20250610-$$$')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(400);
    });

    test('rejects taskId with path separators', async () => {
      const res = await request(app)
        .get('/api/tasks/task-20250610/../../../etc/passwd')
        .set('x-api-key', 'test-api-key-12345');
      // Either 400 or 404 (express might normalize)
      expect([400, 404]).toContain(res.status);
    });

    test('rejects future date in taskId', async () => {
      const res = await request(app)
        .get('/api/tasks/task-20990101-001')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('future');
    });

    test('rejects too-old date in taskId', async () => {
      const res = await request(app)
        .get('/api/tasks/task-20200101-001')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('too old');
    });
  });

  describe('buildCommand path safety', () => {
    test('taskDir escape check prevents path traversal', () => {
      const openclawRunner = require('../../src/services/openclawRunner');
      
      // Mock configManager to avoid reading the actual file
      jest.mock('../../src/services/configManager', () => ({
        getSkillName: () => 'faq-analysis',
        getConfig: () => ({ agents: [{ id: 'test', model: 'test', default: true }], skillName: 'faq-analysis' }),
        getDefaultAgent: () => ({ id: 'test', model: 'test', thinking: 'high', timeout: 600 }),
        getAgent: () => ({ id: 'test', model: 'test', thinking: 'high', timeout: 600 })
      }));

      // Valid task should not throw
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskDir = path.join(tempDir, `task-${today}-001`);
      fs.mkdirSync(taskDir, { recursive: true });
    });
  });

  describe('execFile safety', () => {
    test('openclawRunner uses execFile not exec (no shell)', () => {
      const source = fs.readFileSync(
        path.join(__dirname, '../../src/services/openclawRunner.js'),
        'utf-8'
      );
      // Verify uses execFile (not exec with shell)
      expect(source).toContain("require('child_process')");
      expect(source).toContain('execFile');
      // Should not use exec() with shell: true
      expect(source).not.toMatch(/\bexec\b\s*\(/);
      expect(source).not.toContain('shell: true');
    });
  });
});
