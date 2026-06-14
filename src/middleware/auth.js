'use strict';
const crypto = require('crypto');

/**
 * API Key 认证中间件
 * API_KEY 环境变量必须设置，否则返回 500 错误
 */
function apiKeyAuth(req, res, next) {
  const apiKey = process.env.API_KEY;
  
  // 如果未配置 API_KEY，服务配置不完整，拒绝所有请求
  if (!apiKey) {
    return res.status(500).json({ error: 'Server configuration error: API_KEY not set' });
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

module.exports = { apiKeyAuth };
