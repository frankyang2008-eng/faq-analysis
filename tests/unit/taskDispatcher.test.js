'use strict';
const { EventEmitter } = require('events');

const mockSafeRun = jest.fn(async () => {});
jest.mock('../../src/services/agentEngine', () => ({
  getEngine: jest.fn(() => ({ safeRunAnalysis: mockSafeRun }))
}));

var mockQueueManager = new EventEmitter();
mockQueueManager.markRunning = jest.fn();
jest.mock('../../src/services/queueManager', () => mockQueueManager);

const mockGetMeta = jest.fn(async () => ({ engine: 'pi' }));
jest.mock('../../src/services/fileManager', () => ({
  getMeta: (...args) => mockGetMeta(...args)
}));

const mockGetAgent = jest.fn();
jest.mock('../../src/services/configManager', () => ({
  getAgent: (...args) => mockGetAgent(...args)
}));

const { initDispatcher } = require('../../src/services/taskDispatcher');
const { getEngine } = require('../../src/services/agentEngine');

describe('taskDispatcher', () => {
  beforeEach(() => {
    mockSafeRun.mockClear();
    mockGetAgent.mockReset();
    getEngine.mockClear();
  });

  test('dispatch 事件按 meta.engine 分发并 markRunning', async () => {
    initDispatcher();
    mockQueueManager.emit('dispatch', [{ taskId: 't1', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(mockQueueManager.markRunning).toHaveBeenCalledWith('t1', 'a1');
    expect(mockSafeRun).toHaveBeenCalledWith('t1', 'a1');
  });

  test('meta 无 engine 时回退 agent 配置的 engine（首跑场景）', async () => {
    mockGetMeta.mockImplementationOnce(async () => ({ status: 'queued' }));
    mockGetAgent.mockReturnValueOnce({ id: 'a1', engine: 'pi' });
    initDispatcher();
    mockQueueManager.emit('dispatch', [{ taskId: 't2', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(getEngine).toHaveBeenCalledWith('pi');
    expect(mockSafeRun).toHaveBeenCalledWith('t2', 'a1');
  });

  test('meta 与 agent 配置都无 engine 时缺省 openclaw', async () => {
    mockGetMeta.mockImplementationOnce(async () => ({ status: 'queued' }));
    mockGetAgent.mockReturnValueOnce({ id: 'a1' });
    initDispatcher();
    mockQueueManager.emit('dispatch', [{ taskId: 't3', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(getEngine).toHaveBeenCalledWith('openclaw');
  });

  test('meta.engine 优先于 agent 配置（nudge/续跑保持原引擎）', async () => {
    mockGetMeta.mockImplementationOnce(async () => ({ engine: 'openclaw' }));
    mockGetAgent.mockReturnValueOnce({ id: 'a1', engine: 'pi' });
    initDispatcher();
    mockQueueManager.emit('dispatch', [{ taskId: 't4', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(getEngine).toHaveBeenCalledWith('openclaw');
  });
});
