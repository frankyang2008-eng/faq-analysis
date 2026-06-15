const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-tasks-int-'));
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

// Helper: create a task directory manually
function createTaskManually(taskId, opts = {}) {
  const taskDir = path.join(tempDir, taskId);
  fs.mkdirSync(path.join(taskDir, 'images'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
  
  const meta = {
    id: taskId,
    status: opts.status || 'completed',
    createdAt: new Date().toISOString(),
    originalDoc: 'original.md',
    faqDoc: 'faq.md',
    imageCount: 0,
    triggeredAt: opts.triggeredAt || null,
    completedAt: opts.completedAt || null,
    ...opts
  };
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2));
  
  if (opts.withOutput) {
    fs.writeFileSync(path.join(taskDir, 'output', 'analysis-report.md'), '# Analysis Report\nTest');
  }
  
  return meta;
}

describe('Tasks Integration', () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  describe('GET /api/tasks', () => {
    test('returns task list', async () => {
      createTaskManually(`task-${today}-010`);
      
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.tasks)).toBe(true);
      expect(res.body.tasks.length).toBeGreaterThan(0);
    });
  });

  describe('GET /api/tasks/:taskId', () => {
    test('returns task details', async () => {
      const taskId = `task-${today}-011`;
      createTaskManually(taskId, { withOutput: true });
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.task.id).toBe(taskId);
      expect(res.body.output).toBeDefined();
    });

    test('returns 400 for invalid taskId', async () => {
      const res = await request(app)
        .get('/api/tasks/invalid-format')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(400);
    });

    test('returns 404 for non-existent task', async () => {
      const res = await request(app)
        .get(`/api/tasks/task-${today}-999`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/tasks/:taskId/output/:filename', () => {
    test('returns output file content', async () => {
      const taskId = `task-${today}-012`;
      createTaskManually(taskId, { withOutput: true });
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}/output/analysis-report.md`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.content).toContain('# Analysis Report');
    });

    test('returns 404 for non-existent file', async () => {
      const taskId = `task-${today}-012`;
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}/output/non-existent.md`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(404);
    });

    test('supports download mode', async () => {
      const taskId = `task-${today}-012`;
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}/output/analysis-report.md?download=1`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain('attachment');
      expect(res.text).toContain('# Analysis Report');
    });
  });

  describe('DELETE /api/tasks/:taskId', () => {
    test('deletes completed task', async () => {
      const taskId = `task-${today}-013`;
      createTaskManually(taskId);
      
      const res = await request(app)
        .delete(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      
      // Verify deleted
      expect(fs.existsSync(path.join(tempDir, taskId))).toBe(false);
    });

    test('returns 404 for non-existent task', async () => {
      const res = await request(app)
        .delete(`/api/tasks/task-${today}-998`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(404);
    });

    test('rejects deleting analyzing task', async () => {
      const taskId = `task-${today}-014`;
      createTaskManually(taskId, { status: 'analyzing', triggeredAt: new Date().toISOString() });
      
      const res = await request(app)
        .delete(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('分析中');
    });
  });

  describe('Timeout detection', () => {
    test('keeps timed-out analyzing tasks as analyzing (user decides)', async () => {
      const taskId = `task-${today}-015`;
      const oldTime = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1 hour ago
      createTaskManually(taskId, { status: 'analyzing', triggeredAt: oldTime });
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.task.status).toBe('analyzing');
    });

    test('returns output info alongside analyzing status', async () => {
      const taskId = `task-${today}-016`;
      createTaskManually(taskId, { status: 'analyzing', triggeredAt: new Date().toISOString(), withOutput: true });
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.task.status).toBe('analyzing');
      expect(res.body.output.hasOutput).toBe(true);
    });

    test('list endpoint keeps timed-out tasks as analyzing', async () => {
      const taskId = `task-${today}-017`;
      const oldTime = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      createTaskManually(taskId, { status: 'analyzing', triggeredAt: oldTime });
      
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      const task = res.body.tasks.find(t => t.id === taskId);
      expect(task.status).toBe('analyzing');
    });
  });

  describe('Score summary', () => {
    test('returns score summary when available', async () => {
      const taskId = `task-${today}-018`;
      createTaskManually(taskId, { withOutput: true });
      // Write score-summary.json
      const outputDir = path.join(tempDir, taskId, 'output');
      fs.writeFileSync(path.join(outputDir, 'score-summary.json'), JSON.stringify({
        total_questions: 10,
        score_distribution: { score_1: 2, score_2: 5, score_3: 3 }
      }));
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.scoreSummary).toBeDefined();
      expect(res.body.scoreSummary.total_questions).toBe(10);
      expect(res.body.scoreSummary.score_distribution.score_1).toBe(2);
    });

    test('handles invalid score summary gracefully', async () => {
      const taskId = `task-${today}-019`;
      createTaskManually(taskId, { withOutput: true });
      const outputDir = path.join(tempDir, taskId, 'output');
      fs.writeFileSync(path.join(outputDir, 'score-summary.json'), 'not json');
      
      const res = await request(app)
        .get(`/api/tasks/${taskId}`)
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(200);
      expect(res.body.scoreSummary).toBeNull();
    });
  });
});
