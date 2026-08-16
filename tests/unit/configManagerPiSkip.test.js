'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

// M4（commit a8f9998）行为测试：engine=pi 的 agent 跳过 openclaw.json 注册校验与同步，
// 默认 openclaw agent 仍强制注册，且同步链路对已注册 agent 仍生效。
// 重定向方式：
// - OPENCLAW_JSON：OPENCLAW_CONFIG_FILE 环境变量（configManager.js 原生支持）→ 临时 openclaw.json
// - configDir：utils/config.js 写死 path.join(__dirname,'../../config') 无环境变量，
//   按仓库既有模式（configManager.test.js）jest.resetModules + jest.doMock utils/config 重定向
// - openclaw config validate：jest.doMock child_process.exec mock 为成功，避免真实调用 CLI
describe('configManager pi 跳过 openclaw.json 注册与同步', () => {
  let tempDir;
  let configDir;
  let ocJsonPath;
  let configManager;
  let execMock;
  let _prevOpenclawEnv;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-pi-skip-'));
    configDir = path.join(tempDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'agents.json'), JSON.stringify({
      agents: [],
      skillName: 'faq-analysis',
      dataDir: '/tmp/x'
    }));

    // 临时 openclaw.json：仅注册 oc1（object-form model，旧值 old/model）
    ocJsonPath = path.join(tempDir, 'openclaw.json');
    fs.writeFileSync(ocJsonPath, JSON.stringify({
      agents: { list: [{ id: 'oc1', model: { primary: 'old/model' } }] }
    }));

    _prevOpenclawEnv = process.env.OPENCLAW_CONFIG_FILE;
    process.env.OPENCLAW_CONFIG_FILE = ocJsonPath;

    // openclaw config validate 成功 → 同步写入不回滚
    execMock = jest.fn((cmd, opts, cb) => cb(null, 'ok', ''));

    const srcDir = path.join(__dirname, '../../src');
    Object.keys(require.cache).forEach(key => {
      if (key.startsWith(srcDir)) delete require.cache[key];
    });

    jest.resetModules();
    jest.doMock('child_process', () => ({
      ...jest.requireActual('child_process'),
      exec: execMock
    }));
    jest.doMock('../../src/utils/config', () => ({
      port: 3000,
      dataDir: tempDir,
      configDir: configDir
    }));

    jest.isolateModules(() => {
      configManager = require('../../src/services/configManager');
    });
  });

  afterAll(() => {
    if (_prevOpenclawEnv === undefined) {
      delete process.env.OPENCLAW_CONFIG_FILE;
    } else {
      process.env.OPENCLAW_CONFIG_FILE = _prevOpenclawEnv;
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a. saveAgents：pi 跳过注册检查 + oc1 已注册，不抛错', async () => {
    await expect(configManager.saveAgents([
      { id: 'pi1', model: 'p/m', engine: 'pi' },
      { id: 'oc1', model: 'new/model' }
    ])).resolves.not.toThrow();
  });

  test('b. saveAgents：未注册的默认 openclaw agent 仍强制报错', async () => {
    await expect(configManager.saveAgents([
      { id: 'unknown-oc', model: 'p/m' }
    ])).rejects.toThrow(/未注册 id: unknown-oc/);
  });

  test('c. addAgent：engine=pi 绕过注册检查，不抛错', async () => {
    await expect(
      configManager.addAgent({ id: 'pi2', model: 'p/m', engine: 'pi' })
    ).resolves.toMatchObject({ id: 'pi2' });
  });

  test('d. 同步跳过 pi：openclaw.json 无 pi1/pi2，oc1 model.primary 已同步', () => {
    const raw = fs.readFileSync(ocJsonPath, 'utf-8');
    // pi agent 未被写入 openclaw.json
    expect(raw).not.toContain('pi1');
    expect(raw).not.toContain('pi2');
    // 同步链路本身仍工作：已注册 oc1 的 model.primary 被更新，且不新增条目
    const oc = JSON.parse(raw);
    expect(oc.agents.list).toHaveLength(1);
    expect(oc.agents.list[0].id).toBe('oc1');
    expect(oc.agents.list[0].model.primary).toBe('new/model');
    // 仅 a 触发一次实际同步写入（c 无字段变更 touched=0 不写不校验）
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenCalledWith(
      'openclaw config validate',
      expect.any(Object),
      expect.any(Function)
    );
  });
});

