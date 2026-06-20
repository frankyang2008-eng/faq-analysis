'use strict';
const crypto = require('crypto');

/**
 * API Key 认证中间件
 *
 * 前置约束：进入此中间件前，server.js 启动期已通过 assertApiKeyConfigured()
 * 校验 process.env.API_KEY 必须为非空。这里不再做 "API_KEY 未配置 → 500"
 * 的运行时假设——任何请求到达这里都意味着启动检查已通过、API_KEY 存在。
 *
 * 这样可以避免 "启动日志说 disabled、运行时全部 500" 的语义矛盾。
 */
function apiKeyAuth(req, res, next) {
  const apiKey = process.env.API_KEY;

  // 防御性兜底：理论上不会发生（启动期已 fail-fast）；如果真的走到这里说明
  // 运行时被外部恶意 unset，按 503 表示"服务不可用"而不是 500（500 语义是
  // 服务器内部 bug；503 才是配置/依赖问题）
  if (!apiKey) {
    return res.status(503).json({ error: 'Service unavailable: API_KEY missing at runtime' });
  }

  // 优先 header；EventSource 不支持自定义 header，因此兜底接受 query.apiKey
  // 注意：query 参数会出现在 access log，仅给 SSE 这类必要场景使用
  const providedKey = req.headers['x-api-key'] || (req.query && req.query.apiKey);

  if (!providedKey) {
    return res.status(401).json({ error: 'Unauthorized: missing API key' });
  }

  // 使用 timing-safe comparison 防止时序攻击
  const apiKeyBuffer = Buffer.from(apiKey, 'utf-8');
  const providedBuffer = Buffer.from(providedKey, 'utf-8');

  if (apiKeyBuffer.length !== providedBuffer.length ||
      !crypto.timingSafeEqual(apiKeyBuffer, providedBuffer)) {
    return res.status(401).json({ error: 'Unauthorized: invalid API key' });
  }

  next();
}

/**
 * 启动期断言：API_KEY 必须配置
 * 不抛错，让调用方决定是 process.exit(1) 还是其它策略，便于单元测试
 *
 * @returns {{ ok: boolean, message: string }}
 */
function assertApiKeyConfigured() {
  const apiKey = process.env.API_KEY;
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length === 0) {
    return {
      ok: false,
      message: 'API_KEY 环境变量未配置或为空。请在 .env / docker-compose env_file 中设置 API_KEY=<your-secret>'
    };
  }
  if (apiKey.length < 8) {
    return {
      ok: false,
      message: 'API_KEY 长度过短（< 8 字符）。请使用足够强度的密钥'
    };
  }
  return { ok: true, message: 'API_KEY configured' };
}

module.exports = { apiKeyAuth, assertApiKeyConfigured };
