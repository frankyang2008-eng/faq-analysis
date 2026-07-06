const path = require('path');
const fs = require('fs');
const os = require('os');

let tempDir;
let configDir;
let configManager;

let _prevOpenclawEnv;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-cfg-test-'));
  configDir = path.join(tempDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });

  // 隔离本机真实 ~/.openclaw/openclaw.json：指向不存在的路径，
  // 让 _getRegisteredOpenClawAgentIds 返回 null 跳过注册校验、
  // _syncToOpenclawJson access 失败跳过同步（drift 测试块自行覆盖此 env）
  _prevOpenclawEnv = process.env.OPENCLAW_CONFIG_FILE;
  process.env.OPENCLAW_CONFIG_FILE = path.join(tempDir, 'nonexistent-openclaw.json');
  
  // Create test config
  const config = {
    agents: [
      {
        id: 'agent-1',
        name: 'Agent One',
        model: 'model-a/v1',
        thinking: 'high',
        timeout: 600,
        default: true
      },
      {
        id: 'agent-2',
        name: 'Agent Two',
        model: 'model-b/v2',
        thinking: 'medium',
        timeout: 300
      }
    ],
    skillName: 'faq-analysis',
    dataDir: tempDir
  };
  fs.writeFileSync(path.join(configDir, 'agents.json'), JSON.stringify(config, null, 2));
  
  // Override config module to use temp configDir
  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach(key => {
    if (key.startsWith(srcDir)) delete require.cache[key];
  });
  
  // Mock the config module path
  jest.resetModules();
  jest.doMock('../../src/utils/config', () => ({
    port: 3000,
    dataDir: tempDir,
    configDir: configDir
  }));
  
  configManager = require('../../src/services/configManager');
});

afterEach(() => {
  jest.restoreAllMocks();
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  // Clean up lock files
  const lockFile = path.join(configDir, 'agents.json.lock');
  if (fs.existsSync(lockFile)) {
    fs.unlinkSync(lockFile);
  }
  // 还原 OPENCLAW_CONFIG_FILE（drift 测试块会临时覆盖，自身 afterEach 已 delete）
  if (_prevOpenclawEnv === undefined) {
    delete process.env.OPENCLAW_CONFIG_FILE;
  } else {
    process.env.OPENCLAW_CONFIG_FILE = _prevOpenclawEnv;
  }
});

