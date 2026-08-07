'use strict';
const { EventEmitter } = require('events');

function fakeChild() {
  const c = new EventEmitter();
  c.killed = false;
  c.kill = jest.fn((sig) => { c.killed = true; c.lastSig = sig; });
  return c;
}

const childRegistry = require('../../src/services/childRegistry');

describe('childRegistry', () => {
  test('register/get/unregister 基本生命周期', () => {
    const c = fakeChild();
    childRegistry.register('t1', c);
    expect(childRegistry.get('t1')).toBe(c);
    childRegistry.unregister('t1');
    expect(childRegistry.get('t1')).toBeUndefined();
  });

  test('abort 对已注册任务发 SIGTERM 并返回 true', () => {
    const c = fakeChild();
    childRegistry.register('t2', c);
    expect(childRegistry.abort('t2')).toBe(true);
    expect(c.kill).toHaveBeenCalledWith('SIGTERM');
    childRegistry.unregister('t2');
  });

  test('abort 对未注册任务返回 false', () => {
    expect(childRegistry.abort('nope')).toBe(false);
  });

  test('listRunning 返回已注册 taskId', () => {
    const c = fakeChild();
    childRegistry.register('t3', c);
    expect(childRegistry.listRunning()).toContain('t3');
    childRegistry.unregister('t3');
  });
});
