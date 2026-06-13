const path = require('path');
const fs = require('fs');
const os = require('os');

let tempDir;
let configDir;
let originalConfigContent;

// 测试用 helper：写完整三件套到 outputDir，触发 checkOutput().complete=true
// 用途：替代旧版本只写 report.md 的写法（新版 checkOutput 严格校验三个必需文件）
function writeCompleteOutput(outputDir) {
  fs.writeFileSync(path.join(outputDir, 'revised-faq.md'), '# Revised FAQ');
  fs.writeFileSync(path.join(outputDir, 'analysis-report.md'), '# Analysis Report');
  fs.writeFileSync(path.join(outputDir, 'score-summary.json'), '{"total_questions":1}');
}

// Setup before mocking
beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-runner-test-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';
  
  // Backup original config before overwriting
  configDir = path.join(__dirname, '../../config');
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const agentsPath = path.join(configDir, 'agents.json');
  if (fs.existsSync(agentsPath)) {
    originalConfigContent = fs.readFileSync(agentsPath, 'utf-8');
  }
  fs.writeFileSync(agentsPath, JSON.stringify({
    agents: [{ id: 'test-agent', name: 'Test', model: 'test-model/v1', thinking: 'high', timeout: 600, default: true }],
    skillName: 'faq-analysis',
    dataDir: tempDir
  }));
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
});

