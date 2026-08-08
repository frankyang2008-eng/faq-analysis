'use strict';

// 实测（容器 E2E）：pi(Bun) 在 fd1 为 node 管道时零输出且永不退出；
// stdin 常开管道同样挂起。修复：stdin ignore + stdout 走临时文件 fd。
const fs = require('fs');

let mockSpawnArgs = null;
jest.mock('child_process', () => {
  const { EventEmitter } = require('events');
  const realFs = require('fs');
  return {
    spawn: jest.fn((cmd, args, opts) => {
      mockSpawnArgs = { cmd, args, opts };
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        // 模拟 pi 向 stdout 文件写入 NDJSON 后退出
        if (Array.isArray(opts.stdio) && typeof opts.stdio[1] === 'number') {
          realFs.writeSync(opts.stdio[1], '{"type":"agent_end","messages":[]}\n');
        }
        child.emit('close', 0);
      });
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
  test('stdin ignore + stdout 文件 fd + stderr pipe（管道致 pi 挂起的实测修复）', async () => {
    const engine = new PiEngine();
    const result = await engine._spawnPi({ cmd: 'timeout', args: ['60', 'pi'], options: { cwd: '/tmp' } }, 't-stdio');
    expect(mockSpawnArgs).not.toBeNull();
    const stdio = mockSpawnArgs.opts.stdio;
    expect(Array.isArray(stdio)).toBe(true);
    expect(stdio[0]).toBe('ignore');
    expect(typeof stdio[1]).toBe('number');
    expect(stdio[2]).toBe('pipe');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"type":"agent_end"');
  });

  test('退出后 stdout 临时文件被清理', async () => {
    const engine = new PiEngine();
    const before = fs.readdirSync(require('os').tmpdir()).filter((f) => f.startsWith('pi-stdout-'));
    await engine._spawnPi({ cmd: 'timeout', args: ['60', 'pi'], options: { cwd: '/tmp' } }, 't-clean');
    const after = fs.readdirSync(require('os').tmpdir()).filter((f) => f.startsWith('pi-stdout-'));
    expect(after.length).toBeLessThanOrEqual(before.length);
  });
});
