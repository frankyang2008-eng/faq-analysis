const path = require('path');

module.exports = {
  port: process.env.PORT || 3000,
  dataDir: process.env.DATA_DIR || path.join(__dirname, '../../data/tasks'),
  configDir: path.join(__dirname, '../../config'),
  // 以下为飞书配置（已废弃，保留作为回退方案）
  lark: {
    appId: process.env.LARK_APP_ID || '',
    appSecret: process.env.LARK_APP_SECRET || '',
    chatId: process.env.LARK_OPENCLAW_CHAT_ID || '',
    openId: process.env.LARK_OPENCLAW_OPEN_ID || ''
  }
};
