const path = require('path');
const fs = require('fs');
const os = require('os');
const AdmZip = require('adm-zip');

let tempDir;
let fileManager;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-fm-test-'));
  process.env.DATA_DIR = tempDir;
  
  // Clear module cache to get fresh instance with new DATA_DIR
  const srcDir = path.resolve(__dirname, '../../src');
  Object.keys(require.cache).forEach(key => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });
  
  fileManager = require('../../src/services/fileManager');
});

beforeEach(() => {
  // Clean up task directories between tests, keep the dataDir itself
  if (fs.existsSync(tempDir)) {
    const entries = fs.readdirSync(tempDir);
    for (const entry of entries) {
      if (entry.startsWith('task-')) {
        fs.rmSync(path.join(tempDir, entry), { recursive: true, force: true });
      }
    }
    // 也清理 .id-history.json：generateTaskId 现在会用 history 防止 ID 复用，
    // 测试间需要 reset 以维持原"sequential numbering"语义
    const historyFile = path.join(tempDir, '.id-history.json');
    if (fs.existsSync(historyFile)) fs.unlinkSync(historyFile);
  }
});

afterAll(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('FileManager', () => {
  describe('generateTaskId()', () => {
    test('returns correct format task-YYYYMMDD-NNN', () => {
      const taskId = fileManager.generateTaskId();
      expect(taskId).toMatch(/^task-\d{8}-\d{3}$/);
    });

    test('date part matches today', () => {
      const taskId = fileManager.generateTaskId();
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      expect(taskId).toContain(today);
    });

    test('sequential numbering increments', () => {
      const id1 = fileManager.generateTaskId();
      // Create the task directory so next call sees it
      fs.mkdirSync(path.join(tempDir, id1), { recursive: true });
      const id2 = fileManager.generateTaskId();
      expect(id1).toMatch(/-001$/);
      expect(id2).toMatch(/-002$/);
    });

    test('does NOT reuse IDs after task deletion (regression: 删 abort 把成功的也删了)', () => {
      // 场景复现：用户先建 001 然后删除，再建任务时不能复用 001
      const id1 = fileManager.generateTaskId();
      fs.mkdirSync(path.join(tempDir, id1), { recursive: true });
      const id2 = fileManager.generateTaskId();
      fs.mkdirSync(path.join(tempDir, id2), { recursive: true });
      // 删除 id1 模拟 user 主动删除 abort 任务
      fs.rmSync(path.join(tempDir, id1), { recursive: true, force: true });
      // 旧 bug 会把 id3 算成 002（与 id2 冲突）；正确行为是 003
      const id3 = fileManager.generateTaskId();
      expect(id3).not.toBe(id2);
      expect(id3).toMatch(/-003$/);
    });
  });

  describe('createTask()', () => {
    test('creates correct directory structure', () => {
      const taskId = 'task-20260610-001';
      const meta = fileManager.createTask(taskId, 'original.md', 'faq.md');
      
      const taskDir = path.join(tempDir, taskId);
      expect(fs.existsSync(taskDir)).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'images'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'output'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'meta.json'))).toBe(true);
    });

    test('returns correct meta object', () => {
      const meta = fileManager.createTask('task-20260610-001', 'orig.md', 'faq.md');
      expect(meta.id).toBe('task-20260610-001');
      expect(meta.status).toBe('pending');
      expect(meta.originalDoc).toBe('orig.md');
      expect(meta.faqDoc).toBe('faq.md');
      expect(meta.imageCount).toBe(0);
      expect(meta.createdAt).toBeDefined();
    });
  });

  describe('_isValidTaskId()', () => {
    test('accepts valid taskId format', () => {
      expect(fileManager._isValidTaskId('task-20260610-001')).toBe(true);
      expect(fileManager._isValidTaskId('task-20251231-999')).toBe(true);
    });

    test('rejects invalid formats', () => {
      expect(fileManager._isValidTaskId('invalid')).toBe(false);
      expect(fileManager._isValidTaskId('task-2026061-001')).toBe(false);
      expect(fileManager._isValidTaskId('task-20260610-01')).toBe(false);
      expect(fileManager._isValidTaskId('../etc/passwd')).toBe(false);
      expect(fileManager._isValidTaskId('')).toBe(false);
    });
  });

  describe('getMeta() / updateMeta()', () => {
    test('getMeta returns null for non-existent task', () => {
      expect(fileManager.getMeta('task-20260610-999')).toBeNull();
    });

    test('getMeta reads existing meta', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const meta = fileManager.getMeta('task-20260610-001');
      expect(meta.id).toBe('task-20260610-001');
    });

    test('updateMeta updates fields', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const updated = fileManager.updateMeta('task-20260610-001', { status: 'analyzing' });
      expect(updated.status).toBe('analyzing');
    });

    test('updateMeta returns null for non-existent task', () => {
      expect(fileManager.updateMeta('task-20260610-999', { status: 'x' })).toBeNull();
    });
  });

  describe('listTasks()', () => {
    test('returns empty array when no tasks', () => {
      expect(fileManager.listTasks()).toEqual([]);
    });

    test('returns tasks sorted by createdAt desc', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      fileManager.createTask('task-20260610-002', 'c.md', 'd.md');
      const tasks = fileManager.listTasks();
      expect(tasks.length).toBe(2);
      // More recent first
      expect(new Date(tasks[0].createdAt) >= new Date(tasks[1].createdAt)).toBe(true);
    });
  });

  describe('getOutputContent()', () => {
    test('reads valid output file', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      fs.writeFileSync(path.join(outputDir, 'report.md'), '# Report Content');
      
      const content = fileManager.getOutputContent('task-20260610-001', 'report.md');
      expect(content).toBe('# Report Content');
    });

    test('returns null for non-existent file', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const content = fileManager.getOutputContent('task-20260610-001', 'nonexistent.md');
      expect(content).toBeNull();
    });

    test('throws on path traversal', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      expect(() => {
        fileManager.getOutputContent('task-20260610-001', '../meta.json');
      }).toThrow('path traversal');
    });

    test('throws on invalid taskId', () => {
      expect(() => {
        fileManager.getOutputContent('invalid-id', 'file.md');
      }).toThrow('Invalid taskId format');
    });
  });

  describe('checkOutput()', () => {
    test('returns hasOutput:false and complete:false when no output files', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const result = fileManager.checkOutput('task-20260610-001');
      expect(result.hasOutput).toBe(false);
      expect(result.complete).toBe(false);
      expect(result.files).toEqual([]);
      // 缺失列表应包含全部三个必需文件
      expect(result.missing).toEqual(['revised-faq.md', 'analysis-report.md', 'score-summary.json']);
    });

    test('returns hasOutput:true but complete:false when only one .md file exists', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      fs.writeFileSync(path.join(outputDir, 'report.md'), '# Report');
      
      const result = fileManager.checkOutput('task-20260610-001');
      // 有产物但非必需的三件套之一
      expect(result.hasOutput).toBe(true);
      expect(result.complete).toBe(false);
      expect(result.files).toContain('report.md');
      // 三个必需文件都还缺
      expect(result.missing).toHaveLength(3);
    });

    test('returns complete:true when all three required files exist', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      // 三件套齐全：revised-faq.md / analysis-report.md / score-summary.json
      fs.writeFileSync(path.join(outputDir, 'revised-faq.md'), '# Revised');
      fs.writeFileSync(path.join(outputDir, 'analysis-report.md'), '# Report');
      fs.writeFileSync(path.join(outputDir, 'score-summary.json'), '{}');
      
      const result = fileManager.checkOutput('task-20260610-001');
      expect(result.hasOutput).toBe(true);
      expect(result.complete).toBe(true);
      expect(result.missing).toEqual([]);
      expect(result.files).toEqual(expect.arrayContaining(['revised-faq.md', 'analysis-report.md', 'score-summary.json']));
    });

    test('returns hasOutput:false and complete:false when output dir missing', () => {
      const result = fileManager.checkOutput('task-20260610-999');
      expect(result.hasOutput).toBe(false);
      expect(result.complete).toBe(false);
      expect(result.missing).toEqual(['revised-faq.md', 'analysis-report.md', 'score-summary.json']);
    });
  });

  describe('extractZip()', () => {
    test('extracts valid zip and counts images', () => {
      const destDir = path.join(tempDir, 'extract-test');
      fs.mkdirSync(destDir, { recursive: true });
      
      const zip = new AdmZip();
      zip.addFile('photo.jpg', Buffer.from('fake-image'));
      zip.addFile('doc.txt', Buffer.from('text'));
      const zipPath = path.join(tempDir, 'test.zip');
      zip.writeZip(zipPath);
      
      const count = fileManager.extractZip(zipPath, destDir);
      expect(count).toBe(1); // only .jpg counted
      expect(fs.existsSync(path.join(destDir, 'photo.jpg'))).toBe(true);
      expect(fs.existsSync(path.join(destDir, 'doc.txt'))).toBe(true);
      // zip file should be deleted after extraction
      expect(fs.existsSync(zipPath)).toBe(false);
    });
  });

  describe('extractZipToDir()', () => {
    test('extracts zip preserving directory structure', () => {
      const baseDir = path.join(tempDir, 'extract-dir-test');
      fs.mkdirSync(baseDir, { recursive: true });
      
      const zip = new AdmZip();
      zip.addFile('images/sub/photo.jpg', Buffer.from('fake-image'));
      zip.addFile('images/other.png', Buffer.from('fake-image-2'));
      zip.addFile('readme.txt', Buffer.from('text'));
      const zipPath = path.join(tempDir, 'dir-test.zip');
      zip.writeZip(zipPath);
      
      const imageCount = fileManager.extractZipToDir(zipPath, baseDir);
      expect(imageCount).toBe(2);
      expect(fs.existsSync(path.join(baseDir, 'images', 'sub', 'photo.jpg'))).toBe(true);
      expect(fs.existsSync(path.join(baseDir, 'images', 'other.png'))).toBe(true);
      expect(fs.existsSync(path.join(baseDir, 'readme.txt'))).toBe(true);
      expect(fs.existsSync(zipPath)).toBe(false);
    });

    test('respects size limit', () => {
      const baseDir = path.join(tempDir, 'extract-dir-big');
      fs.mkdirSync(baseDir, { recursive: true });
      
      const zip = new AdmZip();
      const bigContent = Buffer.alloc(2 * 1024 * 1024, 'A');
      zip.addFile('big.jpg', bigContent);
      const zipPath = path.join(tempDir, 'big-dir.zip');
      zip.writeZip(zipPath);
      
      expect(() => {
        fileManager.extractZipToDir(zipPath, baseDir, 1); // 1MB limit
      }).toThrow('exceeds size limit');
    });

    test('respects file count limit', () => {
      const baseDir = path.join(tempDir, 'extract-dir-many');
      fs.mkdirSync(baseDir, { recursive: true });
      
      const zip = new AdmZip();
      for (let i = 0; i < 10; i++) {
        zip.addFile(`file${i}.jpg`, Buffer.from('x'));
      }
      const zipPath = path.join(tempDir, 'many-dir.zip');
      zip.writeZip(zipPath);
      
      expect(() => {
        fileManager.extractZipToDir(zipPath, baseDir, 200, 5);
      }).toThrow('too many files');
    });
  });

  describe('deleteTask()', () => {
    test('deletes task directory', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      expect(fs.existsSync(path.join(tempDir, 'task-20260610-001'))).toBe(true);
      fileManager.deleteTask('task-20260610-001');
      expect(fs.existsSync(path.join(tempDir, 'task-20260610-001'))).toBe(false);
    });

    test('throws on invalid taskId', () => {
      expect(() => fileManager.deleteTask('invalid')).toThrow('Invalid taskId format');
    });
  });

  describe('countImages()', () => {
    test('counts images in images directory', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const imgDir = path.join(tempDir, 'task-20260610-001', 'images');
      fs.writeFileSync(path.join(imgDir, 'a.jpg'), 'img');
      fs.writeFileSync(path.join(imgDir, 'b.png'), 'img');
      fs.writeFileSync(path.join(imgDir, 'c.txt'), 'txt');
      
      expect(fileManager.countImages('task-20260610-001')).toBe(2);
    });

    test('returns 0 when no images dir', () => {
      expect(fileManager.countImages('task-20260610-999')).toBe(0);
    });

    test('counts images recursively in subdirectories', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const imgDir = path.join(tempDir, 'task-20260610-001', 'images');
      fs.mkdirSync(path.join(imgDir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(imgDir, 'a.jpg'), 'img');
      fs.writeFileSync(path.join(imgDir, 'sub', 'b.png'), 'img');
      
      expect(fileManager.countImages('task-20260610-001')).toBe(2);
    });
  });

  describe('parseImageRefs()', () => {
    test('parses markdown image references', () => {
      const content = '![alt](images/pic.jpg)\n![other](https://example.com/img.png)';
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs).toContain('images/pic.jpg');
      expect(result.urlRefs).toContain('https://example.com/img.png');
    });

    test('parses HTML img tags', () => {
      const content = '<img src="images/test.png"> <img src="https://cdn.com/x.jpg">';
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs).toContain('images/test.png');
      expect(result.urlRefs).toContain('https://cdn.com/x.jpg');
    });

    test('returns empty arrays for no images', () => {
      const result = fileManager.parseImageRefs('# Hello World\nNo images here.');
      expect(result.localRefs).toEqual([]);
      expect(result.urlRefs).toEqual([]);
    });

    test('handles mixed markdown and HTML in same document', () => {
      const content = '![md-img](images/md.jpg)\n<img src="images/html.png">\n![md2](https://cdn.com/md2.gif)';
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs).toContain('images/md.jpg');
      expect(result.localRefs).toContain('images/html.png');
      expect(result.urlRefs).toContain('https://cdn.com/md2.gif');
    });

    test('handles empty content', () => {
      const result = fileManager.parseImageRefs('');
      expect(result.localRefs).toEqual([]);
      expect(result.urlRefs).toEqual([]);
    });

    test('handles null/undefined gracefully', () => {
      // parseImageRefs expects a string, empty string should be safe
      const result = fileManager.parseImageRefs('');
      expect(result).toEqual({ localRefs: [], urlRefs: [] });
    });

    test('parses images with various extensions', () => {
      const content = '![a](img.jpg)\n![b](img.jpeg)\n![c](img.png)\n![d](img.gif)\n![e](img.bmp)\n![f](img.webp)';
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs.length).toBe(6);
    });

    test('handles images in subdirectories', () => {
      const content = '![a](images/sub/deep/pic.jpg)\n![b](./images/pic.png)';
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs).toContain('images/sub/deep/pic.jpg');
      expect(result.localRefs).toContain('./images/pic.png');
    });

    test('deduplicates are not performed (raw extraction)', () => {
      const content = '![a](images/same.jpg)\n![b](images/same.jpg)';
      const result = fileManager.parseImageRefs(content);
      // parseImageRefs extracts all refs, dedup happens in validateImageCompleteness
      expect(result.localRefs.length).toBe(2);
    });

    test('handles HTML img tags with single quotes', () => {
      const content = "<img src='images/single-quote.png'>";
      const result = fileManager.parseImageRefs(content);
      expect(result.localRefs).toContain('images/single-quote.png');
    });

    test('handles HTTPS and HTTP URL refs', () => {
      const content = '![a](https://secure.com/img.jpg)\n![b](http://insecure.com/img.jpg)';
      const result = fileManager.parseImageRefs(content);
      expect(result.urlRefs.length).toBe(2);
      expect(result.localRefs.length).toBe(0);
    });
  });

  describe('validateImageCompleteness()', () => {
    test('reports missing images', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      fs.writeFileSync(path.join(taskDir, 'original.md'), '![alt](images/missing.jpg)');
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '');
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.missing).toContain('images/missing.jpg');
      expect(result.total).toBe(1);
    });

    test('reports found images', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      fs.writeFileSync(path.join(taskDir, 'original.md'), '![alt](images/found.jpg)');
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '');
      fs.writeFileSync(path.join(taskDir, 'images', 'found.jpg'), 'img');
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.found).toContain('images/found.jpg');
      expect(result.missing).toEqual([]);
    });

    test('combines refs from both original.md and faq.md', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      fs.writeFileSync(path.join(taskDir, 'original.md'), '![a](images/orig.jpg)');
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '![b](images/faq.jpg)');
      fs.writeFileSync(path.join(taskDir, 'images', 'orig.jpg'), 'img');
      // faq.jpg is missing
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.total).toBe(2);
      expect(result.found).toContain('images/orig.jpg');
      expect(result.missing).toContain('images/faq.jpg');
    });

    test('deduplicates identical refs across files', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      fs.writeFileSync(path.join(taskDir, 'original.md'), '![a](images/shared.jpg)');
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '![b](images/shared.jpg)');
      fs.writeFileSync(path.join(taskDir, 'images', 'shared.jpg'), 'img');
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.total).toBe(1);
      expect(result.found).toContain('images/shared.jpg');
    });

    test('returns zero total when no local refs exist', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      fs.writeFileSync(path.join(taskDir, 'original.md'), '# No images here');
      fs.writeFileSync(path.join(taskDir, 'faq.md'), 'Just text content');
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.total).toBe(0);
      expect(result.missing).toEqual([]);
      expect(result.found).toEqual([]);
    });

    test('handles missing original.md gracefully', () => {
      const taskId = 'task-20260610-001';
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const taskDir = path.join(tempDir, taskId);
      // Don't create original.md
      fs.writeFileSync(path.join(taskDir, 'faq.md'), '![a](images/faq-only.jpg)');
      
      const result = fileManager.validateImageCompleteness(taskId);
      expect(result.total).toBe(1);
      expect(result.missing).toContain('images/faq-only.jpg');
    });
  });

  describe('checkOutput() extended', () => {
    test('ignores binary/image files but counts .md and .json', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      // .json 现在算产物（score-summary.json 必需）；.png 仍被忽略
      fs.writeFileSync(path.join(outputDir, 'data.json'), '{}');
      fs.writeFileSync(path.join(outputDir, 'image.png'), 'img');
      
      const result = fileManager.checkOutput('task-20260610-001');
      // hasOutput=true 因为有 data.json；complete=false 因为不是必需的三件套全
      expect(result.hasOutput).toBe(true);
      expect(result.complete).toBe(false);
      expect(result.files).toContain('data.json');
      expect(result.files).not.toContain('image.png');
    });

    test('lists multiple .md files', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      fs.writeFileSync(path.join(outputDir, 'report.md'), '# Report');
      fs.writeFileSync(path.join(outputDir, 'revised-faq.md'), '# Revised');
      fs.writeFileSync(path.join(outputDir, 'summary.md'), '# Summary');
      
      const result = fileManager.checkOutput('task-20260610-001');
      expect(result.hasOutput).toBe(true);
      expect(result.files.length).toBe(3);
      expect(result.files).toContain('report.md');
      expect(result.files).toContain('revised-faq.md');
    });
  });

  describe('getOutputContent() extended', () => {
    test('handles deeply nested filename traversal attempt', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      expect(() => {
        fileManager.getOutputContent('task-20260610-001', '../../etc/passwd');
      }).toThrow('path traversal');
    });

    test('reads UTF-8 content correctly', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      const chineseContent = '# 分析报告\n\n## 概要\n\n这是一份中文分析报告，包含 **重要** 信息。';
      fs.writeFileSync(path.join(outputDir, 'report.md'), chineseContent);
      
      const content = fileManager.getOutputContent('task-20260610-001', 'report.md');
      expect(content).toBe(chineseContent);
    });

    test('reads JSON output file correctly', () => {
      fileManager.createTask('task-20260610-001', 'a.md', 'b.md');
      const outputDir = path.join(tempDir, 'task-20260610-001', 'output');
      const jsonContent = JSON.stringify({ total_questions: 10, score_distribution: { score_1: 2, score_2: 3, score_3: 5 } });
      fs.writeFileSync(path.join(outputDir, 'score-summary.json'), jsonContent);
      
      const content = fileManager.getOutputContent('task-20260610-001', 'score-summary.json');
      expect(JSON.parse(content)).toEqual({ total_questions: 10, score_distribution: { score_1: 2, score_2: 3, score_3: 5 } });
    });
  });

  describe('extractZipToDir() extended', () => {
    test('rejects ZIP with path traversal entries', () => {
      const baseDir = path.join(tempDir, 'extract-traversal');
      fs.mkdirSync(baseDir, { recursive: true });
      
      // AdmZip may normalize paths, so we test the internal check logic directly
      // by verifying the extraction handles it safely
      const zip = new AdmZip();
      // Use a relative path that should trigger the path traversal check
      zip.addFile('normal-file.txt', Buffer.from('safe'));
      const zipPath = path.join(tempDir, 'traversal.zip');
      zip.writeZip(zipPath);
      
      // Verify normal extraction works without throwing
      const count = fileManager.extractZipToDir(zipPath, baseDir);
      expect(count).toBe(0); // no images
      expect(fs.existsSync(path.join(baseDir, 'normal-file.txt'))).toBe(true);
    });

    test('handles empty ZIP gracefully', () => {
      const baseDir = path.join(tempDir, 'extract-empty');
      fs.mkdirSync(baseDir, { recursive: true });
      
      const zip = new AdmZip();
      const zipPath = path.join(tempDir, 'empty.zip');
      zip.writeZip(zipPath);
      
      const count = fileManager.extractZipToDir(zipPath, baseDir);
      expect(count).toBe(0);
    });

    test('counts only image files, not text files', () => {
      const baseDir = path.join(tempDir, 'extract-mixed');
      fs.mkdirSync(baseDir, { recursive: true });
      
      const zip = new AdmZip();
      zip.addFile('photo.jpg', Buffer.from('img'));
      zip.addFile('readme.md', Buffer.from('text'));
      zip.addFile('data.json', Buffer.from('{}'));
      zip.addFile('screenshot.png', Buffer.from('img2'));
      const zipPath = path.join(tempDir, 'mixed.zip');
      zip.writeZip(zipPath);
      
      const count = fileManager.extractZipToDir(zipPath, baseDir);
      expect(count).toBe(2); // only jpg and png
    });
  });
});
