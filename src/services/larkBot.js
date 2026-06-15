const lark = require('@larksuiteoapi/node-sdk');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('larkBot');

class LarkBot {
  constructor() {
    this.client = null;
    this._init();
  }

  _init() {
    if (!config.lark.appId || !config.lark.appSecret) {
      log.warn('[LarkBot] 飞书配置未设置，消息发送功能将不可用');
      return;
    }

    this.client = new lark.Client({
      appId: config.lark.appId,
      appSecret: config.lark.appSecret,
      disableTokenCache: false
    });
  }

  async sendMessage(content) {
    if (!this.client) {
      log.warn('[LarkBot] 客户端未初始化，跳过消息发送');
      return { success: false, error: '飞书配置未设置' };
    }

    try {
      const receiveIdType = config.lark.chatId ? 'chat_id' : 'open_id';
      const receiveId = config.lark.chatId || config.lark.openId;

      if (!receiveId) {
        return { success: false, error: '未配置接收者ID (chat_id 或 open_id)' };
      }

      const response = await this.client.im.message.create({
        params: {
          receive_id_type: receiveIdType
        },
        data: {
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text: content })
        }
      });

      if (response.code === 0) {
        log.info('[LarkBot] 消息发送成功:', response.data.message_id);
        return { success: true, messageId: response.data.message_id };
      } else {
        log.error('[LarkBot] 消息发送失败:', response.msg);
        return { success: false, error: response.msg };
      }
    } catch (err) {
      log.error('[LarkBot] 发送异常:', err.message);
      return { success: false, error: err.message };
    }
  }

  buildAnalysisMessage(taskMeta) {
    const lines = [
      '请执行FAQ文档对比分析：',
      '',
      `📋 任务ID：${taskMeta.id}`,
      `📄 原始文档：${taskMeta.serverPath}/original.md`,
      `📝 FAQ文档：${taskMeta.serverPath}/faq.md`,
      `🖼️ 图片目录：${taskMeta.serverPath}/images/`,
      `📁 输出目录：${taskMeta.serverPath}/output/`,
      '',
      '要求：',
      '1. 以原始文档为唯一权威信息源',
      '2. 对FAQ中每个问题按1/2/3三级标准评分',
      '3. 在输出目录生成：revised-faq.md（修订版FAQ带评分）和 analysis-report.md（详细分析报告）',
      '',
      `图片数量：${taskMeta.imageCount} 张`,
      `原始文档名：${taskMeta.originalDoc}`,
      `FAQ文档名：${taskMeta.faqDoc}`
    ];
    return lines.join('\n');
  }
}

module.exports = new LarkBot();
