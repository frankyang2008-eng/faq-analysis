const path = require('path');
const fs = require('fs');
const os = require('os');

let tempDir;
let configDir;
let configManager;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-cfg-test-'));
  configDir = path.join(tempDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  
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
});
