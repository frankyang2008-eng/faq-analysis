'use strict';
jest.mock('../../../src/services/fileManager', () => ({
  dataDir: '/app/data/tasks',
  getTaskDir: jest.fn((id) => `/app/data/tasks/${id}`)
}));
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis'
}));

const mockSdk = { ctors: [] };
jest.mock('@deepseek-ai/dsh-sdk-client', () => ({
  DeepSeekHarness: function (opts) { mockSdk.ctors.push(opts); }
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const fileManager = require('../../../src/services/fileManager');
const DshEngine = require('../../../src/services/agentEngine/DshEngine');
const DshSessionInspector = require('../../../src/services/agentEngine/DshSessionInspector');

const engine = new DshEngine();

describe('DshEngine.buildCommand（配置透传）', () => {
  const baseConfig = { id: 'dsh-agent', engine: 'dsh', model: 'deepseek-v4-flash', thinking: 'high', timeout: 60 };

  afterEach(() => {
    delete process.env.DSH_RUNTIME_BIN;
    delete process.env.DSH_CORDIS_CONFIG;
    delete process.env.DSH_HOME;
  });

  test('launch.command 默认打包 runtime，DSH_RUNTIME_BIN 可覆盖；cwd 为任务目录', () => {
    const r = engine.buildCommand(baseConfig, 't1');
    expect(r.launch.command).toBe('/opt/dsh-runtime/dsh-jsonrpc-agent');
    expect(r.launch.cwd).toBe('/app/data/tasks/t1');
    expect(r.cwd).toBe('/app/data/tasks/t1');
    process.env.DSH_RUNTIME_BIN = '/custom/agent-bin';
    expect(engine.buildCommand(baseConfig, 't1').launch.command).toBe('/custom/agent-bin');
  });

  test('launch.args 为 cordis.yml 路径：DSH_CORDIS_CONFIG 优先，否则默认镜像路径', () => {
    expect(engine.buildCommand(baseConfig, 't1').launch.args).toEqual(['/opt/dsh-runtime/cordis.yml']);
    process.env.DSH_CORDIS_CONFIG = '/custom/cordis.yml';
    expect(engine.buildCommand(baseConfig, 't1').launch.args).toEqual(['/custom/cordis.yml']);
  });

  test('env：DSH_PERMISSION_MODE=danger-full-access、DSH_HOME 注入、DEEPSEEK_API_KEY 透传', () => {
    process.env.DEEPSEEK_API_KEY = 'sk-probe-123';
    const { launch } = engine.buildCommand(baseConfig, 't1');
    expect(launch.env.DSH_PERMISSION_MODE).toBe('danger-full-access');
    expect(typeof launch.env.DSH_HOME).toBe('string');
    expect(launch.env.DSH_HOME.length).toBeGreaterThan(0);
    expect(launch.env.DEEPSEEK_API_KEY).toBe('sk-probe-123');
  });

  test('DSH_SESSION_ROOT 钉在 DSH_HOME/sessions（inspector 默认锚点、会话入持久卷）', () => {
    process.env.DSH_HOME = '/custom/dsh-home';
    expect(engine.buildCommand(baseConfig, 't1').launch.env.DSH_SESSION_ROOT).toBe('/custom/dsh-home/sessions');
  });

  test('DSH_HOME：外部已设置时透传，未设置时落 dataDir 兄弟目录', () => {
    process.env.DSH_HOME = '/custom/dsh-home';
    expect(engine.buildCommand(baseConfig, 't1').launch.env.DSH_HOME).toBe('/custom/dsh-home');
    delete process.env.DSH_HOME;
    expect(engine.buildCommand(baseConfig, 't1').launch.env.DSH_HOME).not.toBe('');
  });

  test('DEEPSEEK_BASE_URL 仅 baseUrl 非空时注入', () => {
    const withUrl = engine.buildCommand({ ...baseConfig, baseUrl: 'https://gw.example.com/v1' }, 't1');
    expect(withUrl.launch.env.DEEPSEEK_BASE_URL).toBe('https://gw.example.com/v1');
    expect(engine.buildCommand(baseConfig, 't1').launch.env).not.toHaveProperty('DEEPSEEK_BASE_URL');
    expect(engine.buildCommand({ ...baseConfig, baseUrl: '' }, 't1').launch.env).not.toHaveProperty('DEEPSEEK_BASE_URL');
  });

  test('model 带 provider/ 拆分：provider 与 model 分别进 SDK 选项', () => {
    const r = engine.buildCommand({ ...baseConfig, model: 'deepseek-official/deepseek-v4-flash' }, 't1');
    expect(r.provider).toBe('deepseek-official');
    expect(r.model).toBe('deepseek-v4-flash');
  });

  test('model 不带 / 时整体作为 model（provider 用 SDK 默认）', () => {
    const r = engine.buildCommand(baseConfig, 't1');
    expect(r.model).toBe('deepseek-v4-flash');
    expect(r).not.toHaveProperty('provider');
  });
});

describe('DshEngine.parseCliResult（RunResult 等价判定）', () => {
  test('正常 RunResult：ok + finalText + sessionId', () => {
    const r = engine.parseCliResult({ sessionId: 'faq-t1-1-ab', finalResponse: 'DONE OK', events: [], notifications: [] });
    expect(r.ok).toBe(true);
    expect(r.finalText).toBe('DONE OK');
    expect(r.sessionId).toBe('faq-t1-1-ab');
  });

  test('空结果：ok=false', () => {
    expect(engine.parseCliResult(null).ok).toBe(false);
    expect(engine.parseCliResult(undefined).ok).toBe(false);
  });

  test('finalResponse 缺失：ok=true 且 finalText 为空串（run 能 resolve 即回合正常结束）', () => {
    const r = engine.parseCliResult({ sessionId: 's', events: [] });
    expect(r.ok).toBe(true);
    expect(r.finalText).toBe('');
  });
});

describe('DshEngine 接口', () => {
  test('getRestartRecoveryStrategy: fail-fast', () => {
    expect(engine.getRestartRecoveryStrategy()).toBe('fail-fast');
  });

  test('getSessionInspector: DshSessionInspector 实例，baseDir 锚定 DSH_HOME/sessions', () => {
    process.env.DSH_HOME = '/tmp/dsh-home-insp';
    try {
      const inspector = engine.getSessionInspector();
      expect(inspector).toBeInstanceOf(DshSessionInspector);
      expect(inspector.baseDir).toBe(path.join('/tmp/dsh-home-insp', 'sessions'));
    } finally {
      delete process.env.DSH_HOME;
    }
  });
});

describe('DshEngine._injectSkillPrompt（提示词注入）', () => {
  test('任务目录写 AGENTS.md，内容取自 SKILL-dsh.md', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-engine-'));
    const taskDir = path.join(tmpRoot, 't-inj');
    fs.mkdirSync(taskDir, { recursive: true });
    const skillFile = path.join(tmpRoot, 'SKILL-dsh.md');
    fs.writeFileSync(skillFile, '# DSH SKILL PROMPT');
    fileManager.getTaskDir.mockReturnValue(taskDir);
    jest.spyOn(engine, '_skillPromptPath').mockReturnValue(skillFile);
    try {
      engine._injectSkillPrompt('t-inj');
      expect(fs.readFileSync(path.join(taskDir, 'AGENTS.md'), 'utf8')).toBe('# DSH SKILL PROMPT');
    } finally {
      engine._skillPromptPath.mockRestore();
      fileManager.getTaskDir.mockReturnValue(`/app/data/tasks/t-inj`);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
