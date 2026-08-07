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
});
