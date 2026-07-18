'use strict';

// beta.2 起 `sessions list --json` 会话来自 SQLite，字段为 key/sessionId/status/model/modelProvider/updatedAt/ageMs/sessionFile
// updatedAt 实测为 epoch-ms 数字（非 ISO 字符串），ageMs 也直接下发；旧代码依赖的 abortedLastRun 已不稳定 → 在此归一化并从 status 派生
const ABORTED_STATUSES = ['failed', 'killed', 'timeout'];

function normalizeSession(raw, now = Date.now()) {
  if (!raw) return null;
  const status = raw.status || null;

  let ageMs = 0;
  if (raw.updatedAt != null) {
    // updatedAt 可能是 epoch-ms 数字，也可能是 ISO 字符串
    const t = typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.parse(raw.updatedAt);
    if (!Number.isNaN(t)) {
      ageMs = Math.max(0, now - t);
    } else if (typeof raw.ageMs === 'number') {
      ageMs = raw.ageMs;
    }
  } else if (typeof raw.ageMs === 'number') {
    ageMs = raw.ageMs;
  }

  const abortedLastRun = raw.abortedLastRun === true || ABORTED_STATUSES.includes(status);

  return {
    key: raw.key || null,
    sessionId: raw.sessionId || null,
    status,
    model: raw.model || null,
    modelProvider: raw.modelProvider || null,
    thinkingLevel: raw.thinkingLevel || null,
    updatedAt: raw.updatedAt || null,
    ageMs,
    abortedLastRun
  };
}

function inferSessionState(matchedSession, meta) {
  if (!matchedSession) {
    return { sessionState: 'unknown', lastProgress: '未找到对应 session，可能尚未创建或已被清理' };
  }
  const ageMs = matchedSession.ageMs || 0;
  const ageSec = Math.round(ageMs / 1000);

  if (matchedSession.abortedLastRun) {
    return {
      sessionState: 'failed',
      lastProgress: `上次运行被中止（${ageSec}秒前更新）`
    };
  }

  if (meta && meta.status === 'analyzing' && ageMs < 5 * 60 * 1000) {
    return {
      sessionState: 'processing',
      lastProgress: `最近 ${ageSec} 秒前更新（活跃中）`
    };
  }

  if (meta && meta.status === 'analyzing' && ageMs >= 5 * 60 * 1000) {
    return {
      sessionState: 'stalled',
      lastProgress: `已 ${Math.round(ageSec / 60)} 分钟未更新，可能卡住`
    };
  }

  return { sessionState: 'idle', lastProgress: `${ageSec} 秒前更新` };
}

function parseOpenclawSessionOutput(stdout, matchedSession, meta) {
  const result = {
    sessionState: null,
    lastProgress: null,
    lastProgressAt: null,
    progressPercent: null,
    estimatedRemainingSec: null,
    model: matchedSession?.model || null,
    modelProvider: matchedSession?.modelProvider || null,
    thinkingLevel: matchedSession?.thinkingLevel || null
  };

  if (matchedSession) {
    const inferred = inferSessionState(matchedSession, meta);
    Object.assign(result, inferred);
  } else if (stdout) {
    try {
      const j = JSON.parse(stdout);
      Object.assign(result, extractSessionFields(j));
    } catch (_) {
      const lines = stdout.split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const j = JSON.parse(line);
          Object.assign(result, extractSessionFields(j));
        } catch (_) { /* 跳过非 JSON 行 */ }
      }
      const lower = stdout.toLowerCase();
      if (lower.includes('processing') || lower.includes('active')) result.sessionState = result.sessionState || 'processing';
      else if (lower.includes('idle')) result.sessionState = result.sessionState || 'idle';
      else if (lower.includes('aborted') || lower.includes('failed')) result.sessionState = result.sessionState || 'failed';
      else if (result.sessionState === null) result.sessionState = 'unknown';
    }
  } else {
    result.sessionState = 'unknown';
  }

  if (meta && result.sessionState === 'processing') {
    const triggeredAt = meta.triggeredAt ? new Date(meta.triggeredAt).getTime() : Date.now();
    const elapsedSec = Math.max(0, Math.round((Date.now() - triggeredAt) / 1000));
    const budgetSec = 30 * 60;
    result.estimatedRemainingSec = Math.max(0, budgetSec - elapsedSec);
  }

  return result;
}

function extractSessionFields(obj) {
  const out = {};
  if (obj.state) out.sessionState = String(obj.state).toLowerCase();
  if (obj.status) out.sessionState = out.sessionState || String(obj.status).toLowerCase();
  if (obj.lastProgress) out.lastProgress = obj.lastProgress;
  if (obj.progressPercent != null) out.progressPercent = Number(obj.progressPercent);
  if (obj.estimatedRemainingSec != null) out.estimatedRemainingSec = Number(obj.estimatedRemainingSec);
  if (obj.estimatedRemaining != null) out.estimatedRemainingSec = Number(obj.estimatedRemaining);
  return out;
}

module.exports = { normalizeSession, inferSessionState, parseOpenclawSessionOutput, extractSessionFields };
