'use strict';
const { getEngine } = require('../../../src/services/agentEngine');

describe('getEngine 引擎分发', () => {
  test('dsh 引擎可解析且实现 6 方法接口', () => {
    const e = getEngine('dsh');
    expect(e.name).toBe('dsh');
    for (const m of ['buildCommand', 'parseCliResult', 'getSessionInspector', 'getRestartRecoveryStrategy', 'nudge', 'safeRunAnalysis']) {
      expect(typeof e[m]).toBe('function');
    }
  });
  test('未知引擎抛错', () => {
    expect(() => getEngine('nope')).toThrow('unknown engine');
  });
});
