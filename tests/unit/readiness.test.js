'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { performReadinessCheck } = require('../../src/utils/readiness');

let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-readiness-test-'));
});

afterAll(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('performReadinessCheck', () => {
  // Helpers：构造 fake getAgents / checkCli，避免依赖真实环境
  const okAgents = () => Promise.resolve([{ id: 'a1' }]);
  const emptyAgents = () => Promise.resolve([]);
  const errorAgents = () => Promise.reject(new Error('agents.json corrupted'));
  const okCli = () => {};
  const failCli = () => { throw new Error('not in PATH'); };

  test('全部依赖正常时返回 ready=true 且 checks 全 ok', async () => {
    const result = await performReadinessCheck({
      dataDir: tempDir,
      getAgents: okAgents,
      checkCli: okCli
    });
    expect(result.ready).toBe(true);
    expect(result.checks.dataDir).toBe('ok');
    expect(result.checks.agents).toBe('ok (1)');
    expect(result.checks.openclaw).toBe('ok');
  });

  test('dataDir 不可写时返回 ready=false（模拟挂载丢失）', async () => {
    const result = await performReadinessCheck({
      dataDir: '/nonexistent/path/that/should/not/exist',
      getAgents: okAgents,
      checkCli: okCli
    });
    expect(result.ready).toBe(false);
    expect(result.checks.dataDir).toContain('failed');
    // 其他依赖仍应正确报告状态（不能因为一项失败就跳过其他检查）
    expect(result.checks.agents).toBe('ok (1)');
  });

  test('agents 列表为空时返回 ready=false（暴露今天的 agent 不见了 类型问题）', async () => {
    const result = await performReadinessCheck({
      dataDir: tempDir,
      getAgents: emptyAgents,
      checkCli: okCli
    });
    expect(result.ready).toBe(false);
    expect(result.checks.agents).toContain('empty');
  });

  test('agents 读取抛错时返回 ready=false（模拟 agents.json 损坏）', async () => {
    const result = await performReadinessCheck({
      dataDir: tempDir,
      getAgents: errorAgents,
      checkCli: okCli
    });
    expect(result.ready).toBe(false);
    expect(result.checks.agents).toContain('failed');
    expect(result.checks.agents).toContain('agents.json corrupted');
  });

  test('openclaw CLI 不存在时返回 ready=false', async () => {
    const result = await performReadinessCheck({
      dataDir: tempDir,
      getAgents: okAgents,
      checkCli: failCli
    });
    expect(result.ready).toBe(false);
    expect(result.checks.openclaw).toBe('not found in PATH');
  });

  test('多项失败时全部检查仍会执行（不短路）', async () => {
    const result = await performReadinessCheck({
      dataDir: '/nonexistent/path',
      getAgents: emptyAgents,
      checkCli: failCli
    });
    expect(result.ready).toBe(false);
    // 三项都应有报告，没有任何一项是 undefined
    expect(result.checks.dataDir).toContain('failed');
    expect(result.checks.agents).toContain('empty');
    expect(result.checks.openclaw).toBe('not found in PATH');
  });
});
