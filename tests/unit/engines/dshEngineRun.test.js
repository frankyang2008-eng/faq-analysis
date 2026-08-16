'use strict';
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis',
  getAgent: () => ({ id: 'dsh-agent', engine: 'dsh', model: 'deepseek-v4-flash', thinking: 'high', timeout: 60 })
}));

let mockOutputComplete = true;
const metaStore = {};
jest.mock('../../../src/services/fileManager', () => ({
  dataDir: '/app/data/tasks',
  getMeta: jest.fn(async (id) => metaStore[id]),
  updateMeta: jest.fn(async (id, patch) => { metaStore[id] = { ...metaStore[id], ...patch }; }),
  checkOutput: jest.fn(async () => ({ complete: mockOutputComplete, files: ['a', 'b', 'c'] })),
  getTaskDir: (id) => `/tmp/${id}`
}));

// 可控 childRegistry：镜像真实语义（abort=对登记句柄发 SIGTERM），便于驱动 kill 时序
const mockRegistry = new Map();
jest.mock('../../../src/services/childRegistry', () => ({
  register: jest.fn((id, h) => { mockRegistry.set(id, h); }),
  unregister: jest.fn((id) => { mockRegistry.delete(id); }),
  get: jest.fn((id) => mockRegistry.get(id)),
  abort: jest.fn((id) => {
    const h = mockRegistry.get(id);
    if (!h) return false;
    h.kill('SIGTERM');
    return true;
  }),
  listRunning: jest.fn(() => Array.from(mockRegistry.keys()))
}));

// SDK 全 mock：DeepSeekHarness 构造/run/close；run 行为由 mockSdk.runImpl 逐用例注入
const mockSdk = {
  ctors: [],
  lastHarness: null,
  runImpl: null
};
jest.mock('@deepseek-ai/dsh-sdk-client', () => {
  class FakeHarness {
    constructor(opts) {
      mockSdk.ctors.push(opts);
      mockSdk.lastHarness = this;
      this.opts = opts;
      this.closed = false;
      this.onKill = null;
      this.client = {
        start: () => {},
        child: {
          exitCode: null,
          signalCode: null,
          kill: (sig) => {
            this.client.child.signalCode = sig;
            if (this.onKill) this.onKill();
            return true;
          }
        }
      };
    }
    async close() { this.closed = true; }
    run(input, options) {
      this.lastInput = input;
      this.lastOptions = options;
      if (mockSdk.runImpl) return mockSdk.runImpl(input, options, this);
      return Promise.resolve({ sessionId: options.sessionId, finalResponse: 'done', events: [], notifications: [] });
    }
  }
  return { DeepSeekHarness: FakeHarness };
});

const childRegistry = require('../../../src/services/childRegistry');
const queueManager = require('../../../src/services/queueManager');
jest.spyOn(queueManager, 'complete').mockImplementation(() => {});
jest.spyOn(queueManager, 'fail').mockImplementation(() => {});
jest.spyOn(queueManager, 'markRunning').mockImplementation(() => {});

const DshEngine = require('../../../src/services/agentEngine/DshEngine');

function newEngine() {
  const engine = new DshEngine();
  // 提示词注入在纯逻辑用例单独测；生命周期用例不碰真实 fs
  jest.spyOn(engine, '_injectSkillPrompt').mockImplementation(() => {});
  return engine;
}

beforeEach(() => {
  mockOutputComplete = true;
  mockSdk.runImpl = null;
  mockRegistry.clear();
  jest.clearAllMocks();
});

