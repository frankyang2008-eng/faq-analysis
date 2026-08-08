'use strict';

// 实测（容器 E2E）：pi 在 stdin 为常开管道时挂起零输出；必须 stdin ignore
let mockSpawnArgs = null;
jest.mock('child_process', () => {
  const { EventEmitter } = require('events');
  return {
    spawn: jest.fn((cmd, args, opts) => {
      mockSpawnArgs = { cmd, args, opts };
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', '{"type":"agent_end","messages":[]}\n'); child.emit('close', 0); });
      return child;
    })
  };
});
jest.mock('../../../src/services/childRegistry', () => ({
  register: jest.fn(),
  unregister: jest.fn(),
  get: jest.fn(() => null)
}));
jest.mock('../../../src/services/fileManager', () => ({ getTaskDir: (id) => `/tmp/${id}` }));
jest.mock('../../../src/services/configManager', () => ({ getSkillName: () => 'faq-analysis' }));

const PiEngine = require('../../../src/services/agentEngine/PiEngine');

describe('PiEngine._spawnPi stdio', () => {
  test('stdin 必须 ignore（常开管道致 pi 挂起）', async () => {
    const engine = new PiEngine();
    await engine._spawnPi({ cmd: 'timeout', args: ['60', 'pi'], options: { cwd: '/tmp' } }, 't-stdio');
    expect(mockSpawnArgs).not.toBeNull();
    const opts = mockSpawnArgs.opts;
    const stdinIgnored = (opts.stdin === 'ignore') ||
      (Array.isArray(opts.stdio) && opts.stdio[0] === 'ignore');
    expect(stdinIgnored).toBe(true);
  });
});
