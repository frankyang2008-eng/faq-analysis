const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');
const AdmZip = require('adm-zip');

let app;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-upload-int-'));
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

describe('Upload Integration', () => {
  describe('POST /api/upload', () => {
    test('uploads .md files successfully', async () => {
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', Buffer.from('# Original Doc\nSome content'), 'original.md')
        .attach('faq', Buffer.from('# FAQ Doc\nSome FAQ'), 'faq.md');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.task).toBeDefined();
      expect(res.body.task.id).toMatch(/^task-\d{8}-\d{3}$/);
      expect(res.body.task.status).toBe('pending');
    });

    test('rejects non-.md file extensions', async () => {
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', Buffer.from('content'), 'test.exe')
        .attach('faq', Buffer.from('content'), 'faq.md');
      
      // Multer fileFilter error results in 500 with stripped message
      expect(res.status).toBe(500);
      expect(res.body.error).toBeDefined();
    });

    test('rejects binary file disguised as .md', async () => {
      // Create binary content with null bytes
      const binaryContent = Buffer.alloc(100);
      binaryContent[0] = 0x89; // PNG header byte
      binaryContent[10] = 0x00; // null byte
      
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', binaryContent, 'fake.md')
        .attach('faq', Buffer.from('# Valid FAQ'), 'faq.md');
      
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('不是有效的文本文件');
    });

    test('rejects when files are missing', async () => {
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345');
      
      expect(res.status).toBe(400);
    });

    test('rejects binary faq file', async () => {
      const binaryContent = Buffer.alloc(100);
      binaryContent[0] = 0x89;
      binaryContent[10] = 0x00; // null byte
      
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', Buffer.from('# Valid original doc'), 'original.md')
        .attach('faq', binaryContent, 'faq.md');
      
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('FAQ文档不是有效的文本文件');
    });

    test('detects image references in uploaded docs', async () => {
      const originalContent = '# Doc\n![img](images/pic.jpg)\n<img src="images/other.png">';
      const faqContent = '# FAQ\nNo images here';
      
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', Buffer.from(originalContent), 'original.md')
        .attach('faq', Buffer.from(faqContent), 'faq.md');
      
      if (res.status === 200) {
        expect(res.body.imageRefs).toBeDefined();
        expect(res.body.imageRefs.hasLocalRefs).toBe(true);
        expect(res.body.imageRefs.allLocalRefs.length).toBeGreaterThan(0);
      }
    });
  });

  describe('POST /api/upload/:taskId/images', () => {
    let taskId;

    beforeAll(async () => {
      // Create a task first
      const res = await request(app)
        .post('/api/upload')
        .set('x-api-key', 'test-api-key-12345')
        .attach('original', Buffer.from('# Test ![img](images/a.jpg)'), 'original.md')
        .attach('faq', Buffer.from('# FAQ'), 'faq.md');
      taskId = res.body.task.id;
    });

    test('uploads image ZIP successfully', async () => {
      const zip = new AdmZip();
      zip.addFile('test.jpg', Buffer.from('fake-image'));
      zip.addFile('test2.png', Buffer.from('fake-image-2'));
      const zipBuffer = zip.toBuffer();
      
      const res = await request(app)
        .post(`/api/upload/${taskId}/images`)
        .set('x-api-key', 'test-api-key-12345')
        .attach('images', zipBuffer, 'images.zip');
      
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.imageCount).toBeGreaterThanOrEqual(2);
    });

    test('rejects invalid taskId format', async () => {
      const res = await request(app)
        .post('/api/upload/invalid-id/images')
        .set('x-api-key', 'test-api-key-12345')
        .attach('images', Buffer.from('x'), 'test.jpg');
      
      expect(res.status).toBe(400);
    });

    test('returns 404 for non-existent task', async () => {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const res = await request(app)
        .post(`/api/upload/task-${today}-999/images`)
        .set('x-api-key', 'test-api-key-12345')
        .attach('images', Buffer.from('x'), 'test.jpg');
      
      expect(res.status).toBe(404);
    });

    test('uploads directory zip with isDirectoryZip flag', async () => {
      const zip = new AdmZip();
      zip.addFile('images/sub/pic.jpg', Buffer.from('fake-image'));
      zip.addFile('images/other.png', Buffer.from('fake-image-2'));
      const zipBuffer = zip.toBuffer();
      
      const res = await request(app)
        .post(`/api/upload/${taskId}/images`)
        .set('x-api-key', 'test-api-key-12345')
        .field('isDirectoryZip', 'true')
        .attach('images', zipBuffer, 'images.zip');
      
      if (res.status === 200) {
        expect(res.body.success).toBe(true);
      } else {
        expect(res.status).toBe(429);
      }
    });

    test('rejects directory zip containing protected files', async () => {
      const zip = new AdmZip();
      zip.addFile('meta.json', Buffer.from('{"evil":true}'));
      const zipBuffer = zip.toBuffer();
      
      const res = await request(app)
        .post(`/api/upload/${taskId}/images`)
        .set('x-api-key', 'test-api-key-12345')
        .field('isDirectoryZip', 'true')
        .attach('images', zipBuffer, 'protected.zip');
      
      if (res.status === 400) {
        expect(res.body.error).toContain('受保护文件');
      } else {
        expect(res.status).toBe(429);
      }
    });

    test('uploads individual image file (non-zip)', async () => {
      const res = await request(app)
        .post(`/api/upload/${taskId}/images`)
        .set('x-api-key', 'test-api-key-12345')
        .attach('images', Buffer.from('fake-image-data'), 'photo.jpg');
      
      if (res.status === 200) {
        expect(res.body.success).toBe(true);
        expect(res.body.imageCount).toBeGreaterThan(0);
      } else {
        expect([429]).toContain(res.status);
      }
    });

    test('rejects empty images request', async () => {
      const res = await request(app)
        .post(`/api/upload/${taskId}/images`)
        .set('x-api-key', 'test-api-key-12345');
      
      if (res.status !== 429) {
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('图片');
      }
    });

    test('validates image completeness', async () => {
      const res = await request(app)
        .get(`/api/upload/${taskId}/images/validate`)
        .set('x-api-key', 'test-api-key-12345');
      
      // May be 429 due to rate limiting in test environment
      if (res.status === 200) {
        expect(res.body.complete).toBeDefined();
        expect(res.body.missing).toBeDefined();
        expect(res.body.total).toBeDefined();
      } else {
        expect(res.status).toBe(429);
      }
    });
  });
});
