'use strict';

const sessionStore = require('../sessionStore');
const sqliteReader = require('../sqliteReader');

// 包装现有 SQLite 会话读取链路（beta.5 schema 适配已在 sessionStore 内）
class OpenClawSessionInspector {
  constructor(agentId) {
    this.agentId = agentId;
    this.dbPath = sessionStore.resolveDbPath(agentId);
  }

  _query(sql, params) {
    return sqliteReader.queryReadOnly(this.dbPath, sql, params);
  }

  async resolveSession(fullSessionKey) {
    const sessionId = await sessionStore.resolveSessionId(fullSessionKey, { query: (s, p) => this._query(s, p) });
    return sessionId ? { found: true, sessionId } : { found: false };
  }

  async getTranscript(fullSessionKey) {
    return sessionStore.getTranscript(fullSessionKey, {
      query: (s, p) => this._query(s, p),
      readTranscript: (sid) => sqliteReader.readTranscriptEvents(this.dbPath, sid)
    });
  }
}

module.exports = OpenClawSessionInspector;
