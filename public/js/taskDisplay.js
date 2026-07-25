'use strict';

// 展示层状态派生纯函数：只读 meta 字段，绝不回写后端状态（no-auto-fail 红线）

const DISPLAY_STATUS_META = {
  pending:         { label: '待分析',  tone: 'gray',   pulse: false },
  queued:          { label: '排队中',  tone: 'blue',   pulse: false },
  analyzing:       { label: '分析中',  tone: 'blue',   pulse: true  },
  needs_attention: { label: '需要处理', tone: 'orange', pulse: false },
  completed:       { label: '已完成',  tone: 'green',  pulse: false },
  failed:          { label: '已失败',  tone: 'red',    pulse: false },
  aborted:         { label: '已放弃',  tone: 'gray',   pulse: false },
};

function deriveDisplayStatus(task) {
  if (!task || !task.status) return 'pending';
  if (task.status === 'analyzing' && task.failReason) return 'needs_attention';
  return DISPLAY_STATUS_META[task.status] ? task.status : 'pending';
}

function displayStatusMeta(displayStatus) {
  return DISPLAY_STATUS_META[displayStatus] || DISPLAY_STATUS_META.pending;
}

function resolveQueuePosition(task, tasks) {
  if (!task) return null;
  if (Number.isFinite(task.queuePosition) && task.queuePosition >= 0) return task.queuePosition;
  if (task.status !== 'queued' || !task.queuedAt || !Array.isArray(tasks)) return null;
  const peers = tasks
    .filter(t => t && t.status === 'queued' && t.agentId === task.agentId && t.queuedAt)
    .sort((a, b) => new Date(a.queuedAt) - new Date(b.queuedAt));
  const idx = peers.findIndex(t => t.id === task.id);
  return idx >= 0 ? idx : null;
}

function formatElapsed(startIso, nowMs) {
  if (!startIso) return '';
  const start = new Date(startIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(nowMs)) return '';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mmss = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mmss : mmss;
}

function formatAgo(fromMs, nowMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(nowMs)) return '';
  const sec = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  if (sec < 60) return sec + 's 前';
  if (sec < 3600) return Math.floor(sec / 60) + 'min 前';
  return Math.floor(sec / 3600) + 'h 前';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DISPLAY_STATUS_META, deriveDisplayStatus, displayStatusMeta, resolveQueuePosition, formatElapsed, formatAgo };
}
if (typeof window !== 'undefined') {
  window.TaskDisplay = { DISPLAY_STATUS_META, deriveDisplayStatus, displayStatusMeta, resolveQueuePosition, formatElapsed, formatAgo };
}