describe('DshEngine.safeRunAnalysis', () => {
  test('成功路径：产物齐全标 completed 并 complete 槽位，写 engine/dshSessionId', async () => {
    metaStore['t-ok'] = { status: 'queued' };
    const engine = newEngine();
    await engine.safeRunAnalysis('t-ok', 'dsh-agent');
    expect(metaStore['t-ok'].status).toBe('completed');
    expect(metaStore['t-ok'].engine).toBe('dsh');
    expect(metaStore['t-ok'].dshSessionId).toBe(metaStore['t-ok'].sessionKey);
    expect(queueManager.complete).toHaveBeenCalledWith('t-ok');
  });

  test('sessionKey 连字符格式：faq-<taskId>-<ts>-<uuid8>，并写入 meta.dshSessionId', async () => {
    metaStore['t-key'] = { status: 'queued' };
    const engine = newEngine();
    await engine.safeRunAnalysis('t-key', 'dsh-agent');
    expect(metaStore['t-key'].sessionKey).toMatch(/^faq-t-key-\d+-[0-9a-f]{8}$/);
    expect(metaStore['t-key'].dshSessionId).toBe(metaStore['t-key'].sessionKey);
    // SDK run 以 sessionKey 作为 sessionId（命名会话）
    expect(mockSdk.lastHarness.lastOptions.sessionId).toBe(metaStore['t-key'].sessionKey);
  });

  test('run 正常但产物不齐：auto-fail 标 failed + 槽位释放', async () => {
    mockOutputComplete = false;
    metaStore['t-miss'] = { status: 'queued' };
    const engine = newEngine();
    await engine.safeRunAnalysis('t-miss', 'dsh-agent');
    expect(metaStore['t-miss'].status).toBe('failed');
    expect(metaStore['t-miss'].runtimeFailed).toBe(true);
    expect(metaStore['t-miss'].failCategory).toBe('dsh-runtime-error');
    expect(queueManager.fail).toHaveBeenCalledWith('t-miss');
  });

  test('模型错误（JsonRpcResponseError）：failCategory=dsh-model-error', async () => {
    mockOutputComplete = false;
    metaStore['t-model'] = { status: 'queued' };
    mockSdk.runImpl = () => Promise.reject(Object.assign(new Error('401 AuthenticationError'), { name: 'JsonRpcResponseError' }));
    const engine = newEngine();
    await engine.safeRunAnalysis('t-model', 'dsh-agent');
    expect(metaStore['t-model'].status).toBe('failed');
    expect(metaStore['t-model'].failCategory).toBe('dsh-model-error');
    expect(metaStore['t-model'].failReason).toMatch(/401/);
    expect(queueManager.fail).toHaveBeenCalledWith('t-model');
  });

  test('传输/协议错误（TransportClosedError）：failCategory=dsh-runtime-error', async () => {
    mockOutputComplete = false;
    metaStore['t-rt'] = { status: 'queued' };
    mockSdk.runImpl = () => Promise.reject(Object.assign(new Error('runtime exited'), { name: 'TransportClosedError' }));
    const engine = newEngine();
    await engine.safeRunAnalysis('t-rt', 'dsh-agent');
    expect(metaStore['t-rt'].status).toBe('failed');
    expect(metaStore['t-rt'].failCategory).toBe('dsh-runtime-error');
  });

  test('超时（Promise.race）：failCategory=dsh-timeout 且 harness 被关闭', async () => {
    mockOutputComplete = false;
    metaStore['t-to'] = { status: 'queued' };
    mockSdk.runImpl = () => new Promise(() => {}); // 永不 settle
    const engine = newEngine();
    jest.spyOn(engine, '_timeoutMs').mockReturnValue(30);
    await engine.safeRunAnalysis('t-to', 'dsh-agent');
    expect(metaStore['t-to'].status).toBe('failed');
    expect(metaStore['t-to'].failCategory).toBe('dsh-timeout');
    expect(mockSdk.lastHarness.closed).toBe(true);
    expect(mockRegistry.has('t-to')).toBe(false);
    expect(queueManager.fail).toHaveBeenCalledWith('t-to');
  });

  test('用户 kill（childRegistry.abort）：failCategory=killed-by-user', async () => {
    mockOutputComplete = false;
    metaStore['t-kill'] = { status: 'queued' };
    mockSdk.runImpl = (input, options, harness) => new Promise((_, reject) => {
      harness.onKill = () => reject(Object.assign(new Error('transport closed'), { name: 'TransportClosedError' }));
      setTimeout(() => childRegistry.abort('t-kill'), 10);
    });
    const engine = newEngine();
    await engine.safeRunAnalysis('t-kill', 'dsh-agent');
    expect(metaStore['t-kill'].status).toBe('failed');
    expect(metaStore['t-kill'].failCategory).toBe('killed-by-user');
    expect(queueManager.fail).toHaveBeenCalledWith('t-kill');
  });

  test('abort 不覆盖：运行中路由已标 aborted 时失败路径不写 meta', async () => {
    mockOutputComplete = false;
    metaStore['t-ab'] = { status: 'queued' };
    mockSdk.runImpl = (input, options, harness) => new Promise((_, reject) => {
      setTimeout(() => {
        metaStore['t-ab'].status = 'aborted'; // 模拟 abort 路由并发写入终态
        harness.onKill && harness.onKill();
        if (!harness.onKill) reject(Object.assign(new Error('closed'), { name: 'TransportClosedError' }));
      }, 10);
      harness.onKill = () => reject(Object.assign(new Error('closed'), { name: 'TransportClosedError' }));
    });
    const engine = newEngine();
    await engine.safeRunAnalysis('t-ab', 'dsh-agent');
    expect(metaStore['t-ab'].status).toBe('aborted');
    expect(queueManager.fail).not.toHaveBeenCalledWith('t-ab');
  });
});

