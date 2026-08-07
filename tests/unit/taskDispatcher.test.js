'use strict';
const { EventEmitter } = require('events');

const mockSafeRun = jest.fn(async () => {});
jest.mock('../../src/services/agentEngine', () => ({
  getEngine: jest.fn(() => ({ safeRunAnalysis: mockSafeRun }))
}));

var mockQueueManager = new EventEmitter();
mockQueueManager.markRunning = jest.fn();
jest.mock('../../src/services/queueManager', () => mockQueueManager);
jest.mock('../../src/services/fileManager', () => ({
  getMeta: jest.fn(async () => ({ engine: 'pi' }))
}));

const { initDispatcher } = require('../../src/services/taskDispatcher');

describe('taskDispatcher', () => {
  test('dispatch 事件按 meta.engine 分发并 markRunning', async () => {
    initDispatcher();
    mockQueueManager.emit('dispatch', [{ taskId: 't1', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(mockQueueManager.markRunning).toHaveBeenCalledWith('t1', 'a1');
    expect(mockSafeRun).toHaveBeenCalledWith('t1', 'a1');
  });
});
