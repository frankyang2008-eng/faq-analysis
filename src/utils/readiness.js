'use strict';

const fs = require('fs').promises;
const fsSync = require('fs');
const { execSync } = require('child_process');

/**
 * Readiness 检查 —— 验证关键依赖是否就绪
 *
 * 设计目标：取代"healthcheck 永远 ok 但服务实际坏掉"的灰色态。
 * 任意一项检查失败 → 整体未就绪 → 容器 healthcheck 失败 → docker 自动重启
 *
 * 拆为纯函数便于单元测试，不依赖 Express 上下文
 *
 * @param {object} deps 注入依赖（便于测试 mock）
 * @param {string} deps.dataDir 数据目录路径
 * @param {() => Promise<Array>} deps.getAgents 获取 agents 列表的函数
 * @param {(cmd: string) => void} [deps.checkCli] 检查 CLI 可执行（默认 execSync which）
 * @returns {Promise<{ready: boolean, checks: Record<string, string>}>}
 */
async function performReadinessCheck(deps) {
  const { dataDir, getAgents, checkCli } = deps;
  const checks = {};
  let allOk = true;

  // 1. dataDir 可写（挂载丢失时立即暴露）
  try {
    await fs.access(dataDir, fsSync.constants.W_OK);
    checks.dataDir = 'ok';
  } catch (e) {
    checks.dataDir = `failed: ${e.code || e.message}`;
    allOk = false;
  }

  // 2. agents 配置可读且非空（agents.json 损坏 / 空配置时暴露）
  try {
    const agents = await getAgents();
    if (!Array.isArray(agents) || agents.length === 0) {
      checks.agents = 'empty (no agents configured)';
      allOk = false;
    } else {
      checks.agents = `ok (${agents.length})`;
    }
  } catch (e) {
    checks.agents = `failed: ${e.message}`;
    allOk = false;
  }

  // 3. openclaw CLI 可执行（PATH 错乱 / 镜像损坏时暴露）
  try {
    const cliChecker = checkCli || ((cmd) => execSync(`command -v ${cmd}`, { stdio: 'ignore' }));
    cliChecker('openclaw');
    checks.openclaw = 'ok';
  } catch (e) {
    checks.openclaw = 'not found in PATH';
    allOk = false;
  }

  return { ready: allOk, checks };
}

module.exports = { performReadinessCheck };
