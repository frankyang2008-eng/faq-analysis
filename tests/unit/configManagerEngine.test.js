'use strict';
const { validateAgentConfig } = require('../../src/services/configManager');

describe('validateAgentConfig engine 字段', () => {
  const base = { id: 'a1', model: 'p/m' };
  test('缺省 engine 合法', () => {
    expect(validateAgentConfig(base)).toEqual([]);
  });
  test('engine=pi / openclaw 合法', () => {
    expect(validateAgentConfig({ ...base, engine: 'pi' })).toEqual([]);
    expect(validateAgentConfig({ ...base, engine: 'openclaw' })).toEqual([]);
  });
  test('engine=dsh 合法', () => {
    expect(validateAgentConfig({ ...base, engine: 'dsh' })).toEqual([]);
  });
  test('非法 engine 报错', () => {
    expect(validateAgentConfig({ ...base, engine: 'x' }).length).toBeGreaterThan(0);
  });
});
