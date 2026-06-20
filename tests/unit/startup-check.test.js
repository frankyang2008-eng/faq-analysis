'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * 第四批 P2 测试套件：
 * - .env.v2.example 模板包含必需键
 * - 启动检查清单逻辑（assertApiKeyConfigured 整合）
 * - 模板与代码一致性
 */

describe('P2-1: .env.v2.example 模板完整性', () => {
  const envExamplePath = path.join(__dirname, '../../.env.v2.example');

  test('文件存在', () => {
    expect(fs.existsSync(envExamplePath)).toBe(true);
  });

  test('包含 API_KEY 键（auth.js 实际读取的变量名）', () => {
    const content = fs.readFileSync(envExamplePath, 'utf-8');
    // 必须有不带前缀的 API_KEY=...
    expect(content).toMatch(/^API_KEY=/m);
  });

  test('包含 FAQ_V2_API_KEY 兼容别名', () => {
    const content = fs.readFileSync(envExamplePath, 'utf-8');
    expect(content).toMatch(/^FAQ_V2_API_KEY=/m);
  });

  test('包含 OPENCLAW_GATEWAY_TOKEN', () => {
    const content = fs.readFileSync(envExamplePath, 'utf-8');
    expect(content).toMatch(/^OPENCLAW_GATEWAY_TOKEN=/m);
  });

  test('包含 startup-check 校验清单注释（运维参考）', () => {
    const content = fs.readFileSync(envExamplePath, 'utf-8');
    expect(content).toContain('[startup-check]');
    expect(content).toContain('/api/ready');
  });

  test('警告不要在 docker-compose 用 ${VAR} 占位符（防止历史踩坑）', () => {
    const content = fs.readFileSync(envExamplePath, 'utf-8');
    expect(content).toMatch(/不要.*environment.*\$\{VAR\}|不要在.*environment/);
  });
});

describe('P2-2: 启动检查清单逻辑', () => {
  // server.js 的启动检查只在 require.main === module 时运行
  // 因此 require server 时不会触发；但 assertApiKeyConfigured 函数本身可单测
  const { assertApiKeyConfigured } = require('../../src/middleware/auth');

  test('assertApiKeyConfigured 已导出', () => {
    expect(typeof assertApiKeyConfigured).toBe('function');
  });

  test('启动检查源码包含三项检查（API_KEY / dataDir / agents）', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    // 寻找 startupChecks 数组的 push 语句
    expect(serverSrc).toContain("name: 'API_KEY'");
    expect(serverSrc).toContain("name: 'dataDir'");
    expect(serverSrc).toContain("name: 'agents'");
  });

  test('启动检查源码包含 fatal 项立刻 process.exit(1)', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    expect(serverSrc).toContain('fatalFailures');
    expect(serverSrc).toContain('process.exit(1)');
  });

  test('启动检查源码包含统一前缀 [startup-check]', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    expect(serverSrc).toContain('[startup-check]');
  });

  test('dataDir 必须是 fatal 项（挂载丢失启动直接失败）', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    // dataDir 项包含 fatal: true
    const dataDirBlock = serverSrc.match(/name:\s*'dataDir'[\s\S]{0,300}?fatal:\s*(true|false)/);
    expect(dataDirBlock).toBeTruthy();
    expect(dataDirBlock[1]).toBe('true');
  });

  test('agents 是非 fatal 项（让 /api/ready 兜底）', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    const agentsBlock = serverSrc.match(/name:\s*'agents'[\s\S]{0,300}?fatal:\s*(true|false)/);
    expect(agentsBlock).toBeTruthy();
    expect(agentsBlock[1]).toBe('false');
  });
});

describe('P2-3: 模板与代码一致性（防漂移）', () => {
  const envExamplePath = path.join(__dirname, '../../.env.v2.example');
  const authSrcPath = path.join(__dirname, '../../src/middleware/auth.js');

  test('.env.v2.example 中的 API_KEY 与 auth.js 读取的变量名一致', () => {
    const envContent = fs.readFileSync(envExamplePath, 'utf-8');
    const authContent = fs.readFileSync(authSrcPath, 'utf-8');
    // env 模板中第一个 API_KEY= 的左侧
    expect(envContent).toMatch(/^API_KEY=/m);
    // auth.js 必须读取 process.env.API_KEY（同名）
    expect(authContent).toContain('process.env.API_KEY');
  });

  test('startup-check 文档示例与 server.js 实际日志格式一致', () => {
    const envContent = fs.readFileSync(envExamplePath, 'utf-8');
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../../src/server.js'),
      'utf-8'
    );
    // 文档应有 [OK] / [FATAL] 图标说明，与 server.js 中的 icon 格式一致
    expect(envContent).toContain('[OK]');
    expect(envContent).toContain('[FATAL]');
    expect(serverSrc).toContain("'[OK]  '");
    expect(serverSrc).toContain("'[FATAL]'");
  });
});