describe('DshEngine.nudge', () => {
  const agentConfig = { id: 'dsh-agent', engine: 'dsh', model: 'deepseek-v4-flash', thinking: 'high', timeout: 60 };

  test('时序：abort 当前 run → 轮询等旧句柄退出（≤6s）→ 新 sessionKey 重跑（runtime 不支持同 id resume，复用必 id collision）', async () => {
    metaStore['t-nudge'] = { status: 'analyzing', failReason: 'old', failCategory: 'old' };
    const engine = newEngine();
    jest.spyOn(engine, '_executeRun').mockResolvedValue(undefined);
    // 旧 run 句柄滞留 250ms 后退出（模拟 SIGTERM 后真实退出延迟）
    const staleHandle = { kill: () => true, exitCode: null, signalCode: null };
    mockRegistry.set('t-nudge', staleHandle);
    setTimeout(() => mockRegistry.delete('t-nudge'), 250);

    const start = Date.now();
    const ok = await engine.nudge('t-nudge', agentConfig, 'faq-t-nudge-1-k1', '请尽快产出文件');
    const elapsed = Date.now() - start;
    expect(ok).toBe(true);
    expect(childRegistry.abort).toHaveBeenCalledWith('t-nudge');
    // 等待真实退出：不早于句柄移除，也不超过 6s 上限
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(6000);
    // 重跑用新 sessionKey（非传入的旧 key），且回写 meta 供监控面板定位新会话
    const call = engine._executeRun.mock.calls[0];
    expect(call[0]).toBe('t-nudge');
    expect(call[3]).not.toBe('faq-t-nudge-1-k1');
    expect(call[3]).toMatch(/^faq-t-nudge-/);
    expect(metaStore['t-nudge'].sessionKey).toBe(call[3]);
    expect(metaStore['t-nudge'].dshSessionId).toBe(call[3]);
    expect(metaStore['t-nudge'].status).toBe('analyzing');
    expect(metaStore['t-nudge'].failReason).toBeNull();
    expect(metaStore['t-nudge'].failCategory).toBeNull();
    expect(queueManager.markRunning).toHaveBeenCalledWith('t-nudge', 'dsh-agent');
  });

  test('abort 复活防御：已 aborted 的任务不复活重跑', async () => {
    metaStore['t-nx'] = { status: 'aborted' };
    const engine = newEngine();
    jest.spyOn(engine, '_executeRun').mockResolvedValue(undefined);
    const ok = await engine.nudge('t-nx', agentConfig, 'faq-t-nx-1-k1', '请尽快产出文件');
    expect(ok).toBe(true);
    expect(engine._executeRun).not.toHaveBeenCalled();
    expect(queueManager.markRunning).not.toHaveBeenCalledWith('t-nx');
    expect(metaStore['t-nx'].status).toBe('aborted');
  });
});

describe('DshEngine._finalize 代际与 abort 守卫', () => {
  test('_runGen 代际校验：过期 run 的终态写入被丢弃', async () => {
    metaStore['t-g'] = { status: 'analyzing' };
    const engine = newEngine();
    engine._runGen.set('t-g', 2);
    await engine._finalize('t-g', 1, { status: 'failed', failReason: 'stale' }, 'fail');
    expect(metaStore['t-g'].status).toBe('analyzing');
    expect(queueManager.fail).not.toHaveBeenCalledWith('t-g');
  });

  test('aborted 终态不被 completed 覆盖', async () => {
    metaStore['t-a'] = { status: 'aborted' };
    const engine = newEngine();
    const gen = engine._nextRunGen('t-a');
    await engine._finalize('t-a', gen, { status: 'completed', failReason: null }, 'complete');
    expect(metaStore['t-a'].status).toBe('aborted');
    expect(queueManager.complete).not.toHaveBeenCalledWith('t-a');
  });
});