// dsh 与 pi 同为非 openclaw 引擎，豁免规则与 pi 完全相同（Task 2）
describe('configManager dsh 跳过 openclaw.json 注册与同步', () => {
  let tempDir;
  let configDir;
  let ocJsonPath;
  let configManager;
  let execMock;
  let _prevOpenclawEnv;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-dsh-skip-'));
    configDir = path.join(tempDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'agents.json'), JSON.stringify({
      agents: [],
      skillName: 'faq-analysis',
      dataDir: '/tmp/x'
    }));

    // 临时 openclaw.json：注册 oc1 与 dsh-oc（后者 id 与 FAQ 侧 dsh agent 相同，
    // 用于验证即便 id 已注册，dsh agent 也不参与同步）
    ocJsonPath = path.join(tempDir, 'openclaw.json');
    fs.writeFileSync(ocJsonPath, JSON.stringify({
      agents: { list: [
        { id: 'oc1', model: { primary: 'old/model' } },
        { id: 'dsh-oc', model: { primary: 'old/dsh' } }
      ] }
    }));

    _prevOpenclawEnv = process.env.OPENCLAW_CONFIG_FILE;
    process.env.OPENCLAW_CONFIG_FILE = ocJsonPath;

    execMock = jest.fn((cmd, opts, cb) => cb(null, 'ok', ''));

    const srcDir = path.join(__dirname, '../../src');
    Object.keys(require.cache).forEach(key => {
      if (key.startsWith(srcDir)) delete require.cache[key];
    });

    jest.resetModules();
    jest.doMock('child_process', () => ({
      ...jest.requireActual('child_process'),
      exec: execMock
    }));
    jest.doMock('../../src/utils/config', () => ({
      port: 3000,
      dataDir: tempDir,
      configDir: configDir
    }));

    jest.isolateModules(() => {
      configManager = require('../../src/services/configManager');
    });
  });

  afterAll(() => {
    if (_prevOpenclawEnv === undefined) {
      delete process.env.OPENCLAW_CONFIG_FILE;
    } else {
      process.env.OPENCLAW_CONFIG_FILE = _prevOpenclawEnv;
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a. saveAgents：dsh 跳过注册检查 + oc1 已注册，不抛错', async () => {
    await expect(configManager.saveAgents([
      { id: 'dsh1', model: 'p/m', engine: 'dsh' },
      { id: 'oc1', model: 'new/model' }
    ])).resolves.not.toThrow();
  });

  test('b. saveAgents：未注册的默认 openclaw agent 仍强制报错', async () => {
    await expect(configManager.saveAgents([
      { id: 'unknown-oc', model: 'p/m' }
    ])).rejects.toThrow(/未注册 id: unknown-oc/);
  });

  test('c. addAgent：engine=dsh 绕过注册检查，不抛错', async () => {
    await expect(
      configManager.addAgent({ id: 'dsh2', model: 'p/m', engine: 'dsh' })
    ).resolves.toMatchObject({ id: 'dsh2' });
  });

  test('d. saveAgents：dsh agent 即使 id 已在 openclaw.json 注册也不参与同步', async () => {
    const callsBefore = execMock.mock.calls.length;
    await expect(configManager.saveAgents([
      { id: 'dsh-oc', model: 'new/dsh', engine: 'dsh' },
      { id: 'oc1', model: 'new/model' }
    ])).resolves.not.toThrow();
    const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
    const dshOc = oc.agents.list.find(x => x.id === 'dsh-oc');
    // dsh 豁免同步：model.primary 保持旧值，且本次未触发写入校验
    expect(dshOc.model.primary).toBe('old/dsh');
    expect(execMock.mock.calls.length).toBe(callsBefore);
  });

  test('e. 同步跳过 dsh：openclaw.json 无 dsh1/dsh2，不新增条目', () => {
    const raw = fs.readFileSync(ocJsonPath, 'utf-8');
    expect(raw).not.toContain('dsh1');
    expect(raw).not.toContain('dsh2');
    const oc = JSON.parse(raw);
    expect(oc.agents.list).toHaveLength(2);
    const oc1 = oc.agents.list.find(x => x.id === 'oc1');
    expect(oc1.model.primary).toBe('new/model');
  });
});
