'use strict';
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis',
  getAgent: () => ({ id: 'pi-agent', engine: 'pi', model: 'volcengine-agent-plan/deepseek-v4-flash', thinking: 'high', timeout: 60 })
}));

let mockOutputComplete = true;
const metaStore = {};
jest.mock('../../../src/services/fileManager', () => ({
  getMeta: jest.fn(async (id) => metaStore[id]),
  updateMeta: jest.fn(async (id, patch) => { metaStore[id] = { ...metaStore[id], ...patch }; }),
  checkOutput: jest.fn(async () => ({ complete: mockOutputComplete, files: ['a', 'b', 'c'] })),
  getTaskDir: (id) => `/tmp/${id}`
}));
const queueManager = require('../../../src/services/queueManager');
jest.spyOn(queueManager, 'complete').mockImplementation(() => {});
jest.spyOn(queueManager, 'fail').mockImplementation(() => {});
jest.spyOn(queueManager, 'markRunning').mockImplementation(() => {});

const PiEngine = require('../../../src/services/agentEngine/PiEngine');

describe('PiEngine.safeRunAnalysis', () => {
  test('成功路径：产物齐全标 completed 并 complete 槽位', async () => {
    mockOutputComplete = true;
    metaStore['t-ok'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'session', id: 'sid1' }) + '\n' +
        JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }] }) + '\n'
    }));
    await engine.safeRunAnalysis('t-ok', 'pi-agent');
    expect(metaStore['t-ok'].status).toBe('completed');
    expect(metaStore['t-ok'].engine).toBe('pi');
    expect(queueManager.complete).toHaveBeenCalledWith('t-ok');
  });

  test('生成的 sessionKey 符合 pi session-id 字符集（实测 pi 拒绝冒号）', async () => {
    mockOutputComplete = true;
    metaStore['t-key'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'session', id: 'sid-key' }) + '\n' +
        JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }] }) + '\n'
    }));
    await engine.safeRunAnalysis('t-key', 'pi-agent');
    expect(metaStore['t-key'].sessionKey).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
  });

  test('失败路径（模型 401）：auto-fail 标 failed', async () => {
    mockOutputComplete = false;
    metaStore['t-err'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'session', id: 'sid2' }) + '\n' +
        JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '401: x', content: [] }] }) + '\n'
    }));
    await engine.safeRunAnalysis('t-err', 'pi-agent');
    expect(metaStore['t-err'].status).toBe('failed');
    expect(metaStore['t-err'].failCategory).toBe('pi-model-error');
    expect(queueManager.fail).toHaveBeenCalledWith('t-err');
  });

  test('超时路径（exit 124）：failCategory=cli-timeout-term', async () => {
    mockOutputComplete = false;
    metaStore['t-to'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({ exitCode: 124, stdout: '' }));
    await engine.safeRunAnalysis('t-to', 'pi-agent');
    expect(metaStore['t-to'].status).toBe('failed');
    expect(metaStore['t-to'].failCategory).toBe('cli-timeout-term');
  });

  test('exit=1 但产物齐全：仍标 completed（产物齐全优先）', async () => {
    mockOutputComplete = true;
    metaStore['t-ex1'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({ exitCode: 1, stdout: '' }));
    await engine.safeRunAnalysis('t-ex1', 'pi-agent');
    expect(metaStore['t-ex1'].status).toBe('completed');
    expect(queueManager.complete).toHaveBeenCalledWith('t-ex1');
  });

  test('abort 不覆盖：运行中路由已标 aborted 时失败路径不写 meta', async () => {
    mockOutputComplete = false;
    metaStore['t-ab'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => {
      // 模拟 abort 路由并发写入终态
      metaStore['t-ab'].status = 'aborted';
      return { exitCode: -1, stdout: '' };
    });
    await engine.safeRunAnalysis('t-ab', 'pi-agent');
    expect(metaStore['t-ab'].status).toBe('aborted');
    expect(queueManager.fail).not.toHaveBeenCalledWith('t-ab');
  });

  test('nudge：等旧进程退出后置 analyzing 并以催促消息 fire-and-forget 重跑', async () => {
    metaStore['t-nudge'] = { status: 'analyzing', failReason: 'old', failCategory: 'old' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_executeRun').mockResolvedValue(undefined);
    const agentConfig = { id: 'pi-agent', engine: 'pi', model: 'p/m', thinking: 'high', timeout: 60 };
    // childRegistry 无注册进程 → 等待立即通过
    const ok = await engine.nudge('t-nudge', agentConfig, 'faq:t-nudge:k1', '请尽快产出文件');
    expect(ok).toBe(true);
    expect(engine._executeRun).toHaveBeenCalledWith('t-nudge', 'pi-agent', agentConfig, 'faq:t-nudge:k1', '请尽快产出文件', 1);
    expect(metaStore['t-nudge'].status).toBe('analyzing');
    expect(metaStore['t-nudge'].failReason).toBeNull();
    expect(metaStore['t-nudge'].failCategory).toBeNull();
    expect(queueManager.markRunning).toHaveBeenCalledWith('t-nudge', 'pi-agent');
  });

  test('nudge abort 复活防御：已 aborted 的任务不复活重跑', async () => {
    metaStore['t-nx'] = { status: 'aborted' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_executeRun').mockResolvedValue(undefined);
    const agentConfig = { id: 'pi-agent', engine: 'pi', model: 'p/m', thinking: 'high', timeout: 60 };
    const ok = await engine.nudge('t-nx', agentConfig, 'faq:t-nx:k1', '请尽快产出文件');
    expect(ok).toBe(true);
    expect(engine._executeRun).not.toHaveBeenCalled();
    expect(queueManager.markRunning).not.toHaveBeenCalledWith('t-nx');
    expect(metaStore['t-nx'].status).toBe('aborted');
  });

  test('_finalize 代际守卫：旧代际终态写入被拒（新 run 已拥有任务）', async () => {
    metaStore['t-g'] = { status: 'analyzing' };
    const engine = new PiEngine();
    engine._runGen.set('t-g', 2);
    await engine._finalize('t-g', 1, { status: 'failed', failReason: 'stale' }, 'fail');
    expect(metaStore['t-g'].status).toBe('analyzing');
    expect(queueManager.fail).not.toHaveBeenCalledWith('t-g');
  });

  test('_finalize aborted 跳过：aborted 终态不被 completed 覆盖', async () => {
    metaStore['t-a'] = { status: 'aborted' };
    const engine = new PiEngine();
    const gen = engine._nextRunGen('t-a');
    await engine._finalize('t-a', gen, { status: 'completed', failReason: null }, 'complete');
    expect(metaStore['t-a'].status).toBe('aborted');
    expect(queueManager.complete).not.toHaveBeenCalledWith('t-a');
  });
});