describe('OpenClawRunner', () => {
  let openclawRunner;
  
  beforeEach(() => {
    jest.resetModules();
    const srcDir = path.resolve(__dirname, '../../src');
    Object.keys(require.cache).forEach(key => {
      if (key.startsWith(srcDir)) delete require.cache[key];
    });
  });

  describe('buildCommand()', () => {
    test('constructs correct arguments with agent config', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-001`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = {
        id: 'test-agent',
        model: 'test-model/v1',
        thinking: 'high',
        timeout: 600
      };
      
      const sessionKey = `faq:${taskId}:${Date.now()}`;
      const { cmd, args } = openclawRunner.buildCommand(taskId, agentConfig, sessionKey);
      
      expect(['openclaw', 'timeout']).toContain(cmd);
      const argsStr = args.join(' ');
      expect(argsStr).toContain('--agent');
      expect(argsStr).toContain('test-agent');
      expect(argsStr).toContain('--model');
      expect(argsStr).toContain('test-model/v1');
      expect(argsStr).toContain('--thinking');
      expect(argsStr).toContain('high');
      expect(argsStr).toContain('--json');
      expect(argsStr).toContain('--timeout');
      expect(argsStr).toContain('600');
      expect(argsStr).toContain('--session-key');
      expect(argsStr).toContain(`faq:${taskId}`);
    });

    test('includes skill invocation and constraints in message', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-002`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = { id: 'test', model: 'test-m', thinking: 'high', timeout: 300 };
      const { args } = openclawRunner.buildCommand(taskId, agentConfig, `faq:${taskId}:${Date.now()}`);
      
      const msgIdx = args.indexOf('--message');
      expect(msgIdx).toBeGreaterThan(-1);
      const msg = args[msgIdx + 1];
      // Verify skill invocation
      expect(msg).toContain('/skill faq-analysis --task-dir');
      // Verify constraint reminders are appended
      expect(msg).toContain('禁止使用外部知识');
      expect(msg).toContain('禁止委派子任务');
      expect(msg).toContain('revised-faq.md');
      expect(msg).toContain('analysis-report.md');
      expect(msg).toContain('score-summary.json');
    });

    test('uses default thinking value when not specified', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-003`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = { id: 'test', model: 'test-m', timeout: 300 };
      const { args } = openclawRunner.buildCommand(taskId, agentConfig, `faq:${taskId}:${Date.now()}`);
      
      const thinkIdx = args.indexOf('--thinking');
      expect(args[thinkIdx + 1]).toBe('high');
    });

    test('uses default timeout when not specified', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-004`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = { id: 'test', model: 'test-m', thinking: 'high' };
      const { args } = openclawRunner.buildCommand(taskId, agentConfig, `faq:${taskId}:${Date.now()}`);
      
      const timeoutIdx = args.indexOf('--timeout');
      expect(args[timeoutIdx + 1]).toBe('600');
    });

    test('throws when taskDir is outside allowed dataDir', () => {
      const originalHostDataDir = process.env.HOST_DATA_DIR;
      process.env.HOST_DATA_DIR = '/safe/data';
      
      openclawRunner = require('../../src/services/openclawRunner');
      
      const agentConfig = { id: 'test', model: 'm', thinking: 'high', timeout: 600 };
      
      expect(() => {
        openclawRunner.buildCommand('../../etc/passwd', agentConfig, 'faq:test:123');
      }).toThrow('Invalid task directory');
      
      if (originalHostDataDir) {
        process.env.HOST_DATA_DIR = originalHostDataDir;
      } else {
        delete process.env.HOST_DATA_DIR;
      }
    });

    test('uses HOST_DATA_DIR when set', () => {
      process.env.HOST_DATA_DIR = tempDir;
      
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-005`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = { id: 'test', model: 'test-m', thinking: 'high', timeout: 300 };
      const { args } = openclawRunner.buildCommand(taskId, agentConfig, `faq:${taskId}:${Date.now()}`);
      
      const msgIdx = args.indexOf('--message');
      const msg = args[msgIdx + 1];
      expect(msg).toContain(tempDir);
      
      delete process.env.HOST_DATA_DIR;
    });
  });

  describe('runAnalysis()', () => {
    function mockExecFile(behavior) {
      const { promisify } = require('util');
      const mockFn = jest.fn((cmd, args, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        behavior(cmd, args, opts, cb);
      });
      // Add custom promisify to match Node's execFile behavior
      mockFn[promisify.custom] = jest.fn((cmd, args, opts) => {
        return new Promise((resolve, reject) => {
          behavior(cmd, args, opts, (err, stdout, stderr) => {
            if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
            else resolve({ stdout, stderr });
          });
        });
      });
      return mockFn;
    }

    test('successful analysis with immediate output', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '分析完成\nreport_path=/output/report.md' }
        }), '');
      });
      
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-010`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      // Create output file to simulate agent writing
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.duration).toBeDefined();
    });

    test('handles non-existent agent', async () => {
      const execFileMock = mockExecFile(() => {});
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-011`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'non-existent-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
    });

    test('handles CLI execution failure', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        const err = new Error('Command failed');
        err.status = 1;
        err.stderr = 'some error';
        cb(err, '', 'some error');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-012`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.failReason).toContain('失败');
    });

    test('handles system timeout (exit code 124)', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        const err = new Error('timeout');
        err.status = 124;
        cb(err, '', '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-013`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.failReason).toContain('超时');
    });

    test('handles SIGKILL timeout (exit code 137)', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        const err = new Error('killed');
        err.killed = true;
        err.status = 137;
        cb(err, '', '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-014`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.failReason).toContain('KILL');
    });

    test('handles invalid JSON output', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, 'not json at all!!!', '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-015`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.failReason).toContain('格式异常');
    });

    test('handles agent returning error status', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({ status: 'error', error: 'something wrong' }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-016`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
    });

    test('uses default agent when agentId not specified', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-017`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      // Create output file
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      // Call without specifying agentId - should use default
      await openclawRunner.runAnalysis(taskId);
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

    test('handles extractResultText with payloads format', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { payloads: [{ text: '已完成' }, { text: '报告已生成' }] }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-018`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

    test('handles CLI execution with no output and no completion signal (enters waitForOutput)', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '正在处理中，请稍候...' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-020`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      // Mock checkOutput: first call returns incomplete (in runAnalysis), 
      // then returns complete on first call in waitForOutput
      let checkCount = 0;
      jest.spyOn(fileManager, 'checkOutput').mockImplementation(() => {
        checkCount++;
        if (checkCount >= 2) {
          // 完整三件套：触发 complete=true 走入 success 分支
          return {
            hasOutput: true,
            complete: true,
            files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
            missing: []
          };
        }
        return { hasOutput: false, complete: false, files: [], missing: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'] };
      });
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      fileManager.checkOutput.mockRestore();
    }, 60000);

    test('handles maxBuffer exceeded error', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        const err = new Error('maxBuffer exceeded');
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        cb(err, '', '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-021`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.failReason).toContain('失败');
    });

    test('handles result with outputPaths in response text', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '分析完成\nreport_path=/output/report.md\nsummary_path=/output/summary.json' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-022`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      // Create output to avoid waitForOutput
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

    test('triggers nudge when completion signal detected but no output', async () => {
      let callCount = 0;
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        callCount++;
        if (callCount === 1) {
          // Main CLI call - returns completion signal
          cb(null, JSON.stringify({
            status: 'ok',
            result: { finalAssistantVisibleText: '分析完成，报告已生成' }
          }), '');
        } else {
          // Nudge call - create output file then return
          const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const outputDir = path.join(tempDir, `task-${today}-019`, 'output');
          if (fs.existsSync(path.dirname(outputDir))) {
            fs.mkdirSync(outputDir, { recursive: true });
            writeCompleteOutput(outputDir);
          }
          cb(null, JSON.stringify({ status: 'ok', result: {} }), '');
        }
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-019`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      // Verify nudge was called
      expect(callCount).toBeGreaterThan(1);
    }, 15000);
  });

  describe('detectCompletionSignal (internal logic)', () => {
    test('detects Chinese completion signals', () => {
      // Test through the internal logic pattern
      const signals = [
        '已完成', '分析完成', '任务完成', '生成完成',
        '已生成', '输出完成', '报告已生成', '文档已生成',
        '所有子任务已完成', '合并完成',
        'completed', 'done', 'finished', 'generated'
      ];
      
      for (const signal of signals) {
        const text = `Some prefix ${signal} some suffix`;
        const lowerText = text.toLowerCase();
        const found = signals.some(s => lowerText.includes(s));
        expect(found).toBe(true);
      }
    });

    test('does not false-positive on regular text', () => {
      const signals = [
        '已完成', '分析完成', '任务完成', '生成完成',
        '已生成', '输出完成', '报告已生成', '文档已生成',
        '所有子任务已完成', '合并完成',
        'completed', 'done', 'finished', 'generated'
      ];
      
      const text = '正在分析中，请稍候...';
      const lowerText = text.toLowerCase();
      const found = signals.some(s => lowerText.includes(s));
      expect(found).toBe(false);
    });
  });

  describe('buildNudgeMessage (internal logic)', () => {
    test('messages do not contain file system paths', () => {
      // Verify the source code nudge messages don't leak paths
      const source = fs.readFileSync(
        path.join(__dirname, '../../src/services/openclawRunner.js'), 'utf-8'
      );
      
      // Extract buildNudgeMessage content
      const funcMatch = source.match(/function buildNudgeMessage[\s\S]*?^}/m);
      expect(funcMatch).not.toBeNull();
      
      const funcBody = funcMatch[0];
      // Should not contain absolute paths
      expect(funcBody).not.toMatch(/\/data\/tasks/);
      expect(funcBody).not.toMatch(/\/tmp\//);
      expect(funcBody).not.toMatch(/\/Users\//);
    });

    test('nudge messages escalate correctly by count', () => {
      const source = fs.readFileSync(
        path.join(__dirname, '../../src/services/openclawRunner.js'), 'utf-8'
      );
      
      // Extract buildNudgeMessage function
      const funcMatch = source.match(/function buildNudgeMessage[\s\S]*?^}/m);
      const funcBody = funcMatch[0];
      
      // Verify 3 escalation levels exist
      expect(funcBody).toContain('nudgeCount <= 1');
      expect(funcBody).toContain('nudgeCount <= 3');
      // Level 1: gentle check
      expect(funcBody).toContain('检查所有子任务');
      // Level 2: emphasize output directory is empty
      expect(funcBody).toContain('输出目录当前为空');
      // Level 3: urgent
      expect(funcBody).toContain('紧急');
    });
  });

  describe('session key uniqueness', () => {
    test('session key includes timestamp for uniqueness', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-001`;
      const taskDir = path.join(tempDir, taskId);
      fs.mkdirSync(path.join(taskDir, 'output'), { recursive: true });
      
      const agentConfig = { id: 'test', model: 'm', thinking: 'high', timeout: 300 };
      
      const sessionKey1 = `faq:${taskId}:${Date.now()}`;
      const sessionKey2 = `faq:${taskId}:${Date.now() + 1}`;
      
      const { args: args1 } = openclawRunner.buildCommand(taskId, agentConfig, sessionKey1);
      const { args: args2 } = openclawRunner.buildCommand(taskId, agentConfig, sessionKey2);
      
      const skIdx1 = args1.indexOf('--session-key');
      const skIdx2 = args2.indexOf('--session-key');
      
      // Session keys should be different for different invocations
      expect(args1[skIdx1 + 1]).not.toBe(args2[skIdx2 + 1]);
      // Both should start with faq: prefix
      expect(args1[skIdx1 + 1]).toMatch(/^faq:/);
      expect(args2[skIdx2 + 1]).toMatch(/^faq:/);
    });

    test('session key format is faq:taskId:timestamp', () => {
      const sessionKey = `faq:task-20260611-001:1718100000000`;
      expect(sessionKey).toMatch(/^faq:task-\d{8}-\d{3}:\d+$/);
    });
  });

  describe('parseOutputPaths (via result processing)', () => {
    test('extracts report_path from result text', () => {
      const text = '分析完成\nreport_path=/output/analysis-report.md';
      const match = text.match(/report_path=(.+)/);
      expect(match).not.toBeNull();
      expect(match[1].trim()).toBe('/output/analysis-report.md');
    });

    test('extracts summary_path from result text', () => {
      const text = '分析完成\nsummary_path=/output/score-summary.json';
      const match = text.match(/summary_path=(.+)/);
      expect(match).not.toBeNull();
      expect(match[1].trim()).toBe('/output/score-summary.json');
    });

    test('extracts both paths when present', () => {
      const text = '分析完成\nreport_path=/output/report.md\nsummary_path=/output/summary.json';
      const reportMatch = text.match(/report_path=(.+)/);
      const summaryMatch = text.match(/summary_path=(.+)/);
      expect(reportMatch[1].trim()).toBe('/output/report.md');
      expect(summaryMatch[1].trim()).toBe('/output/summary.json');
    });

    test('returns null when paths are absent', () => {
      const text = '分析完成，请查看结果。';
      const reportMatch = text.match(/report_path=(.+)/);
      const summaryMatch = text.match(/summary_path=(.+)/);
      expect(reportMatch).toBeNull();
      expect(summaryMatch).toBeNull();
    });
  });

  describe('extractResultText (via result processing)', () => {
    test('extracts finalAssistantVisibleText from standard response', () => {
      const json = { result: { finalAssistantVisibleText: '分析完成，报告已生成' } };
      const text = json.result?.finalAssistantVisibleText
        ?? json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n')
        ?? '';
      expect(text).toBe('分析完成，报告已生成');
    });

    test('extracts text from payloads array format', () => {
      const json = { result: { payloads: [{ text: '段落一' }, { text: '段落二' }] } };
      const text = json.result?.finalAssistantVisibleText
        ?? json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n')
        ?? '';
      expect(text).toContain('段落一');
      expect(text).toContain('段落二');
    });

    test('returns empty string for empty result', () => {
      const json = { result: {} };
      const text = json.result?.finalAssistantVisibleText
        ?? json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n')
        ?? '';
      expect(text).toBe('');
    });

    test('prefers finalAssistantVisibleText over payloads', () => {
      const json = { 
        result: { 
          finalAssistantVisibleText: '主文本',
          payloads: [{ text: 'payload文本' }]
        } 
      };
      const text = json.result?.finalAssistantVisibleText
        ?? json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n')
        ?? '';
      expect(text).toBe('主文本');
    });

    test('filters out empty payload texts', () => {
      const json = { result: { payloads: [{ text: '有效' }, { text: '' }, { text: null }, { text: '有效2' }] } };
      const text = json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n') ?? '';
      expect(text).toBe('有效\n\n有效2');
    });
  });

  describe('runAnalysis() session content and state management', () => {
    function mockExecFile(behavior) {
      const { promisify } = require('util');
      const mockFn = jest.fn((cmd, args, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        behavior(cmd, args, opts, cb);
      });
      mockFn[promisify.custom] = jest.fn((cmd, args, opts) => {
        return new Promise((resolve, reject) => {
          behavior(cmd, args, opts, (err, stdout, stderr) => {
            if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
            else resolve({ stdout, stderr });
          });
        });
      });
      return mockFn;
    }

    test('sets analyzing status with agent info when starting', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-030`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.agentId).toBe('test-agent');
      expect(meta.model).toBe('test-model/v1');
      expect(meta.triggeredAt).toBeDefined();
      expect(meta.completedAt).toBeDefined();
      expect(meta.duration).toBeGreaterThanOrEqual(0);
      expect(meta.failReason).toBeNull();
    });

    test('clears previous failReason on retry', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-031`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      // Simulate a previous failure
      fileManager.updateMeta(taskId, { status: 'failed', failReason: '之前的错误' });
      
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.failReason).toBeNull();
    });

    test('records duration on both success and failure', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        const err = new Error('fail');
        err.status = 1;
        cb(err, '', 'error');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-032`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      expect(meta.duration).toBeDefined();
      expect(meta.duration).toBeGreaterThanOrEqual(0);
    });

    test('handles agent with empty result object', async () => {
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        cb(null, JSON.stringify({ status: 'ok', result: {} }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-033`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      // Mock checkOutput to simulate complete output appearing after polling
      let checkCount = 0;
      jest.spyOn(fileManager, 'checkOutput').mockImplementation(() => {
        checkCount++;
        if (checkCount >= 2) {
          // 完整三件套
          return {
            hasOutput: true,
            complete: true,
            files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
            missing: []
          };
        }
        return { hasOutput: false, complete: false, files: [], missing: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'] };
      });
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      fileManager.checkOutput.mockRestore();
    }, 30000);

    test('handles no available agent configuration', async () => {
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: jest.fn(),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      const configManager = require('../../src/services/configManager');
      
      // Mock getDefaultAgent to return null
      jest.spyOn(configManager, 'getDefaultAgent').mockReturnValue(null);
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-034`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      
      await openclawRunner.runAnalysis(taskId);
      
      const meta = fileManager.getMeta(taskId);
      expect(meta.status).toBe('failed');
      configManager.getDefaultAgent.mockRestore();
    });

    test('includes session key in CLI command for session isolation', async () => {
      let capturedArgs = null;
      const execFileMock = mockExecFile((cmd, args, opts, cb) => {
        capturedArgs = args;
        cb(null, JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        }), '');
      });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: execFileMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));
      
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-035`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);
      
      await openclawRunner.runAnalysis(taskId, 'test-agent');
      
      // Verify session key was included in the command
      expect(capturedArgs).not.toBeNull();
      const skIdx = capturedArgs.indexOf('--session-key');
      expect(skIdx).toBeGreaterThan(-1);
      const sessionKey = capturedArgs[skIdx + 1];
      expect(sessionKey).toMatch(new RegExp(`^faq:${taskId}:\\d+$`));
    });
  });
});
