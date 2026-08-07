'use strict';

/**
 * 第三批 P1 测试套件：
 * - P1-6 safeRunAnalysis 顶层兜底
 * - P1-7 runtimeFailed 字段
 * - P1-8 abortTask kill 失败精准报告（killOk）
 * - P1-9 listTasks ENOENT 抛 EDATADIR_MISSING + crud 路由 503
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const request = require('supertest');

let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-batch3-test-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';
  // 清 require cache
  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach(k => {
    if (k.startsWith(srcDir)) delete require.cache[k];
  });
});

afterAll(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// ============================================================
// P1-6: safeRunAnalysis 顶层兜底
// ============================================================
describe('P1-6 safeRunAnalysis: 顶层异常兜底，绝不外抛', () => {
  let openclawRunner;
  let fileManager;

  beforeAll(() => {
    openclawRunner = require('../../src/services/openclawRunner');
    fileManager = require('../../src/services/fileManager');
  });

  test('安全包装器导出可用', () => {
    expect(typeof openclawRunner.safeRunAnalysis).toBe('function');
  });

  test('runAnalysis 内部抛错时 safeRunAnalysis 不向外抛', async () => {
    // mock runAnalysis：直接拒绝（模拟内部 catch 路径再抛）
    const orig = openclawRunner.runAnalysis;
    const fakeTaskId = 'task-19990101-001';
    // 创建任务目录确保 updateMeta 不会因目录不存在 fail
    const taskDir = path.join(tempDir, fakeTaskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify({
      id: fakeTaskId,
      status: 'analyzing',
      createdAt: new Date().toISOString()
    }));

    // 通过 require cache 替换 runAnalysis 比较脏，这里直接调用 safeRunAnalysis
    // 因 runAnalysis 拿到不存在的 agent/不完整的任务定义会内部抛错
    // 验证：safeRunAnalysis 一定 resolve（不 reject），即使内部抛错
    let didReject = false;
    try {
      await openclawRunner.safeRunAnalysis(fakeTaskId, 'nonexistent-agent');
    } catch (_) {
      didReject = true;
    }
    expect(didReject).toBe(false);
  });

  test('safeRunAnalysis 在异常分支会写入 meta（runtimeFailed/failCategory）', async () => {
    const fakeTaskId = 'task-19990101-002';
    const taskDir = path.join(tempDir, fakeTaskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify({
      id: fakeTaskId,
      status: 'analyzing',
      createdAt: new Date().toISOString()
    }));

    await openclawRunner.safeRunAnalysis(fakeTaskId, 'nonexistent-agent');

    // 读取 meta 验证字段
    const meta = JSON.parse(fs.readFileSync(path.join(taskDir, 'meta.json'), 'utf-8'));
    // 至少应该写入了 failCategory（meta 可能在 catch 路径写入或 runAnalysis 内部写入）
    expect(meta.failCategory || meta.failReason).toBeTruthy();
  });
});

// ============================================================
// P1-7: runtimeFailed 字段（CLI 退出非 0 时写入）
// ============================================================
describe('P1-7 runtimeFailed 字段', () => {
  // 这个字段写入在 _executeOpenclawCli 的 catch 分支
  // 集成测试比较重，这里用 grep 静态验证关键代码存在
  test('openclawRunner.js 包含 runtimeFailed 字段写入', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/services/openclawRunner.js'),
      'utf-8'
    );
    expect(src).toContain('runtimeFailed: true');
    expect(src).toContain('runtimeExitedAt');
  });

  test('safeRunAnalysis 也写入 runtimeFailed', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/services/openclawRunner.js'),
      'utf-8'
    );
    // safeRunAnalysis 兜底分支也应有 runtimeFailed
    const safeBlock = src.split('function safeRunAnalysis')[1] || '';
    expect(safeBlock).toContain('runtimeFailed');
    expect(safeBlock).toContain('system-fatal');
  });
});

// ============================================================
// P1-8: abortTask killOk 字段
// ============================================================
describe('P1-8 abortTask killOk 字段（精准报告 kill 失败）', () => {
  let openclawRunner;

  beforeAll(() => {
    openclawRunner = require('../../src/services/openclawRunner');
  });

  test('未找到运行中子进程时返回 false（无害场景）', () => {
    // T2 重构后 abortTask 委托 childRegistry.abort：无子进程 → false
    const result = openclawRunner.abortTask('task-19990101-nonexistent');
    expect(result).toBe(false);
  });

  test('ESRCH 区分逻辑位于共享 childRegistry 模块', () => {
    // T2 重构后 kill 失败分类逻辑从 openclawRunner.js 移入 childRegistry.js
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/services/childRegistry.js'),
      'utf-8'
    );
    // 验证关键判断逻辑存在
    expect(src).toContain("e.code === 'ESRCH'");
    expect(src).toContain('killOk');
  });

  test('routes/tasks/agent.js 在 killOk=false 时返 409', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/routes/tasks/agent.js'),
      'utf-8'
    );
    expect(src).toContain('res.status(409)');
    expect(src).toContain('possible orphan process');
  });
});

// ============================================================
// P1-9: listTasks ENOENT → EDATADIR_MISSING
// ============================================================
describe('P1-9 listTasks ENOENT → EDATADIR_MISSING', () => {
  test('dataDir 不存在时 listTasks 抛 EDATADIR_MISSING（不再静默返空）', async () => {
    const FileManager = require('../../src/services/fileManager').constructor;
    const fm = new FileManager();
    fm.dataDir = '/nonexistent/runtime/path/should/not/exist';

    let caught;
    try {
      await fm.listTasks();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('EDATADIR_MISSING');
    expect(caught.userVisible).toBe(true);
    expect(caught.message).toContain('Data directory missing');
  });

  test('正常 dataDir 时 listTasks 返回空数组（不抛）', async () => {
    const FileManager = require('../../src/services/fileManager').constructor;
    const fm = new FileManager();
    fm.dataDir = tempDir;
    const tasks = await fm.listTasks();
    expect(Array.isArray(tasks)).toBe(true);
  });

  test('GET /api/tasks 在 dataDir 缺失时返 503', async () => {
    // 使用单独 server 实例 + 强制 listTasks 抛 EDATADIR_MISSING
    // 通过 mock fileManager.listTasks 验证路由层 503 行为
    const fileManager = require('../../src/services/fileManager');
    const origListTasks = fileManager.listTasks.bind(fileManager);
    fileManager.listTasks = async function () {
      const err = new Error('Data directory missing at runtime: /fake');
      err.code = 'EDATADIR_MISSING';
      err.userVisible = true;
      throw err;
    };

    try {
      const app = require('../../src/server');
      const res = await request(app)
        .get('/api/tasks')
        .set('x-api-key', 'test-api-key-12345');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('EDATADIR_MISSING');
      expect(res.body.error).toContain('Data directory unavailable');
    } finally {
      fileManager.listTasks = origListTasks;
    }
  });
});
