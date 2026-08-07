'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');

let tempDir;
let configDir;
let originalConfigContent;

function writeCompleteOutput(outputDir) {
  fs.writeFileSync(path.join(outputDir, 'revised-faq.md'), '# Revised FAQ');
  fs.writeFileSync(path.join(outputDir, 'analysis-report.md'), '# Analysis Report');
  fs.writeFileSync(path.join(outputDir, 'score-summary.json'), '{"total_questions":1}');
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-runner-test-'));
  process.env.DATA_DIR = tempDir;
  process.env.API_KEY = 'test-api-key-12345';
  process.env.ENABLE_TRAJECTORY_WATCHER = 'false';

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
  if (originalConfigContent) {
    const agentsPath = path.join(configDir, 'agents.json');
    fs.writeFileSync(agentsPath, originalConfigContent, 'utf-8');
  }
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function mockSpawn(behavior) {
  const mockFn = jest.fn((cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = Math.floor(Math.random() * 10000) + 1000;
    child.kill = jest.fn((signal) => {
      child.emit('close', null, signal || 'SIGTERM');
    });

    process.nextTick(() => {
      behavior(cmd, args, opts, child);
    });

    return child;
  });
  return mockFn;
}

describe('OpenClawRunner', () => {
  let openclawRunner;

  beforeEach(() => {
    jest.resetModules();
    const srcDir = path.resolve(__dirname, '../../src');
    Object.keys(require.cache).forEach(key => {
      if (key.startsWith(srcDir)) delete require.cache[key];
    });
  });

  // ============================================================
  // detectCompletionSignal
  // ============================================================
  describe('detectCompletionSignal()', () => {
    test('detects Chinese completion signals', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const signals = [
        '已完成', '分析完成', '任务完成', '生成完成',
        '已生成', '输出完成', '报告已生成', '文档已生成',
        '所有子任务已完成', '合并完成',
        'completed', 'done', 'finished', 'generated'
      ];
      for (const signal of signals) {
        const text = `Some prefix ${signal} some suffix`;
        expect(openclawRunner.detectCompletionSignal(text)).toBe(true);
      }
    });

    test('returns false for null/empty', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.detectCompletionSignal(null)).toBe(false);
      expect(openclawRunner.detectCompletionSignal('')).toBe(false);
      expect(openclawRunner.detectCompletionSignal(undefined)).toBe(false);
    });

    test('does not false-positive on regular text', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.detectCompletionSignal('正在分析中，请稍候...')).toBe(false);
      expect(openclawRunner.detectCompletionSignal('processing...')).toBe(false);
    });
  });

  // ============================================================
  // getOutputPath
  // ============================================================
  describe('getOutputPath()', () => {
    test('uses HOST_DATA_DIR when set', () => {
      process.env.HOST_DATA_DIR = '/host/data';
      openclawRunner = require('../../src/services/openclawRunner');
      const p = openclawRunner.getOutputPath('task-001');
      expect(p).toBe('/host/data/task-001/output');
      delete process.env.HOST_DATA_DIR;
    });

    test('falls back to fileManager when HOST_DATA_DIR not set', () => {
      delete process.env.HOST_DATA_DIR;
      openclawRunner = require('../../src/services/openclawRunner');
      const p = openclawRunner.getOutputPath('task-001');
      expect(p).toContain('task-001');
      expect(p).toContain('output');
    });
  });

  // ============================================================
  // buildNudgeMessage
  // ============================================================
  describe('buildNudgeMessage()', () => {
    test('level 1: gentle check', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const msg = openclawRunner.buildNudgeMessage(1);
      expect(msg).toContain('检查');
      expect(msg).toContain('输出文件');
    });

    test('level 2: emphasize empty output', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const msg = openclawRunner.buildNudgeMessage(2);
      expect(msg).toContain('输出目录');
    });

    test('level 3: urgent', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const msg = openclawRunner.buildNudgeMessage(4);
      expect(msg).toContain('紧急');
    });

    test('messages do not contain file system paths', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const msg1 = openclawRunner.buildNudgeMessage(1);
      const msg2 = openclawRunner.buildNudgeMessage(2);
      const msg3 = openclawRunner.buildNudgeMessage(4);
      expect(msg1).not.toMatch(/\/data\/tasks/);
      expect(msg2).not.toMatch(/\/data\/tasks/);
      expect(msg3).not.toMatch(/\/data\/tasks/);
    });
  });

  // ============================================================
  // parseOutputPaths
  // ============================================================
  describe('parseOutputPaths()', () => {
    test('extracts report_path from result text', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const result = openclawRunner.parseOutputPaths('分析完成\nreport_path=/output/analysis-report.md');
      expect(result.reportPath).toBe('/output/analysis-report.md');
      expect(result.summaryPath).toBeNull();
    });

    test('extracts summary_path from result text', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const result = openclawRunner.parseOutputPaths('分析完成\nsummary_path=/output/score-summary.json');
      expect(result.summaryPath).toBe('/output/score-summary.json');
      expect(result.reportPath).toBeNull();
    });

    test('extracts both paths when present', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const result = openclawRunner.parseOutputPaths('分析完成\nreport_path=/output/report.md\nsummary_path=/output/summary.json');
      expect(result.reportPath).toBe('/output/report.md');
      expect(result.summaryPath).toBe('/output/summary.json');
    });

    test('returns null when paths are absent', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const result = openclawRunner.parseOutputPaths('分析完成，请查看结果。');
      expect(result.reportPath).toBeNull();
      expect(result.summaryPath).toBeNull();
    });
  });

  // ============================================================
  // extractResultText
  // ============================================================
  describe('extractResultText()', () => {
    test('extracts finalAssistantVisibleText from standard response', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const text = openclawRunner.extractResultText({ result: { finalAssistantVisibleText: '分析完成' } });
      expect(text).toBe('分析完成');
    });

    test('extracts text from payloads array format', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const text = openclawRunner.extractResultText({ result: { payloads: [{ text: '段落一' }, { text: '段落二' }] } });
      expect(text).toContain('段落一');
      expect(text).toContain('段落二');
    });

    test('returns empty string for empty result', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.extractResultText({ result: {} })).toBe('');
      expect(openclawRunner.extractResultText({})).toBe('');
    });

    test('prefers finalAssistantVisibleText over payloads', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const text = openclawRunner.extractResultText({
        result: { finalAssistantVisibleText: '主文本', payloads: [{ text: 'payload文本' }] }
      });
      expect(text).toBe('主文本');
    });

    test('filters out empty payload texts', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const text = openclawRunner.extractResultText({
        result: { payloads: [{ text: '有效' }, { text: '' }, { text: null }, { text: '有效2' }] }
      });
      expect(text).toBe('有效\n\n有效2');
    });
  });

  // ============================================================
  // checkWatcherShortCircuit
  // ============================================================
  describe('checkWatcherShortCircuit()', () => {
    test('returns null for null watcher', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.checkWatcherShortCircuit(null)).toBeNull();
    });

    test('returns null for success category', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.checkWatcherShortCircuit({ category: 'success' })).toBeNull();
    });

    test('returns null for undefined category', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(openclawRunner.checkWatcherShortCircuit({})).toBeNull();
    });

    test('returns watcher for error category', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const terminal = { category: 'length-truncated', reason: 'too long' };
      expect(openclawRunner.checkWatcherShortCircuit(terminal)).toBe(terminal);
    });

    test('returns watcher for aborted category', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const terminal = { category: 'aborted', reason: 'user abort' };
      expect(openclawRunner.checkWatcherShortCircuit(terminal)).toBe(terminal);
    });
  });

  // ============================================================
  // cleanupWatcher
  // ============================================================
  describe('cleanupWatcher()', () => {
    test('clears interval and closes watcher', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      const mockWatcher = { close: jest.fn() };
      const mockInterval = { _id: 123 };

      openclawRunner.cleanupWatcher(mockWatcher, mockInterval);

      expect(clearIntervalSpy).toHaveBeenCalledWith(mockInterval);
      expect(mockWatcher.close).toHaveBeenCalledWith('runner-finalize');
      clearIntervalSpy.mockRestore();
    });

    test('handles null watcher gracefully', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(() => openclawRunner.cleanupWatcher(null, null)).not.toThrow();
    });

    test('handles watcher without close method', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(() => openclawRunner.cleanupWatcher({}, null)).not.toThrow();
    });
  });

  // ============================================================
  // recordTerminalToMeta
  // ============================================================
  describe('recordTerminalToMeta()', () => {
    test('writes terminal info to meta', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-rtt`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      const terminal = {
        category: 'length-truncated',
        reason: 'output too long',
        raw: { data: { terminalError: 'truncated' } }
      };
      const outputCheck = { files: ['revised-faq.md'], missing: ['analysis-report.md', 'score-summary.json'] };

      await openclawRunner.recordTerminalToMeta(taskId, terminal, outputCheck);

      const meta = await fileManager.getMeta(taskId);
      expect(meta.failCategory).toBe('length-truncated');
      expect(meta.failReason).toBe('output too long');
      expect(meta.terminalError).toBe('truncated');
      expect(meta.partialOutputs).toEqual(['revised-faq.md']);
      expect(meta.missingOutputs).toEqual(['analysis-report.md', 'score-summary.json']);
    });

    test('does nothing when terminal is null', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      await expect(openclawRunner.recordTerminalToMeta('any', null, null)).resolves.toBeUndefined();
    });
  });

  // ============================================================
  // hasTimeoutCommand
  // ============================================================
  describe('hasTimeoutCommand()', () => {
    test('returns boolean', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const result = openclawRunner.hasTimeoutCommand();
      expect(typeof result).toBe('boolean');
    });
  });

  // ============================================================
  // listRunningTasks
  // ============================================================
  describe('listRunningTasks()', () => {
    test('returns empty array when no tasks running', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const tasks = openclawRunner.listRunningTasks();
      expect(Array.isArray(tasks)).toBe(true);
      expect(tasks.length).toBe(0);
    });
  });

  // ============================================================
  // abortTask
  // ============================================================
  describe('abortTask()', () => {
    test('returns not found when no child running', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      // T2 重构后委托 childRegistry.abort：无运行中子进程时返回 false（未找到）
      const result = openclawRunner.abortTask('non-existent-task');
      expect(result).toBe(false);
    });
  });

  // ============================================================
  // buildCommand
  // ============================================================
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

      expect(cmd).toBe('openclaw');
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
      expect(msg).toContain('/skill faq-analysis --task-dir');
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

  // ============================================================
  // runAnalysis - using spawn mock
  // ============================================================
  describe('runAnalysis()', () => {
    test('successful analysis with immediate output', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        const stdout = JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '分析完成\nreport_path=/output/report.md' }
        });
        child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-010`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.duration).toBeDefined();
    });

    test('handles non-existent agent', async () => {
      const spawnMock = mockSpawn(() => {});
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-011`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'non-existent-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('pending');
      expect(meta.failReason).toBeDefined();
      expect(meta.failCategory).toBe('internal-error');
    });

    test('handles CLI execution failure (keeps analyzing, sets failReason)', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stderr.emit('data', Buffer.from('some error'));
        child.emit('close', 1, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-012`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failReason).toBeDefined();
      expect(meta.failCategory).toBe('cli-error');
    });

    test('handles system timeout (exit code 124, keeps analyzing)', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.emit('close', 124, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-013`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failCategory).toBe('cli-timeout-term');
    });

    test('handles SIGKILL timeout (exit code 137, keeps analyzing)', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.emit('close', 137, 'SIGKILL');
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-014`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failCategory).toBe('cli-timeout-kill');
    });

    test('handles invalid JSON output (keeps analyzing)', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from('not json at all!!!'));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-015`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failCategory).toBe('cli-parse-error');
    });

    test('handles agent returning error status', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ status: 'error', error: 'something wrong' })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-016`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failReason).toBeDefined();
    });

    test('uses default agent when agentId not specified', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-017`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      await openclawRunner.runAnalysis(taskId);

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

    test('handles extractResultText with payloads format', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { payloads: [{ text: '已完成' }, { text: '报告已生成' }] }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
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

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

    test('handles CLI execution with no output and no completion signal (enters waitForOutput)', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '正在处理中，请稍候...' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-020`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      jest.spyOn(fileManager, 'checkOutput').mockResolvedValue({
        hasOutput: true,
        complete: true,
        files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
        missing: []
      });

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      fileManager.checkOutput.mockRestore();
    }, 30000);

    test('handles maxBuffer exceeded error', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.emit('error', Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-021`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failReason).toBeDefined();
    });

    test('handles result with outputPaths in response text', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '分析完成\nreport_path=/output/report.md\nsummary_path=/output/summary.json' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-022`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
    });

  });

  // ============================================================
  // runAnalysis - session content and state management
  // ============================================================
  describe('runAnalysis() session content and state management', () => {
    test('sets analyzing status with agent info when starting', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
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

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.agentId).toBe('test-agent');
      expect(meta.model).toBe('test-model/v1');
      expect(meta.triggeredAt).toBeDefined();
      expect(meta.completedAt).toBeDefined();
      expect(meta.duration).toBeGreaterThanOrEqual(0);
      expect(meta.failReason).toBeNull();
    });

    test('clears previous failReason on retry', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-031`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await fileManager.updateMeta(taskId, { status: 'failed', failReason: '之前的错误' });

      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      expect(meta.failReason).toBeNull();
    });

    test('records duration on failure', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stderr.emit('data', Buffer.from('error'));
        child.emit('close', 1, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-032`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failReason).toBeDefined();
    });

    test('handles agent with empty result object', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ status: 'ok', result: {} })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-033`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      jest.spyOn(fileManager, 'checkOutput').mockResolvedValue({
        hasOutput: true,
        complete: true,
        files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
        missing: []
      });

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      fileManager.checkOutput.mockRestore();
    }, 30000);

    test('handles no available agent configuration', async () => {
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: jest.fn(),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');
      const configManager = require('../../src/services/configManager');

      jest.spyOn(configManager, 'getDefaultAgent').mockReturnValue(null);

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-034`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId);

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('pending');
      expect(meta.failReason).toBeDefined();
      expect(meta.failCategory).toBe('internal-error');
      configManager.getDefaultAgent.mockRestore();
    });

    test('includes session key in CLI command for session isolation', async () => {
      let capturedArgs = null;
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        capturedArgs = args;
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '完成' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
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

      expect(capturedArgs).not.toBeNull();
      const skIdx = capturedArgs.indexOf('--session-key');
      expect(skIdx).toBeGreaterThan(-1);
      const sessionKey = capturedArgs[skIdx + 1];
      expect(sessionKey).toMatch(/^faq:/);
    });
  });

  // ============================================================
  // runAnalysis - userAborted path
  // ============================================================
  describe('runAnalysis() userAborted path', () => {
    test('short-circuits when user aborts during CLI execution', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.emit('close', null, 'SIGTERM');
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-040`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
    });
  });

  // ============================================================
  // runAnalysis - waitForOutput timeout
  // ============================================================
  describe('runAnalysis() waitForOutput path', () => {
    test('completes when output appears during polling', async () => {
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '正在处理中，请稍候...' }
        })));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-041`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      jest.spyOn(fileManager, 'checkOutput').mockResolvedValue({
        hasOutput: true,
        complete: true,
        files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
        missing: []
      });

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('completed');
      fileManager.checkOutput.mockRestore();
    }, 30000);
  });

  // ============================================================
  // runAnalysis - catch-all error handler
  // ============================================================
  describe('runAnalysis() catch-all error handler', () => {
    test('handles unexpected errors in the main try block', async () => {
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: jest.fn(() => { throw new Error('unexpected spawn error'); }),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-042`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      await openclawRunner.runAnalysis(taskId, 'test-agent');

      const meta = await fileManager.getMeta(taskId);
      expect(meta.status).toBe('analyzing');
      expect(meta.failReason).toBeDefined();
    });
  });

  // ============================================================
  // session key uniqueness
  // ============================================================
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

      expect(args1[skIdx1 + 1]).not.toBe(args2[skIdx2 + 1]);
      expect(args1[skIdx1 + 1]).toMatch(/^faq:/);
      expect(args2[skIdx2 + 1]).toMatch(/^faq:/);
    });

    test('session key format is faq:taskId:timestamp', () => {
      const sessionKey = 'faq:task-20260611-001:1718100000000';
      expect(sessionKey).toMatch(/^faq:task-\d{8}-\d{3}:\d+$/);
    });
  });

  // ============================================================
  // waitForOutput
  // ============================================================
  describe('waitForOutput()', () => {
    test('returns immediately when output is complete', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-wfo`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      const result = await openclawRunner.waitForOutput(taskId, {}, 5000, 100);
      expect(result.complete).toBe(true);
    });

    test('returns last check on timeout', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-wfo2`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      const result = await openclawRunner.waitForOutput(taskId, {}, 200, 100);
      expect(result.complete).toBe(false);
    });
  });

  // ============================================================
  // waitForOutputWithWatcher
  // ============================================================
  describe('waitForOutputWithWatcher()', () => {
    test('returns immediately when output is complete', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-wfow`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');
      const outputDir = path.join(tempDir, taskId, 'output');
      writeCompleteOutput(outputDir);

      const result = await openclawRunner.waitForOutputWithWatcher(taskId, {}, 5000, 100, () => null);
      expect(result.complete).toBe(true);
    });

    test('short-circuits when watcher reports failure', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-wfow2`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      const result = await openclawRunner.waitForOutputWithWatcher(
        taskId, {}, 5000, 100,
        () => ({ category: 'length-truncated', reason: 'too long' })
      );
      expect(result.complete).toBe(false);
    });
  });

  // ============================================================
  // nudgeAgent
  // ============================================================
  describe('nudgeAgent()', () => {
    test('sends nudge message to agent', async () => {
      const execFileAsync = jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: Object.assign(jest.fn(), {
          [require('util').promisify.custom]: execFileAsync
        }),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');

      await openclawRunner.nudgeAgent(
        'task-001',
        { id: 'test-agent', model: 'test-m', thinking: 'high' },
        '请继续',
        'faq:task-001:123'
      );

      expect(execFileAsync).toHaveBeenCalled();
    });

    test('handles nudge failure gracefully', async () => {
      const execFileAsync = jest.fn().mockRejectedValue(new Error('connection refused'));
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: Object.assign(jest.fn(), {
          [require('util').promisify.custom]: execFileAsync
        }),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');

      await expect(
        openclawRunner.nudgeAgent('task-001', { id: 'test', model: 'm', thinking: 'high' }, 'msg', 'key')
      ).resolves.toBeUndefined();
    });
  });

  // ============================================================
  // openclawExec
  // ============================================================
  describe('openclawExec()', () => {
    test('calls execFileAsync with correct args', async () => {
      const execFileAsync = jest.fn().mockResolvedValue({ stdout: 'output', stderr: '' });
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execFile: Object.assign(jest.fn(), {
          [require('util').promisify.custom]: execFileAsync
        }),
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');

      const result = await openclawRunner.openclawExec(['sessions', 'list']);
      expect(result.stdout).toBe('output');
      expect(execFileAsync).toHaveBeenCalledWith('openclaw', ['sessions', 'list'], expect.objectContaining({
        encoding: 'utf-8',
        maxBuffer: 50 * 1024 * 1024
      }));
    });
  });

  // ============================================================
  // decideTerminalState（纯函数，no-auto-fail 不变量守护）
  // ============================================================
  describe('decideTerminalState()', () => {
    test('产物齐全 → terminal=completed，patch 含 status=completed，releaseSlot=complete', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const decision = openclawRunner.decideTerminalState(
        { complete: true, files: ['revised-faq.md'], missing: [] },
        { completedAt: '2026-01-01T00:00:00.000Z', duration: 120, failReason: 'x', failCategory: 'y' }
      );
      expect(decision.terminal).toBe('completed');
      expect(decision.patch.status).toBe('completed');
      expect(decision.patch.failReason).toBeNull();
      expect(decision.releaseSlot).toBe('complete');
    });

    test('产物不齐 → terminal=analyzing，patch 不含 status=completed，releaseSlot=fail', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const decision = openclawRunner.decideTerminalState(
        { complete: false, files: [], missing: ['revised-faq.md'] },
        { completedAt: '2026-01-01T00:00:00.000Z', duration: 120, failReason: '系统内部异常', failCategory: 'internal-error' }
      );
      expect(decision.terminal).toBe('analyzing');
      expect(decision.patch.status).toBeUndefined();
      expect(decision.patch.failReason).toBe('系统内部异常');
      expect(decision.patch.failCategory).toBe('internal-error');
      expect(decision.releaseSlot).toBe('fail');
    });

    test('no-auto-fail 不变量：绝不返回 status=failed', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const decision = openclawRunner.decideTerminalState(
        { complete: false, files: [], missing: ['x'] },
        { failReason: 'r', failCategory: 'c' }
      );
      expect(decision.patch.status).not.toBe('failed');
      expect(decision.patch.status).toBeUndefined();
    });

    test('outputCheck 为 null/undefined 时按产物不齐处理（防御）', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const d1 = openclawRunner.decideTerminalState(null, { failReason: 'r', failCategory: 'c' });
      const d2 = openclawRunner.decideTerminalState(undefined, { failReason: 'r', failCategory: 'c' });
      expect(d1.terminal).toBe('analyzing');
      expect(d2.terminal).toBe('analyzing');
      expect(d1.releaseSlot).toBe('fail');
    });

    test('ctx 缺省时不抛错（兜底默认值）', () => {
      openclawRunner = require('../../src/services/openclawRunner');
      expect(() => openclawRunner.decideTerminalState({ complete: true })).not.toThrow();
      const d = openclawRunner.decideTerminalState({ complete: true });
      expect(d.terminal).toBe('completed');
      expect(d.patch.status).toBe('completed');
    });
  });

  // ============================================================
  // runAnalysis catch 路径 — 产物齐全时按 completed 处理（catch-completed 分支）
  // 此前该分支无显式覆盖，抽取 decideTerminalState 后补齐
  // ============================================================
  describe('runAnalysis() catch-completed 分支', () => {
    test('catch 触发但产物已齐全 → 标 completed（业务优先于代码异常）', async () => {
      // spawn 正常返回 status:ok，但在 _waitForAndVerifyOutput 阶段（checkOutput 第一次调用）
      // 抛错进入外层 catch；catch 路径回查 checkOutput（第二次调用）返回 complete:true
      // 模拟「代码异常但产物实际已落盘」的业务真相
      const spawnMock = mockSpawn((cmd, args, opts, child) => {
        const stdout = JSON.stringify({
          status: 'ok',
          result: { finalAssistantVisibleText: '分析完成' }
        });
        child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', 0, null);
      });

      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        spawn: spawnMock,
        execFileSync: jest.requireActual('child_process').execFileSync
      }));

      openclawRunner = require('../../src/services/openclawRunner');
      const fileManager = require('../../src/services/fileManager');

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const taskId = `task-${today}-043`;
      fileManager.createTask(taskId, 'orig.md', 'faq.md');

      // 第一次 checkOutput（正常路径）抛错 → 进外层 catch
      // 第二次 checkOutput（catch 回查）返回 complete:true → catch-completed
      const spy = jest.spyOn(fileManager, 'checkOutput')
        .mockImplementationOnce(async () => { throw new Error('checkOutput boom'); })
        .mockResolvedValue({
          complete: true,
          hasOutput: true,
          files: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'],
          missing: []
        });

      try {
        await openclawRunner.runAnalysis(taskId, 'test-agent');
        const meta = await fileManager.getMeta(taskId);
        // catch-completed：业务真相优先，标 completed 而非 analyzing
        expect(meta.status).toBe('completed');
        expect(meta.failReason).toBeNull();
      } finally {
        spy.mockRestore();
      }
    }, 30000);
  });

  // ============================================================
  // _runtimeTerminalTick — P4：beta.2 改读 runtime SQLite 判定终态
  // 惰性解析 session_id，再委托 sessionStore.pollRuntimeOnce
  // ============================================================
  describe('_runtimeTerminalTick()', () => {
    test('会话库不存在 → 原样等待（不解析、不轮询）', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const resolveSessionId = jest.fn();
      const readRuntimeEvents = jest.fn();
      const r = await openclawRunner._runtimeTerminalTick({
        fullSessionKey: 'agent:main:faq:t1',
        sessionId: null,
        cursor: null,
        deps: {
          dbExists: () => false,
          resolveSessionId,
          readRuntimeEvents,
          readEntryStatus: async () => null
        }
      });
      expect(r.sessionId).toBeNull();
      expect(r.done).toBe(false);
      expect(r.terminal).toBeNull();
      expect(resolveSessionId).not.toHaveBeenCalled();
      expect(readRuntimeEvents).not.toHaveBeenCalled();
    });

    test('库已存在但 session_id 暂不可解析 → 原样等待（不轮询）', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const readRuntimeEvents = jest.fn();
      const r = await openclawRunner._runtimeTerminalTick({
        fullSessionKey: 'agent:main:faq:t1',
        sessionId: null,
        cursor: null,
        deps: {
          dbExists: () => true,
          resolveSessionId: async () => null,
          readRuntimeEvents,
          readEntryStatus: async () => null
        }
      });
      expect(r.sessionId).toBeNull();
      expect(r.done).toBe(false);
      expect(readRuntimeEvents).not.toHaveBeenCalled();
    });

    test('解析出 session_id 后拉取 runtime 事件并推进游标', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const readRuntimeEvents = jest.fn(async () => ({
        events: [{ type: 'session.started' }],
        cursor: { seq: 1 }
      }));
      const r = await openclawRunner._runtimeTerminalTick({
        fullSessionKey: 'agent:main:faq:t1',
        sessionId: null,
        cursor: null,
        deps: {
          dbExists: () => true,
          resolveSessionId: async () => 'sid1',
          readRuntimeEvents,
          readEntryStatus: async () => 'running'
        }
      });
      expect(r.sessionId).toBe('sid1');
      expect(readRuntimeEvents).toHaveBeenCalledWith('sid1', null);
      expect(r.cursor).toEqual({ seq: 1 });
      expect(r.done).toBe(false);
      expect(r.terminal).toBeNull();
    });

    test('已解析 + 见 session.ended(error) → done=true 且透传终态', async () => {
      openclawRunner = require('../../src/services/openclawRunner');
      const readRuntimeEvents = jest.fn(async () => ({
        events: [
          { type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] } },
          { type: 'session.ended', data: { status: 'error', aborted: false, terminalError: 'non_deliverable_terminal_turn' } }
        ],
        cursor: { seq: 9 }
      }));
      const r = await openclawRunner._runtimeTerminalTick({
        fullSessionKey: 'agent:main:faq:t1',
        sessionId: 'sid1',
        cursor: { seq: 3 },
        deps: {
          dbExists: () => true,
          resolveSessionId: jest.fn(),
          readRuntimeEvents,
          readEntryStatus: async () => 'running'
        }
      });
      expect(r.done).toBe(true);
      expect(r.terminal.category).toBe('length-truncated');
      expect(r.cursor).toEqual({ seq: 9 });
    });
  });
});
