const path = require('path');
const fs = require('fs');
const os = require('os');

// 创建临时测试目录
function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'faq-test-'));
}

// 创建测试用的 config 目录和 agents.json
function createTestConfig(tempDir) {
  const configDir = path.join(tempDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const agentsConfig = {
    agents: [
      {
        id: 'test-agent',
        name: 'Test Agent',
        model: 'test-model/v1',
        thinking: 'high',
        timeout: 600,
        default: true
      }
    ],
    skillName: 'faq-analysis',
    dataDir: tempDir
  };
  fs.writeFileSync(
    path.join(configDir, 'agents.json'),
    JSON.stringify(agentsConfig, null, 2)
  );
  return configDir;
}

// 创建 Express app 实例用于测试
function createTestApp() {
  // 设置必要环境变量
  process.env.API_KEY = 'test-api-key-12345';
  const tempDir = createTempDir();
  process.env.DATA_DIR = tempDir;
  
  // 创建 config 目录
  createTestConfig(path.join(__dirname, '../../'));
  
  // 清除模块缓存以确保使用新的环境变量
  clearModuleCache();
  
  const app = require('../../src/server');
  return { app, tempDir };
}

// 清除 require 缓存
function clearModuleCache() {
  const srcDir = path.join(__dirname, '../../src');
  Object.keys(require.cache).forEach(key => {
    if (key.startsWith(srcDir)) {
      delete require.cache[key];
    }
  });
}

// 清理临时目录
function cleanupDir(dir) {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { createTempDir, createTestApp, createTestConfig, cleanupDir, clearModuleCache };
