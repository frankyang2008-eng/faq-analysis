const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-path-test-'));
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

// Helper: Create a task with output for testing
function createTestTaskWithOutput(taskId) {
  const taskDir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'images'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'output', 'report.md'), '# Test Report');
  fs.writeFileSync(
    path.join(taskDir, 'meta.json'),
    JSON.stringify({
      id: taskId, status: 'completed', createdAt: new Date().toISOString(),
      originalDoc: 'test.md', faqDoc: 'faq.md', imageCount: 0
    })
  );
}

describe('Path Traversal Security', () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const validTaskId = `task-${today}-001`;

  beforeAll(() => {
    createTestTaskWithOutput(validTaskId);
  });

  describe('Output file access', () => {
    test('blocks ../ path traversal', async () => {
      const res = await request(app)
        .get(`/api/tasks/${validTaskId}/output/../meta.json`)
        .set('x-api-key', 'test-api-key-12345');
      // Express may normalize or return 404/403
      expect([403, 404]).toContain(res.status);
    });

    test('blocks URL-encoded ..%2F path traversal', async () => {
      const res = await request(app)
        .get(`/api/tasks/${validTaskId}/output/..%2Fmeta.json`)
        .set('x-api-key', 'test-api-key-12345');
      expect([403, 404]).toContain(res.status);
    });

    test('returns 404 for non-existent file', async () => {
      const res = await request(app)
        .get(`/api/tasks/${validTaskId}/output/nonexistent.md`)
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(404);
    });

    test('allows access to valid output file', async () => {
      const res = await request(app)
        .get(`/api/tasks/${validTaskId}/output/report.md`)
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('# Test Report');
    });
  });

  describe('FileManager getOutputContent', () => {
    test('blocks ../ path traversal in filename', () => {
      const fileManager = require('../../src/services/fileManager');
      expect(() => {
        fileManager.getOutputContent(validTaskId, '../meta.json');
      }).toThrow('path traversal');
    });

    test('blocks access to directories', () => {
      const fileManager = require('../../src/services/fileManager');
      // Create a subdirectory inside output
      const subdir = path.join(tempDir, validTaskId, 'output', 'subdir');
      fs.mkdirSync(subdir, { recursive: true });
      
      expect(() => {
        fileManager.getOutputContent(validTaskId, 'subdir');
      }).toThrow();
    });

    test('rejects invalid taskId format', () => {
      const fileManager = require('../../src/services/fileManager');
      expect(() => {
        fileManager.getOutputContent('../../etc', 'passwd');
      }).toThrow('Invalid taskId format');
    });
  });
});