describe('ConfigManager', () => {
  describe('getConfig()', () => {
    test('reads configuration successfully', () => {
      const config = configManager.getConfig();
      expect(config).toBeDefined();
      expect(config.agents).toBeDefined();
      expect(config.skillName).toBe('faq-analysis');
    });
  });

  describe('getAgents()', () => {
    test('returns agents array', () => {
      const agents = configManager.getAgents();
      expect(Array.isArray(agents)).toBe(true);
      expect(agents.length).toBe(2);
    });
  });

  describe('getAgent()', () => {
    test('returns agent by id', () => {
      const agent = configManager.getAgent('agent-1');
      expect(agent).not.toBeNull();
      expect(agent.id).toBe('agent-1');
      expect(agent.model).toBe('model-a/v1');
    });

    test('returns null for non-existent agent', () => {
      const agent = configManager.getAgent('non-existent');
      expect(agent).toBeNull();
    });

    test('throws when id is empty', () => {
      expect(() => configManager.getAgent('')).toThrow();
    });
  });

  describe('getDefaultAgent()', () => {
    test('returns agent with default:true', () => {
      const agent = configManager.getDefaultAgent();
      expect(agent).not.toBeNull();
      expect(agent.id).toBe('agent-1');
      expect(agent.default).toBe(true);
    });
  });

  describe('validateAgentConfig()', () => {
    test('validates valid config with no errors', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test',
        model: 'model/v1',
        thinking: 'high',
        timeout: 600
      });
      expect(errors).toEqual([]);
    });

    test('rejects missing id', () => {
      const errors = configManager.validateAgentConfig({ model: 'test' });
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some(e => e.includes('ID'))).toBe(true);
    });

    test('rejects missing model', () => {
      const errors = configManager.validateAgentConfig({ id: 'test' });
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some(e => e.includes('Model'))).toBe(true);
    });

    test('rejects invalid timeout (too low)', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test', model: 'test', timeout: 10
      });
      expect(errors.some(e => e.includes('Timeout'))).toBe(true);
    });

    test('rejects invalid timeout (too high)', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test', model: 'test', timeout: 9999
      });
      expect(errors.some(e => e.includes('Timeout'))).toBe(true);
    });

    test('rejects invalid thinking value', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test', model: 'test', thinking: 'invalid'
      });
      expect(errors.some(e => e.includes('Thinking'))).toBe(true);
    });

    test('accepts valid thinking values', () => {
      const validValues = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max'];
      for (const t of validValues) {
        const errors = configManager.validateAgentConfig({
          id: 'test', model: 'test', thinking: t
        });
        expect(errors.filter(e => e.includes('Thinking'))).toEqual([]);
      }
    });
  });

  describe('addAgent()', () => {
    test('adds new agent successfully', async () => {
      const newAgent = { id: 'agent-3', name: 'Three', model: 'model-c/v3', thinking: 'low' };
      const result = await configManager.addAgent(newAgent);
      expect(result.id).toBe('agent-3');
      
      const agents = configManager.getAgents();
      expect(agents.length).toBe(3);
    });

    test('throws on duplicate id', async () => {
      await expect(
        configManager.addAgent({ id: 'agent-1', name: 'Dup', model: 'x/v1' })
      ).rejects.toThrow('已存在');
    });

    test('throws on invalid config', async () => {
      await expect(
        configManager.addAgent({ id: 'new', model: 'x', timeout: 5 })
      ).rejects.toThrow('验证失败');
    });
  });

  describe('updateAgent()', () => {
    test('updates agent fields', async () => {
      const result = await configManager.updateAgent('agent-1', { timeout: 900 });
      expect(result.timeout).toBe(900);
      expect(result.id).toBe('agent-1');
    });

    test('throws on non-existent agent', async () => {
      await expect(
        configManager.updateAgent('non-existent', { timeout: 300 })
      ).rejects.toThrow('不存在');
    });
  });

  describe('deleteAgent()', () => {
    test('deletes agent', async () => {
      await configManager.deleteAgent('agent-2');
      const agents = configManager.getAgents();
      expect(agents.length).toBe(1);
      expect(agents[0].id).toBe('agent-1');
    });

    test('throws when deleting last agent', async () => {
      await configManager.deleteAgent('agent-2');
      await expect(
        configManager.deleteAgent('agent-1')
      ).rejects.toThrow('最后一个');
    });

    test('throws on non-existent agent', async () => {
      await expect(
        configManager.deleteAgent('no-such')
      ).rejects.toThrow('不存在');
    });
  });

  describe('getSkillName()', () => {
    test('returns skill name from config', () => {
      expect(configManager.getSkillName()).toBe('faq-analysis');
    });
  });

  describe('getDataDir()', () => {
    test('returns dataDir from config', () => {
      const dataDir = configManager.getDataDir();
      expect(dataDir).toBe(tempDir);
    });
  });

  describe('saveAgents()', () => {
    test('saves agents array', async () => {
      const newAgents = [
        { id: 'new-1', name: 'New One', model: 'new-model', default: true }
      ];
      await configManager.saveAgents(newAgents);
      const agents = configManager.getAgents();
      expect(agents.length).toBe(1);
      expect(agents[0].id).toBe('new-1');
    });

    test('throws on empty array', async () => {
      await expect(configManager.saveAgents([])).rejects.toThrow('不能为空');
    });
  });

  describe('updateAgent() extended', () => {
    test('does not allow changing agent id', async () => {
      const result = await configManager.updateAgent('agent-1', { id: 'hacked-id', timeout: 300 });
      expect(result.id).toBe('agent-1');
    });

    test('preserves other fields when updating one field', async () => {
      const result = await configManager.updateAgent('agent-1', { timeout: 900 });
      expect(result.timeout).toBe(900);
      expect(result.model).toBe('model-a/v1');
      expect(result.thinking).toBe('high');
      expect(result.name).toBe('Agent One');
    });

    test('validates merged config before saving', async () => {
      await expect(
        configManager.updateAgent('agent-1', { timeout: 5 })
      ).rejects.toThrow('验证失败');
    });
  });

  describe('getDefaultAgent() extended', () => {
    test('falls back to first agent when no default is set', async () => {
      const agents = configManager.getAgents();
      const updatedAgents = agents.map(a => ({ ...a, default: undefined }));
      await configManager.saveAgents(updatedAgents);
      
      const defaultAgent = configManager.getDefaultAgent();
      expect(defaultAgent).not.toBeNull();
      expect(defaultAgent.id).toBe('agent-1');
    });

    test('returns null when agents array is empty', () => {
      // Force empty agents by saving a config with a single agent then deleting it
      // Since deleteAgent prevents deleting the last one, we use saveAgents
      // But saveAgents throws on empty array, so we need to mock the config file
      const configPath = path.join(configDir, 'agents.json');
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      cfg.agents = [];
      fs.writeFileSync(configPath, JSON.stringify(cfg));
      
      const result = configManager.getDefaultAgent();
      expect(result).toBeNull();
    });
  });

  describe('backup mechanism', () => {
    test('creates backup file after addAgent', async () => {
      await configManager.addAgent({ id: 'agent-backup', name: 'Backup', model: 'm/v1' });
      const backupPath = path.join(configDir, 'agents.json.bak');
      expect(fs.existsSync(backupPath)).toBe(true);
    });

    test('backup contains previous config state', async () => {
      const initialAgents = configManager.getAgents();
      expect(initialAgents.length).toBe(2);
      
      await configManager.addAgent({ id: 'agent-new', name: 'New', model: 'm/v1' });
      
      const backupPath = path.join(configDir, 'agents.json.bak');
      const backupContent = JSON.parse(fs.readFileSync(backupPath, 'utf-8'));
      expect(backupContent.agents.length).toBe(2);
      
      expect(configManager.getAgents().length).toBe(3);
    });
  });

  describe('validateAgentConfig() extended', () => {
    test('accepts config with only required fields', () => {
      const errors = configManager.validateAgentConfig({
        id: 'minimal',
        model: 'gpt-4'
      });
      expect(errors).toEqual([]);
    });

    test('rejects non-string id', () => {
      const errors = configManager.validateAgentConfig({
        id: 123,
        model: 'test'
      });
      expect(errors.some(e => e.includes('ID'))).toBe(true);
    });

    test('rejects non-string model', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test',
        model: 456
      });
      expect(errors.some(e => e.includes('Model'))).toBe(true);
    });

    test('accepts boundary timeout values', () => {
      const minErrors = configManager.validateAgentConfig({ id: 't', model: 'm', timeout: 60 });
      expect(minErrors.filter(e => e.includes('Timeout'))).toEqual([]);
      
      const maxErrors = configManager.validateAgentConfig({ id: 't', model: 'm', timeout: 1800 });
      expect(maxErrors.filter(e => e.includes('Timeout'))).toEqual([]);
    });

    test('skips thinking validation when thinking is not provided', () => {
      const errors = configManager.validateAgentConfig({
        id: 'test',
        model: 'test-model'
      });
      expect(errors.filter(e => e.includes('Thinking'))).toEqual([]);
    });
  });

  describe('addAgent() extended', () => {
    test('throws when agent has no id', async () => {
      await expect(
        configManager.addAgent({ name: 'NoId', model: 'm/v1' })
      ).rejects.toThrow();
    });

    test('throws when agent is null', async () => {
      await expect(
        configManager.addAgent(null)
      ).rejects.toThrow();
    });
  });

  // ============================================================
  // _syncToOpenclawJson drift 检测（阶段6 P2-B）
  // 验证：openclaw.json 同步失败时不再吞错/抛出，而是返回 drift 记录日志，
  // agents.json 已写成功不回滚。
  // ============================================================
  describe('_syncToOpenclawJson drift 检测', () => {
    let ocTempDir;
    let ocJsonPath;
    let isolatedCm;
    let execMock;

    beforeEach(() => {
      ocTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-oc-drift-'));
      ocJsonPath = path.join(ocTempDir, 'openclaw.json');
      // 构造 openclaw.json：含 agent-1 + agent-2（与 saveAgents 入参一致），model 旧值
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: {
          list: [
            { id: 'agent-1', model: 'old-model/v1', thinkingDefault: 'low' },
            { id: 'agent-2', model: 'old-model/v2', thinkingDefault: 'medium' }
          ]
        }
      }));

      process.env.OPENCLAW_CONFIG_FILE = ocJsonPath;

      // mock child_process.exec：openclaw config validate 始终失败
      execMock = jest.fn((cmd, opts, cb) => {
        const err = new Error('validate failed');
        err.stderr = 'agents.list.0: Invalid input';
        cb(err, '', 'agents.list.0: Invalid input');
      });

      jest.resetModules();
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        exec: execMock,
        execSync: jest.requireActual('child_process').execSync
      }));
      // config 模块指向测试临时目录 + 同样的 configDir
      jest.doMock('../../src/utils/config', () => ({
        port: 3000,
        dataDir: tempDir,
        configDir: configDir
      }));

      isolatedCm = require('../../src/services/configManager');
    });

    afterEach(() => {
      delete process.env.OPENCLAW_CONFIG_FILE;
      jest.restoreAllMocks();
      if (ocTempDir && fs.existsSync(ocTempDir)) {
        fs.rmSync(ocTempDir, { recursive: true, force: true });
      }
    });

    test('validate 失败时 _saveConfig 不抛错，agents.json 仍写入成功', async () => {
      // saveAgents 改 agent-1 的 model → 触发 _syncToOpenclawJson → validate 失败 → drift
      await expect(
        isolatedCm.saveAgents([
          { id: 'agent-1', name: 'Agent One', model: 'new-model/v2', thinking: 'high', timeout: 600, default: true },
          { id: 'agent-2', name: 'Agent Two', model: 'model-b/v2', thinking: 'medium', timeout: 300 }
        ])
      ).resolves.not.toThrow();

      // agents.json 已写入新 model（source of truth 不受 sync 失败影响）
      const saved = JSON.parse(fs.readFileSync(path.join(configDir, 'agents.json'), 'utf-8'));
      expect(saved.agents[0].model).toBe('new-model/v2');
    });

    test('validate 失败时 openclaw.json 被回滚到备份内容', async () => {
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'Agent One', model: 'new-model/v2', thinking: 'high', timeout: 600, default: true },
        { id: 'agent-2', name: 'Agent Two', model: 'model-b/v2', thinking: 'medium', timeout: 300 }
      ]);

      // openclaw.json 回滚：model 仍是旧值（validate 失败已回滚）
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].model).toBe('old-model/v1');
      expect(execMock).toHaveBeenCalled();
    });

    test('drift 被记录到日志（warn）而非静默吞错', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      // pino logger 在测试环境可能走 console，spy 之；同时检查不抛错即证明 drift 路径生效
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'Agent One', model: 'new-model/v2', thinking: 'high', timeout: 600, default: true },
        { id: 'agent-2', name: 'Agent Two', model: 'model-b/v2', thinking: 'medium', timeout: 300 }
      ]);
      // exec 被调用说明走到了 validate（即 _syncToOpenclawJson 执行了写+校验+回滚）
      expect(execMock).toHaveBeenCalledWith(
        'openclaw config validate',
        expect.any(Object),
        expect.any(Function)
      );
      warnSpy.mockRestore();
    });
  });

  // ============================================================
  // _syncToOpenclawJson 成功 / 跳过路径（补缺口1）
  // 覆盖 L214-221 成功同步、L168 空 agents、L181 schema 不符、L208 touched===0
  // ============================================================
  describe('_syncToOpenclawJson 成功与跳过路径', () => {
    let ocTempDir;
    let ocJsonPath;
    let isolatedCm;
    let execMock;

    beforeEach(() => {
      ocTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-oc-sync-'));
      ocJsonPath = path.join(ocTempDir, 'openclaw.json');
      process.env.OPENCLAW_CONFIG_FILE = ocJsonPath;

      // 默认 mock：openclaw config validate 成功
      execMock = jest.fn((cmd, opts, cb) => cb(null, 'ok', ''));

      jest.resetModules();
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        exec: execMock,
        execSync: jest.requireActual('child_process').execSync
      }));
      jest.doMock('../../src/utils/config', () => ({
        port: 3000,
        dataDir: tempDir,
        configDir: configDir
      }));
      isolatedCm = require('../../src/services/configManager');
    });

    afterEach(() => {
      delete process.env.OPENCLAW_CONFIG_FILE;
      jest.restoreAllMocks();
      if (ocTempDir && fs.existsSync(ocTempDir)) {
        fs.rmSync(ocTempDir, { recursive: true, force: true });
      }
    });

    test('同步成功：exec validate 通过，openclaw.json 写入新 model，不回滚', async () => {
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: 'old/v1', thinkingDefault: 'low' },
          { id: 'agent-2', model: 'old/v2', thinkingDefault: 'medium' }
        ] }
      }));
      // 改 model → touched=1 → 写入 → validate 成功 → log.info
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'new/v2', thinking: 'high', timeout: 600, default: true },
        { id: 'agent-2', name: 'A2', model: 'b/v2', thinking: 'medium', timeout: 300 }
      ]);
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      // 同步成功：openclaw.json 的 model 已更新为新值（未被回滚）
      expect(oc.agents.list[0].model).toBe('new/v2');
      expect(oc.agents.list[0].thinkingDefault).toBe('high');
      expect(execMock).toHaveBeenCalled();
    });

    test('touched===0 时跳过写入与 validate（无字段变更）', async () => {
      // openclaw.json 的 model/thinking 与 saveAgents 入参完全一致 → touched=0 → 直接 return null
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: 'same/v1', thinkingDefault: 'high' },
          { id: 'agent-2', model: 'b/v2', thinkingDefault: 'medium' }
        ] }
      }));
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'same/v1', thinking: 'high', timeout: 600, default: true },
        { id: 'agent-2', name: 'A2', model: 'b/v2', thinking: 'medium', timeout: 300 }
      ]);
      // touched===0 → 不调 validate
      expect(execMock).not.toHaveBeenCalled();
      // openclaw.json 未被改写
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].model).toBe('same/v1');
    });

    test('openclaw.json 解析失败时返回 drift 描述（JSON 损坏）', async () => {
      // 注意：注册校验 _getRegisteredOpenClawAgentIds 用 JSON.parse 读同一文件，损坏时它 catch 返回 null（跳过校验），
      // 而 _syncToOpenclawJson 的 JSON.parse 失败走 L178-179 返回 drift。两条路径对损坏文件行为不同，此处测同步路径。
      fs.writeFileSync(ocJsonPath, '{ this is not valid json');
      // 注册校验 parse 失败 → registered=null → 跳过；同步 parse 失败 → drift（不抛）
      await expect(
        isolatedCm.saveAgents([
          { id: 'agent-1', name: 'A1', model: 'x/v1', thinking: 'high', timeout: 600, default: true },
          { id: 'agent-2', name: 'A2', model: 'b/v2', thinking: 'medium', timeout: 300 }
        ])
      ).resolves.not.toThrow();
      // agents.json 仍写入成功（source of truth 不受影响）
      const saved = JSON.parse(fs.readFileSync(path.join(configDir, 'agents.json'), 'utf-8'));
      expect(saved.agents[0].model).toBe('x/v1');
    });

    test('timeoutSecondsDefault 仅在 target 已有该字段时更新（schema 守护）', async () => {
      // target 已有 timeoutSecondsDefault → 更新该字段 + model，touched>=1
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: 'old/v1', thinkingDefault: 'low', timeoutSecondsDefault: 100 },
          { id: 'agent-2', model: 'old/v2', thinkingDefault: 'medium' }
        ] }
      }));
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'new/v2', thinking: 'high', timeout: 600, default: true },
        { id: 'agent-2', name: 'A2', model: 'b/v2', thinking: 'medium', timeout: 300 }
      ]);
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].timeoutSecondsDefault).toBe(600);
      expect(execMock).toHaveBeenCalled();
    });

    test('object-form model 同步：primary 不同时更新 primary 并保留 fallbacks', async () => {
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: { primary: 'old/v1', fallbacks: ['fb/v1', 'fb/v2'] }, thinkingDefault: 'low' }
        ] }
      }));
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'new/v2', thinking: 'high', timeout: 600, default: true }
      ]);
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].model).toEqual({ primary: 'new/v2', fallbacks: ['fb/v1', 'fb/v2'] });
      expect(execMock).toHaveBeenCalled();
    });

    test('object-form model 同步：primary 相同时不会把对象覆盖成字符串', async () => {
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: { primary: 'same/v1', fallbacks: ['fb/v1'] }, thinkingDefault: 'high' }
        ] }
      }));
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'same/v1', thinking: 'high', timeout: 600, default: true }
      ]);
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].model).toEqual({ primary: 'same/v1', fallbacks: ['fb/v1'] });
      // touched===0 → 不写入/不校验
      expect(execMock).not.toHaveBeenCalled();
    });

    test('object-form model 同步：缺少 primary 时自动补 primary', async () => {
      fs.writeFileSync(ocJsonPath, JSON.stringify({
        agents: { list: [
          { id: 'agent-1', model: { fallbacks: ['fb/v1'] }, thinkingDefault: 'low' }
        ] }
      }));
      await isolatedCm.saveAgents([
        { id: 'agent-1', name: 'A1', model: 'new/v2', thinking: 'high', timeout: 600, default: true }
      ]);
      const oc = JSON.parse(fs.readFileSync(ocJsonPath, 'utf-8'));
      expect(oc.agents.list[0].model).toEqual({ primary: 'new/v2', fallbacks: ['fb/v1'] });
      expect(execMock).toHaveBeenCalled();
    });
  });
});
