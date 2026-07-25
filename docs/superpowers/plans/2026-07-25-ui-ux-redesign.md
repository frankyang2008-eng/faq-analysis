# FAQ 分析平台 UI/UX 重设计 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按已批准的设计规格 `docs/superpowers/specs/2026-07-25-ui-ux-redesign-design.md` 完成纯前端重设计：明暗双模主题、上传管理单页双栏重构、分析任务交互修复（P1–P6）、统一弹窗与 Toast。

**Architecture:** 全部改动限于 `public/`（index.html / css/style.css / js/app.js / 新增 js/taskDisplay.js），另在 `tests/unit/` 新增纯函数单测。CSS 变量升级为「原始色板 + 语义 token」双层，既有 `--apple-*` 变量全部别名到语义层（几百处内联 style 无需重写）。展示状态派生走纯函数 `TaskDisplay.deriveDisplayStatus()`，绝不回写后端状态（no-auto-fail 红线）。

**Tech Stack:** Alpine.js 3.x (CDN)、Tailwind CDN（仅布局/间距）、JSZip、marked.js、Jest（单测）。

**红线（每个任务执行时都必须遵守）：**
- 后端零改动；`POST /api/upload`、trigger、abort 契约不动
- no-auto-fail：前端只做展示派生，不把任务置为 failed
- 不修改既有测试；`npm test` 既有失败项不处理
- 注释：默认不写；必须写时用简体中文、只在关键难点处

**验证命令速查：**
```bash
npx jest tests/unit/taskDisplay.test.js   # 新增单测
npx jest tests/unit/batchAnalyzer.test.js # 回归既有前端纯函数单测
npm run dev                               # 启动 dev server 手动回归（http://localhost:3000）
```

---

### Task 1: `taskDisplay.js` 展示状态纯函数（TDD）

**Files:**
- Create: `tests/unit/taskDisplay.test.js`
- Create: `public/js/taskDisplay.js`

后端字段依据（已核实）：`meta.status`、`meta.failReason`、`meta.triggeredAt`（fileManager.js:89）、`meta.queuedAt`（server.js:192-193 入队时落盘）、任务 API 已带 `queuePosition`（index.html:529 在用）与 `agentId`。

- [ ] **Step 1: 写失败测试**

创建 `tests/unit/taskDisplay.test.js`：

```js
'use strict';

const {
  deriveDisplayStatus,
  displayStatusMeta,
  resolveQueuePosition,
  formatElapsed,
} = require('../../public/js/taskDisplay');

describe('deriveDisplayStatus', () => {
  test('analyzing 且有 failReason 派生为 needs_attention', () => {
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: 'CLI exit 1' }))
      .toBe('needs_attention');
  });

  test('analyzing 且无 failReason 保持 analyzing', () => {
    expect(deriveDisplayStatus({ status: 'analyzing' })).toBe('analyzing');
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: '' })).toBe('analyzing');
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: null })).toBe('analyzing');
  });

  test('其余状态原样透传', () => {
    for (const s of ['pending', 'queued', 'completed', 'failed']) {
      expect(deriveDisplayStatus({ status: s })).toBe(s);
    }
  });

  test('failed 带 failReason 不派生 needs_attention（仅 analyzing 派生）', () => {
    expect(deriveDisplayStatus({ status: 'failed', failReason: 'x' })).toBe('failed');
  });

  test('空入参与未知状态回退 pending', () => {
    expect(deriveDisplayStatus(null)).toBe('pending');
    expect(deriveDisplayStatus({})).toBe('pending');
    expect(deriveDisplayStatus({ status: 'weird' })).toBe('pending');
  });
});

describe('displayStatusMeta', () => {
  test('六个展示状态各有 label/tone/pulse', () => {
    expect(displayStatusMeta('analyzing')).toEqual({ label: '分析中', tone: 'blue', pulse: true });
    expect(displayStatusMeta('needs_attention')).toEqual({ label: '需要处理', tone: 'orange', pulse: false });
    expect(displayStatusMeta('pending').label).toBe('待分析');
    expect(displayStatusMeta('queued').label).toBe('排队中');
    expect(displayStatusMeta('completed').tone).toBe('green');
    expect(displayStatusMeta('failed').tone).toBe('red');
  });

  test('未知状态回退 pending 配置', () => {
    expect(displayStatusMeta('nope')).toEqual(displayStatusMeta('pending'));
  });
});

describe('resolveQueuePosition', () => {
  test('优先使用后端 queuePosition', () => {
    expect(resolveQueuePosition({ status: 'queued', queuePosition: 2 }, [])).toBe(2);
    expect(resolveQueuePosition({ status: 'queued', queuePosition: 0 }, [])).toBe(0);
  });

  test('无 queuePosition 时按同 agent queuedAt 排序推算', () => {
    const tasks = [
      { id: 'a', status: 'queued', agentId: 'g1', queuedAt: '2026-07-25T10:00:02Z' },
      { id: 'b', status: 'queued', agentId: 'g1', queuedAt: '2026-07-25T10:00:01Z' },
      { id: 'c', status: 'queued', agentId: 'g2', queuedAt: '2026-07-25T10:00:00Z' },
      { id: 'd', status: 'analyzing', agentId: 'g1' },
    ];
    expect(resolveQueuePosition(tasks[0], tasks)).toBe(1); // a 在 b 之后
    expect(resolveQueuePosition(tasks[1], tasks)).toBe(0);
    expect(resolveQueuePosition(tasks[2], tasks)).toBe(0); // g2 独占
  });

  test('非 queued / 缺 queuedAt / 列表缺失时返回 null', () => {
    expect(resolveQueuePosition({ status: 'analyzing' }, [])).toBe(null);
    expect(resolveQueuePosition({ status: 'queued' }, [])).toBe(null);
    expect(resolveQueuePosition({ status: 'queued', queuedAt: 'x', id: 'z' }, null)).toBe(null);
    expect(resolveQueuePosition(null, [])).toBe(null);
  });
});

describe('formatElapsed', () => {
  const now = Date.parse('2026-07-25T10:05:30Z');

  test('格式化为 MM:SS', () => {
    expect(formatElapsed('2026-07-25T10:00:00Z', now)).toBe('05:30');
    expect(formatElapsed('2026-07-25T10:05:25Z', now)).toBe('00:05');
  });

  test('超过 99 分钟仍按分钟累计', () => {
    const start = Date.parse('2026-07-25T10:05:30Z') - 6000 * 1000;
    expect(formatElapsed(new Date(start).toISOString(), now)).toBe('100:00');
  });

  test('负值钳制为 00:00', () => {
    expect(formatElapsed('2026-07-25T10:06:00Z', now)).toBe('00:00');
  });

  test('空/非法输入返回空串', () => {
    expect(formatElapsed(null, now)).toBe('');
    expect(formatElapsed('', now)).toBe('');
    expect(formatElapsed('not-a-date', now)).toBe('');
    expect(formatElapsed('2026-07-25T10:00:00Z', NaN)).toBe('');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/taskDisplay.test.js`
Expected: FAIL（Cannot find module '../../public/js/taskDisplay'）

- [ ] **Step 3: 实现 `public/js/taskDisplay.js`**

双环境导出模式复制自 `public/js/batchAnalyzer.js:70-76`：

```js
'use strict';

// 展示层状态派生纯函数：只读 meta 字段，绝不回写后端状态（no-auto-fail 红线）

const DISPLAY_STATUS_META = {
  pending:         { label: '待分析',  tone: 'gray',   pulse: false },
  queued:          { label: '排队中',  tone: 'blue',   pulse: false },
  analyzing:       { label: '分析中',  tone: 'blue',   pulse: true  },
  needs_attention: { label: '需要处理', tone: 'orange', pulse: false },
  completed:       { label: '已完成',  tone: 'green',  pulse: false },
  failed:          { label: '已失败',  tone: 'red',    pulse: false },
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
  if (typeof task.queuePosition === 'number') return task.queuePosition;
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
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DISPLAY_STATUS_META, deriveDisplayStatus, displayStatusMeta, resolveQueuePosition, formatElapsed };
}
if (typeof window !== 'undefined') {
  window.TaskDisplay = { DISPLAY_STATUS_META, deriveDisplayStatus, displayStatusMeta, resolveQueuePosition, formatElapsed };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/taskDisplay.test.js`
Expected: PASS（5+2+3+4 全绿）

- [ ] **Step 5: 在 index.html 引入脚本**

在 `public/index.html` 的 `<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>`（第 10 行）之后、`<link rel="stylesheet" href="/css/style.css">` 之前插入：

```html
    <script src="/js/taskDisplay.js"></script>
```

（注意 `batchAnalyzer.js` 与 `app.js` 在文件尾部引入；`taskDisplay.js` 放 head 亦可，无依赖。若尾部统一管理，放在 `batchAnalyzer.js` 引入行旁边同样正确——两者选一，保持与现有 `batchAnalyzer.js` 引入位置一致。）

- [ ] **Step 6: 提交**

```bash
git add tests/unit/taskDisplay.test.js public/js/taskDisplay.js public/index.html
git commit -m "feat(ui): 新增任务展示状态派生纯函数 taskDisplay.js（TDD）"
```

---

### Task 2: 主题 token 双层架构 + 明暗双模 + 主题切换器

**Files:**
- Modify: `public/css/style.css:1-40`（`:root` 块整体替换 + 新增暗色块 + 别名层）
- Modify: `public/css/style.css:76-91`（.sidebar 毛玻璃变量化）
- Modify: `public/index.html:1-24`（head 内联主题脚本）
- Modify: `public/index.html:88-97`（侧边栏底部主题切换器）
- Modify: `public/js/app.js`（theme 状态 + setTheme）

实现要点：内联脚本把 `auto` 解析为实际明暗并写入 `data-resolved-theme`，CSS 暗色块只写一份（避免 `[data-theme=dark]` 与 `@media` 两份重复）。`<html data-theme>` 三态仍按规格保留。

- [ ] **Step 1: 替换 style.css `:root` 为双层 token（第 1-40 行区域）**

将现有 `:root { --apple-blue: #007AFF; ... }` 整块（style.css:6-40）替换为：

```css
/* ---- 原始色板层（固定色值，组件不得直接引用） ---- */
:root {
  --blue-500: #007AFF;
  --blue-600: #0056CC;
  --blue-400: #0A84FF;
  --blue-300: #409CFF;
  --green-brand: #3DCD58;
  --green-500: #34C759;
  --green-400: #30D158;
  --orange-500: #FF9500;
  --orange-400: #FF9F0A;
  --red-500: #FF3B30;
  --red-400: #FF453A;
}

/* ---- 语义层：亮色（默认） ---- */
:root {
  --bg-base: #F5F5F7;
  --bg-elevated: #FFFFFF;
  --bg-secondary: #FAFAFC;
  --bg-floating: #FFFFFF;
  --text-primary: #1D1D1F;
  --text-secondary: #86868B;
  --text-tertiary: #AEAEB2;
  --accent: var(--blue-500);
  --accent-hover: var(--blue-600);
  --accent-soft: rgba(0, 122, 255, 0.08);
  --brand: var(--green-brand);
  --success: var(--green-500);
  --warning: var(--orange-500);
  --danger: var(--red-500);
  --warning-soft: rgba(255, 149, 0, 0.1);
  --danger-soft: rgba(255, 59, 48, 0.08);
  --border: #E5E5EA;
  --gray-100: #F2F2F7;
  --gray-200: #E5E5EA;
  --gray-300: #D1D1D6;
  --gray-400: #C7C7CC;
  --gray-500: #AEAEB2;
  --gray-600: #8E8E93;
  --sidebar-glass: rgba(255, 255, 255, 0.72);
  --shadow-sm: 0 1px 3px rgba(0,0,0,0.06);
  --shadow-md: 0 4px 12px rgba(0,0,0,0.08);
  --shadow-lg: 0 8px 24px rgba(0,0,0,0.12);
  --sidebar-width: 260px;
  --header-height: 64px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-xl: 16px;
  --transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease, transform 0.2s ease;
  color-scheme: light;
}

/* ---- 语义层：暗色（data-resolved-theme 由 head 内联脚本解析 auto 后写入） ---- */
[data-resolved-theme="dark"] {
  --bg-base: #1C1C1E;
  --bg-elevated: #2C2C2E;
  --bg-secondary: #242426;
  --bg-floating: #3A3A3C;
  --text-primary: #F5F5F7;
  --text-secondary: #98989D;
  --text-tertiary: #636366;
  --accent: var(--blue-400);
  --accent-hover: var(--blue-300);
  --accent-soft: rgba(10, 132, 255, 0.16);
  --success: var(--green-400);
  --warning: var(--orange-400);
  --danger: var(--red-400);
  --warning-soft: rgba(255, 159, 10, 0.16);
  --danger-soft: rgba(255, 69, 58, 0.14);
  --border: #3A3A3C;
  --gray-100: #2C2C2E;
  --gray-200: #3A3A3C;
  --gray-300: #48484A;
  --gray-400: #545456;
  --gray-500: #8E8E93;
  --gray-600: #AEAEB2;
  --sidebar-glass: rgba(28, 28, 30, 0.72);
  --shadow-sm: 0 1px 3px rgba(0,0,0,0.4);
  --shadow-md: 0 4px 12px rgba(0,0,0,0.5);
  --shadow-lg: 0 8px 24px rgba(0,0,0,0.6);
  color-scheme: dark;
}

/* ---- 兼容别名层：既有 markup 内联 style 大量引用 --apple-*，全部指向语义层 ---- */
:root {
  --apple-blue: var(--accent);
  --apple-blue-hover: var(--accent-hover);
  --apple-green: var(--success);
  --apple-orange: var(--warning);
  --apple-red: var(--danger);
  --apple-gray-bg: var(--bg-base);
  --apple-gray-border: var(--border);
  --apple-gray-100: var(--gray-100);
  --apple-gray-200: var(--gray-200);
  --apple-gray-300: var(--gray-300);
  --apple-gray-400: var(--gray-400);
  --apple-gray-500: var(--gray-500);
  --apple-gray-600: var(--gray-600);
  --apple-text-primary: var(--text-primary);
  --apple-text-secondary: var(--text-secondary);
  --apple-text-tertiary: var(--text-tertiary);
  --apple-bg: var(--bg-elevated);
  --apple-bg-secondary: var(--bg-secondary);
  --apple-bg-tertiary: var(--bg-base);
  --apple-border: var(--border);
}

/* ---- 主题切换过渡 + 动效可达性 ---- */
body {
  transition: background-color 0.3s ease, color 0.3s ease;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

注意：原 `:root` 中的 `--sidebar-width` 等布局变量已并入上方语义层块，勿重复定义。

- [ ] **Step 2: .sidebar 毛玻璃变量化**

style.css `.sidebar`（约第 76-91 行）中 `background: rgba(255, 255, 255, 0.72);` 改为：

```css
  background: var(--sidebar-glass);
```

同块 `border-right: 1px solid rgba(0, 0, 0, 0.08);` 改为：

```css
  border-right: 1px solid var(--border);
```

- [ ] **Step 3: head 内联主题脚本（防闪白）**

在 `public/index.html` 第 6 行 `<title>` 之后、第 7 行 Tailwind CDN 之前插入：

```html
    <script>
      (function () {
        var KEY = 'faq-theme';
        var mq = window.matchMedia('(prefers-color-scheme: dark)');
        function apply() {
          var pref = localStorage.getItem(KEY) || 'auto';
          var resolved = pref === 'auto' ? (mq.matches ? 'dark' : 'light') : pref;
          document.documentElement.setAttribute('data-theme', pref);
          document.documentElement.setAttribute('data-resolved-theme', resolved);
        }
        apply();
        if (mq.addEventListener) mq.addEventListener('change', apply);
        window.__applyTheme = function (next) {
          localStorage.setItem(KEY, next);
          apply();
        };
      })();
    </script>
```

- [ ] **Step 4: app.js 增加 theme 状态与 setTheme**

在 `public/js/app.js` 状态区（`currentView: 'upload',` 附近，约第 11 行后）加入：

```js
    // 主题：auto | light | dark（真正的 DOM 切换由 head 内联脚本 window.__applyTheme 完成）
    theme: localStorage.getItem('faq-theme') || 'auto',
```

在方法区（`logout()` 之后，约第 162 行后）加入：

```js
    setTheme(t) {
      this.theme = t;
      if (window.__applyTheme) window.__applyTheme(t);
    },
```

- [ ] **Step 5: 侧边栏底部加主题切换器**

`public/index.html` 第 88 行 `<div style="margin-top: auto; padding-top: 20px;">` 内、退出登录 `<a>` 之前插入：

```html
        <div class="theme-switcher" role="group" aria-label="主题切换">
          <button :class="{'active': theme === 'auto'}" @click="setTheme('auto')">自动</button>
          <button :class="{'active': theme === 'light'}" @click="setTheme('light')">浅色</button>
          <button :class="{'active': theme === 'dark'}" @click="setTheme('dark')">深色</button>
        </div>
```

- [ ] **Step 6: 主题切换器 CSS**

style.css 文件末尾追加：

```css
/* --- Theme Switcher --- */
.theme-switcher {
  display: flex;
  gap: 2px;
  padding: 3px;
  margin: 0 4px 8px;
  background: var(--gray-100);
  border-radius: var(--radius-md);
}

.theme-switcher button {
  flex: 1;
  padding: 6px 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: var(--transition);
}

.theme-switcher button.active {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}
```

- [ ] **Step 7: 手动验证**

Run: `npm run dev`，浏览器打开首页：
- 切换 自动/浅色/深色，背景、卡片、文字全部跟随；刷新后保持（localStorage）
- 系统深色 + 选「自动」→ 呈现深色；无闪白
- `document.documentElement.dataset.theme` 与选择一致

- [ ] **Step 8: 提交**

```bash
git add public/css/style.css public/index.html public/js/app.js
git commit -m "feat(ui): 明暗双模主题体系（双层 token + data-theme 三态 + 切换器）"
```

---

### Task 3: 硬编码颜色清理

**Files:**
- Modify: `public/index.html`（#5856D6、Tailwind 硬编码色类）
- Modify: `public/js/app.js:1502-1504`（scoreColor）
- Modify: `public/index.html:704`（donut :stroke 改 style 绑定）

说明：index.html:611-656 的红色错误框（#fef2f2 等）在 Task 8 整块重写为「需要处理」卡片，本任务不碰。

- [ ] **Step 1: 队列脉冲紫色 → 语义色**

index.html:591-593 三处 `#5856D6` 替换为 `var(--accent)`：

```html
                      <div class="pulse-ring" style="border-color: var(--accent);"></div>
                      <div class="pulse-ring delay-1" style="border-color: var(--accent);"></div>
                      <div class="pulse-core" style="background: var(--accent);"></div>
```

- [ ] **Step 2: scoreColor 返回语义 CSS 变量**

app.js:1502-1504 替换为：

```js
    scoreColor(score) {
      return { 1: 'var(--success)', 2: 'var(--warning)', 3: 'var(--danger)' }[score] || 'var(--gray-500)';
    },
```

- [ ] **Step 3: donut 的 :stroke 属性绑定改为 style 绑定**

SVG 展示属性不解析 `var()`，index.html:704 的 `:stroke="scoreColor(s)"` 改为 style 绑定。原：

```html
                                      :stroke="scoreColor(s)" stroke-width="8" stroke-linecap="round"
```

改为：

```html
                                      :style="{ stroke: scoreColor(s) }" stroke-width="8" stroke-linecap="round"
```

（710/714/726/731 行已是 style 绑定，`var()` 可直接生效，不用改。）

- [ ] **Step 4: Tailwind 硬编码色类扫描清零**

Run: `grep -nE 'bg-white|text-gray-[0-9]|bg-gray-[0-9]|text-red-|bg-red-|text-blue-|bg-blue-|text-green-|bg-green-' public/index.html`

对每一处按映射替换（用内联 style 或既有语义类）：

| Tailwind 类 | 替换为 |
|---|---|
| `bg-white` | `style="background: var(--bg-elevated)"` |
| `text-gray-400/500` | `style="color: var(--text-tertiary)"` |
| `text-gray-600/700` | `style="color: var(--text-secondary)"` |
| `text-gray-800/900` | `style="color: var(--text-primary)"` |
| `bg-gray-50/100` | `style="background: var(--bg-base)"` |
| `text-red-*` | `style="color: var(--danger)"` |
| `bg-red-*`（浅底） | `style="background: var(--danger-soft)"` |
| `text-blue-*` | `style="color: var(--accent)"` |
| `bg-blue-*`（浅底） | `style="background: var(--accent-soft)"` |
| `text-green-*` | `style="color: var(--success)"` |

替换后重跑上述 grep，Expected: 无输出（Task 8 将重写的 611-656 区段若有残留可忽略，记录行号）。

- [ ] **Step 5: 手动验证 + 提交**

`npm run dev` 深色模式下浏览任务详情（含评分仪表盘）、设置页，确认无白底残留、评分色正常。

```bash
git add public/index.html public/js/app.js
git commit -m "refactor(ui): 清理硬编码颜色，统一走语义 token"
```

---

### Task 4: 统一 Apple 风格 Modal（替换原生 alert/confirm）

**Files:**
- Modify: `public/js/app.js`（modal 状态 + appAlert/appConfirm/closeModal + 替换全部调用点）
- Modify: `public/index.html`（body 尾部加 modal 组件）
- Modify: `public/css/style.css`（modal 样式）

- [ ] **Step 1: app.js 增加 modal 状态与方法**

状态区（`theme:` 之后）加入：

```js
    // 统一确认弹窗（替代原生 alert/confirm）
    modal: {
      open: false, title: '', message: '',
      confirmText: '确定', cancelText: '取消',
      destructive: false, showCancel: true, dismissible: true,
    },
    _modalResolve: null,
```

方法区（`setTheme` 之后）加入：

```js
    _openModal(opts) {
      return new Promise((resolve) => {
        this.modal = {
          open: true,
          title: opts.title || '',
          message: opts.message || '',
          confirmText: opts.confirmText || '确定',
          cancelText: opts.cancelText || '取消',
          destructive: !!opts.destructive,
          showCancel: opts.showCancel !== false,
          // 破坏性确认不允许 ESC/遮罩关闭（防误触）
          dismissible: !opts.destructive,
        };
        this._modalResolve = resolve;
      });
    },

    appAlert(message, title = '提示') {
      return this._openModal({ title, message, showCancel: false });
    },

    appConfirm(message, { title = '请确认', destructive = false, confirmText = '确定' } = {}) {
      return this._openModal({ title, message, destructive, confirmText });
    },

    closeModal(result) {
      this.modal.open = false;
      if (this._modalResolve) {
        this._modalResolve(result);
        this._modalResolve = null;
      }
    },
```

- [ ] **Step 2: index.html body 尾部加组件**

在 `</body>` 前（现有 doc viewer / trajectory modal 之后）加入：

```html
  <!-- 统一确认弹窗 -->
  <div x-show="modal.open" x-cloak class="modal-overlay"
       @keydown.escape.window="modal.open && modal.dismissible && closeModal(false)">
    <div class="modal-backdrop" @click="modal.dismissible && closeModal(false)"></div>
    <div class="modal-card" role="dialog" aria-modal="true">
      <h3 class="modal-title" x-text="modal.title"></h3>
      <p class="modal-message" x-text="modal.message"></p>
      <div class="modal-actions">
        <button x-show="modal.showCancel" class="btn-secondary" @click="closeModal(false)" x-text="modal.cancelText"></button>
        <button class="btn-primary" :class="{'modal-btn--danger': modal.destructive}" @click="closeModal(true)" x-text="modal.confirmText"></button>
      </div>
    </div>
  </div>
```

- [ ] **Step 3: modal CSS（style.css 末尾追加）**

```css
/* --- Unified Modal --- */
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.modal-card {
  position: relative;
  width: min(400px, calc(100vw - 48px));
  background: var(--bg-floating);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-lg);
  padding: 24px;
  animation: modalIn 0.22s ease;
}

@keyframes modalIn {
  from { opacity: 0; transform: scale(0.96) translateY(8px); }
  to   { opacity: 1; transform: scale(1) translateY(0); }
}

.modal-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 8px;
}

.modal-message {
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 40vh;
  overflow-y: auto;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 20px;
}

.modal-btn--danger {
  background: var(--danger) !important;
}
```

- [ ] **Step 4: 替换 app.js 全部 alert()/confirm() 调用点**

逐处替换（阻断式确认 → `await this.appConfirm`；错误告知 → `await this.appAlert`；轻提示 → `this._showToast`）：

| 位置 | 原 | 新 |
|---|---|---|
| createTask:179 | `alert('请选择原始文档和FAQ文档')` | `this._showToast('请选择原始文档和FAQ文档', 'warning')` |
| createTask:242 | `alert('上传失败: ' + e.message)` | `this.appAlert('上传失败: ' + e.message, '上传失败')` |
| uploadImagesForTask:276/281/306/309 | `alert(...)` | `this.appAlert(...)` |
| validateImages:324 | `alert('验证失败: ' + e.message)` | `this.appAlert('验证失败: ' + e.message)` |
| triggerAnalysis:357 | `alert('⚠️ ' + (data.error \|\| '该 Agent 队列已满，请稍后再试'))` | `this.appAlert(data.error \|\| '该 Agent 队列已满，请稍后再试', '队列已满')` |
| triggerAnalysis:384 | `alert(data.warning + ...)` | `this.appAlert(data.warning + (data.manualMessage ? '\n\n手动消息：\n' + data.manualMessage : ''), '注意')` |
| triggerAnalysis:389 | `alert('触发分析失败: ' + ...)` | `this.appAlert('触发分析失败: ' + (data.error \|\| '未知错误'))` |
| triggerAnalysis:392 | `alert('触发失败: ' + e.message)` | `this.appAlert('触发失败: ' + e.message)` |
| startBatchAnalysis:532 | `alert('请选择分析 Agent')` | `this._showToast('请选择分析 Agent', 'warning')` |
| startBatchAnalysis:555 | `alert('所有任务上传失败，请检查后重试')` | `this.appAlert('所有任务上传失败，请检查后重试', '批量上传失败')` |
| deleteTask:624 | `if (!confirm('确定要删除此任务吗？删除后无法恢复。')) return;` | `if (!(await this.appConfirm('删除后无法恢复。', { title: '删除此任务？', destructive: true, confirmText: '删除' }))) return;` |
| deleteTask:635/638 | `alert('删除失败: ' + ...)` | `this.appAlert('删除失败: ' + ...)` |
| abortTask:1069 | `if (!confirm('确定要放弃此任务吗？将向 OpenClaw 子进程发送 SIGTERM 终止。')) return;` | `if (!(await this.appConfirm('将向 OpenClaw 子进程发送 SIGTERM 终止。', { title: '放弃此任务？', destructive: true, confirmText: '放弃任务' }))) return;` |
| downloadFile:1135 | `alert('下载失败: ' + e.message)` | `this._showToast('下载失败: ' + e.message, 'error')` |
| saveAgents:1575 | `alert('配置保存成功')` | `this._showToast('配置保存成功', 'success')` |
| saveAgents:1577/1580 | `alert('保存失败: ' + ...)` | `this.appAlert('保存失败: ' + ...)` |
| addNewAgent:1587 | `alert('请填写 ID、名称和模型')` | `this._showToast('请填写 ID、名称和模型', 'warning')` |
| removeAgent:1598 | `alert('至少保留一个 Agent')` | `this._showToast('至少保留一个 Agent', 'warning')` |

- [ ] **Step 5: 验证清零 + 手动测试**

Run: `grep -nE '\balert\(|\bconfirm\(' public/js/app.js`
Expected: 无输出

`npm run dev` 手动：删除任务弹 Apple 风格红色确认框；ESC 不能关闭破坏性弹窗；普通提示框 ESC/遮罩可关。

- [ ] **Step 6: 提交**

```bash
git add public/js/app.js public/index.html public/css/style.css
git commit -m "feat(ui): 统一 Apple 风格确认弹窗，替换全部原生 alert/confirm"
```

---

### Task 5: 统一右上角堆叠 Toast

**Files:**
- Modify: `public/js/app.js:598-620`（重写 `_showToast`）
- Modify: `public/index.html`（toast 容器）
- Modify: `public/css/style.css:1231-1256`（替换旧 .toast 样式）

- [ ] **Step 1: 重写 `_showToast`（保持函数名与签名，既有调用点零改动）**

app.js 状态区加：

```js
    toasts: [],
    _toastSeq: 0,
```

app.js:598-620 的 `_showToast` 整个方法替换为：

```js
    // 统一 Toast：右上角堆叠胶囊，自动消退
    _showToast(message, type = 'info', duration = 4000) {
      const id = ++this._toastSeq;
      this.toasts.push({ id, type, message });
      setTimeout(() => {
        this.toasts = this.toasts.filter(t => t.id !== id);
      }, duration);
    },
```

- [ ] **Step 2: index.html body 尾部加容器（modal 组件旁）**

```html
  <!-- 统一 Toast 堆叠 -->
  <div class="toast-stack" x-cloak aria-live="polite">
    <template x-for="t in toasts" :key="t.id">
      <div class="toast-item" :class="'toast-item--' + t.type">
        <span class="toast-item__icon"
              x-text="({ success: '✓', info: 'ℹ', warning: '⚠', error: '✕' })[t.type] || 'ℹ'"></span>
        <span class="toast-item__text" x-text="t.message"></span>
      </div>
    </template>
  </div>
```

- [ ] **Step 3: 替换旧 .toast CSS**

删除 style.css:1231-1256 的旧 `.toast` 块（含 `@keyframes` 若相邻），替换为：

```css
/* --- Unified Toast Stack --- */
.toast-stack {
  position: fixed;
  top: 20px;
  right: 20px;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: none;
}

.toast-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 360px;
  padding: 10px 16px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  color: #fff;
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  animation: toastIn 0.25s ease;
}

@keyframes toastIn {
  from { opacity: 0; transform: translateX(16px); }
  to   { opacity: 1; transform: translateX(0); }
}

.toast-item--info    { background: rgba(0, 122, 255, 0.92); }
.toast-item--success { background: rgba(52, 199, 89, 0.92); }
.toast-item--warning { background: rgba(255, 149, 0, 0.92); }
.toast-item--error   { background: rgba(255, 59, 48, 0.92); }

[data-resolved-theme="dark"] .toast-item--info    { background: rgba(10, 132, 255, 0.92); }
[data-resolved-theme="dark"] .toast-item--success { background: rgba(48, 209, 88, 0.92); }
[data-resolved-theme="dark"] .toast-item--warning { background: rgba(255, 159, 10, 0.92); }
[data-resolved-theme="dark"] .toast-item--error   { background: rgba(255, 69, 58, 0.92); }

.toast-item__text {
  word-break: break-word;
}
```

- [ ] **Step 4: 手动验证 + 提交**

`npm run dev`：触发分析（toast 右上出现）、保存配置（success）、连续多条堆叠、4 秒消退、深色模式配色正常。

```bash
git add public/js/app.js public/index.html public/css/style.css
git commit -m "feat(ui): 合并双 Toast 体系为右上角堆叠胶囊"
```

---

### Task 6: 上传管理单页双栏重构（移除向导）

**Files:**
- Modify: `public/index.html:104-355`（上传视图整块替换）
- Modify: `public/js/app.js`（向导态删除、选择时间/图片引用扫描、clearSelectedFile、addToBatch 调整、死代码清理）
- Modify: `public/css/style.css`（双栏 + 文件卡片样式）

- [ ] **Step 1: app.js 状态调整**

删除状态（约第 80-85 行）：

```js
    // 向导状态
    currentStep: 1,
    totalSteps: 2,
    stepConfig: [
      { num: 1, title: '上传原始文档', subtitle: '技术参考文档（.md 格式）' },
      { num: 2, title: '上传FAQ文档', subtitle: '待分析的FAQ文档（.md 格式）' },
    ],
```

新增状态（`faqFile: null,` 之后）：

```js
    originalSelectedAt: null,
    faqSelectedAt: null,
    originalLocalRefs: [],
    faqLocalRefs: [],
```

- [ ] **Step 2: app.js 方法调整**

(a) 删除向导方法 `getStepStatus` / `canGoToStep` / `goToStep` / `nextStep` / `prevStep`（app.js:1609-1632）。

(b) `resetUploadForm`（app.js:250-271）删除 `this.currentStep = 1;` 一行，并在 `this.faqFile = null;` 之后加：

```js
      this.originalSelectedAt = null;
      this.faqSelectedAt = null;
      this.originalLocalRefs = [];
      this.faqLocalRefs = [];
```

(c) 新增单文件图片引用扫描 + 移除方法（放在 `_detectImageRefsFrontend` 附近）：

```js
    // 单文件本地图片引用扫描（选中即扫，就地提示）
    async _scanLocalRefs(file) {
      const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
      const htmlRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
      const refs = [];
      const text = await file.text();
      let match;
      while ((match = mdRegex.exec(text)) !== null) {
        if (!/^https?:\/\//i.test(match[1].trim())) refs.push(match[1].trim());
      }
      while ((match = htmlRegex.exec(text)) !== null) {
        if (!/^https?:\/\//i.test(match[1].trim())) refs.push(match[1].trim());
      }
      return [...new Set(refs)];
    },

    clearSelectedFile(type) {
      if (type === 'original') {
        this.originalFile = null;
        this.originalSelectedAt = null;
        this.originalLocalRefs = [];
      } else {
        this.faqFile = null;
        this.faqSelectedAt = null;
        this.faqLocalRefs = [];
      }
    },
```

(d) `handleFileSelect`（app.js:1140-1153）替换选中分支为：

```js
    async handleFileSelect(event, type) {
      const files = event.target.files;
      if (type === 'original' && files[0]) {
        this.originalFile = files[0];
        this.originalSelectedAt = Date.now();
        this.originalLocalRefs = await this._scanLocalRefs(files[0]);
      } else if (type === 'faq' && files[0]) {
        this.faqFile = files[0];
        this.faqSelectedAt = Date.now();
        this.faqLocalRefs = await this._scanLocalRefs(files[0]);
      }
      // 重置 input.value，确保下次选"相同文件"也能触发 change 事件
      event.target.value = '';
    },
```

同样修改 `handleDrop`（在文件赋值处同步 set `SelectedAt` + `LocalRefs`，用相同代码模式；找到 handleDrop 中 `this.originalFile = ...` / `this.faqFile = ...` 的赋值行，改为与上面一致的 4 行结构，并把函数改为 `async`）。

(e) `addToBatch`（app.js:428-465）中：

```js
      const imageRefs = await this._detectImageRefsFrontend(
        this.originalFile, this.faqFile
      );
```

替换为（复用已扫描结果，避免重复读文件）：

```js
      const uniqueRefs = [...new Set([...this.originalLocalRefs, ...this.faqLocalRefs])];
      const imageRefs = { hasLocalRefs: uniqueRefs.length > 0, localRefs: uniqueRefs, count: uniqueRefs.length };
```

- [ ] **Step 3: 替换上传视图 HTML（index.html:104-355）**

将 `<!-- ==================== 上传管理 ==================== -->` 起、到批量任务预览注释之前的整块（向导进度条 + Step1 + Step2）替换为：

```html
      <!-- ==================== 上传管理 ==================== -->
      <div x-show="currentView === 'upload'" class="fade-in">
        <div class="page-header">
          <h1 class="page-title">上传管理</h1>
          <p class="page-subtitle">选择原始文档与 FAQ 文档，比对确认后加入批次</p>
        </div>

        <div class="upload-columns">
          <!-- 左栏：原始文档 -->
          <section class="upload-column">
            <header class="upload-column__header">
              <span class="file-badge file-badge--original">原</span>
              <div>
                <h3 class="upload-column__title">① 原始文档</h3>
                <p class="upload-column__subtitle">唯一权威源（.md 格式）</p>
              </div>
            </header>

            <div class="drop-zone"
                 :class="{ 'dragover': dragover.original, 'has-file': originalFile }"
                 @drop="handleDrop($event, 'original')"
                 @dragover="handleDragOver($event, 'original')"
                 @dragleave="handleDragLeave('original')"
                 @click="$refs.originalInput.click()">
              <input type="file" x-ref="originalInput" accept=".md" class="hidden"
                     @change="handleFileSelect($event, 'original')">
              <div x-show="!originalFile">
                <svg class="w-10 h-10 mx-auto mb-3" style="color: var(--gray-400)" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"/>
                </svg>
                <p class="drop-text">拖拽文件到此处，或 <span style="color: var(--accent); font-weight: 500">点击选择</span></p>
                <p class="drop-hint">仅支持 .md 文件</p>
              </div>
              <p x-show="originalFile" class="drop-text" style="color: var(--success)">已选择，可点击重新选择</p>
            </div>

            <!-- 文件卡片：完整文件名换行展示，供比对确认 -->
            <div x-show="originalFile" class="file-card">
              <div class="file-card__head">
                <span class="file-badge file-badge--original">原</span>
                <button class="file-card__remove" @click="clearSelectedFile('original')" title="移除文件">✕</button>
              </div>
              <p class="file-card__name" x-text="originalFile && originalFile.name"></p>
              <p class="file-card__meta">
                <span x-text="originalFile ? (originalFile.size / 1024).toFixed(1) + ' KB' : ''"></span>
                <span x-text="originalSelectedAt ? '选择于 ' + formatTime(originalSelectedAt) : ''"></span>
              </p>
              <p x-show="originalLocalRefs.length > 0" class="file-card__hint">
                检测到 <span x-text="originalLocalRefs.length"></span> 处本地图片引用，建议在下方添加图片目录
              </p>
            </div>

            <!-- 图片目录（可选） -->
            <div class="mt-4 pt-4" style="border-top: 1px solid var(--border)">
              <div class="flex items-center gap-3 mb-2">
                <span class="text-sm font-medium" style="color: var(--text-secondary)">图片目录（可选）</span>
                <button type="button" @click="$refs.originalDirInput.click()" class="btn-secondary text-sm">选择目录</button>
              </div>
              <input type="file" x-ref="originalDirInput" webkitdirectory directory multiple class="hidden"
                     @change="handleDirectorySelect($event, 'original')">
              <div x-show="originalDirPacking" class="mt-2 p-3 rounded-lg" style="background: var(--accent-soft)">
                <div class="flex items-center gap-2">
                  <span class="loader loader-sm"></span>
                  <span class="text-sm" style="color: var(--accent)" x-text="originalDirPackingStatus"></span>
                </div>
              </div>
              <div x-show="originalImageFiles.length > 0" class="mt-2">
                <div class="file-item">
                  <span class="flex-1 truncate font-medium" style="color: var(--accent)"
                        x-text="'图片目录: ' + originalDirectoryFiles.length + ' 个文件'"></span>
                  <span class="text-xs" style="color: var(--text-tertiary)"
                        x-text="(originalImageFiles[0].size / 1024 / 1024).toFixed(1) + ' MB'"></span>
                  <button @click="originalImageFiles = []; originalDirectoryFiles = [];" style="color: var(--danger)" class="ml-2">✕</button>
                </div>
              </div>
            </div>
          </section>

          <!-- 右栏：FAQ 文档 -->
          <section class="upload-column">
            <header class="upload-column__header">
              <span class="file-badge file-badge--faq">FAQ</span>
              <div>
                <h3 class="upload-column__title">② FAQ 文档</h3>
                <p class="upload-column__subtitle">待验证文档（.md 格式）</p>
              </div>
            </header>

            <div class="drop-zone"
                 :class="{ 'dragover': dragover.faq, 'has-file': faqFile }"
                 @drop="handleDrop($event, 'faq')"
                 @dragover="handleDragOver($event, 'faq')"
                 @dragleave="handleDragLeave('faq')"
                 @click="$refs.faqInput.click()">
              <input type="file" x-ref="faqInput" accept=".md" class="hidden"
                     @change="handleFileSelect($event, 'faq')">
              <div x-show="!faqFile">
                <svg class="w-10 h-10 mx-auto mb-3" style="color: var(--gray-400)" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"/>
                </svg>
                <p class="drop-text">拖拽文件到此处，或 <span style="color: var(--accent); font-weight: 500">点击选择</span></p>
                <p class="drop-hint">仅支持 .md 文件</p>
              </div>
              <p x-show="faqFile" class="drop-text" style="color: var(--success)">已选择，可点击重新选择</p>
            </div>

            <div x-show="faqFile" class="file-card">
              <div class="file-card__head">
                <span class="file-badge file-badge--faq">FAQ</span>
                <button class="file-card__remove" @click="clearSelectedFile('faq')" title="移除文件">✕</button>
              </div>
              <p class="file-card__name" x-text="faqFile && faqFile.name"></p>
              <p class="file-card__meta">
                <span x-text="faqFile ? (faqFile.size / 1024).toFixed(1) + ' KB' : ''"></span>
                <span x-text="faqSelectedAt ? '选择于 ' + formatTime(faqSelectedAt) : ''"></span>
              </p>
              <p x-show="faqLocalRefs.length > 0" class="file-card__hint">
                检测到 <span x-text="faqLocalRefs.length"></span> 处本地图片引用，建议在下方添加图片目录
              </p>
            </div>

            <div class="mt-4 pt-4" style="border-top: 1px solid var(--border)">
              <div class="flex items-center gap-3 mb-2">
                <span class="text-sm font-medium" style="color: var(--text-secondary)">图片目录（可选）</span>
                <button type="button" @click="$refs.faqDirInput.click()" class="btn-secondary text-sm">选择目录</button>
              </div>
              <input type="file" x-ref="faqDirInput" webkitdirectory directory multiple class="hidden"
                     @change="handleDirectorySelect($event, 'faq')">
              <div x-show="faqDirPacking" class="mt-2 p-3 rounded-lg" style="background: var(--accent-soft)">
                <div class="flex items-center gap-2">
                  <span class="loader loader-sm"></span>
                  <span class="text-sm" style="color: var(--accent)" x-text="faqDirPackingStatus"></span>
                </div>
              </div>
              <div x-show="faqImageFiles.length > 0" class="mt-2">
                <div class="file-item">
                  <span class="flex-1 truncate font-medium" style="color: var(--accent)"
                        x-text="'图片目录: ' + faqDirectoryFiles.length + ' 个文件'"></span>
                  <span class="text-xs" style="color: var(--text-tertiary)"
                        x-text="(faqImageFiles[0].size / 1024 / 1024).toFixed(1) + ' MB'"></span>
                  <button @click="faqImageFiles = []; faqDirectoryFiles = [];" style="color: var(--danger)" class="ml-2">✕</button>
                </div>
              </div>
            </div>
          </section>
        </div>

        <!-- 同名警示 -->
        <div x-show="originalFile && faqFile && originalFile.name === faqFile.name" class="upload-warning">
          ⚠ 两个文件名相同，请确认没有选错
        </div>

        <!-- 加入批次 -->
        <div class="upload-actions">
          <p x-show="!originalFile || !faqFile" class="text-xs" style="color: var(--text-tertiary)"
             x-text="!originalFile && !faqFile ? '请先选择原始文档与 FAQ 文档' : (!originalFile ? '还缺原始文档' : '还缺 FAQ 文档')"></p>
          <button @click="addToBatch()"
                  :disabled="loading || !originalFile || !faqFile"
                  class="btn-primary">
            <span x-show="loading" class="loader loader-sm loader-white"></span>
            <span x-text="loading ? (uploadStatus || '正在添加...') : '加入批次'"></span>
          </button>
        </div>

      </div>
```

- [ ] **Step 4: 上传双栏 CSS（style.css 末尾追加）**

```css
/* --- Upload Dual Columns --- */
.upload-columns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
}

@media (max-width: 900px) {
  .upload-columns { grid-template-columns: 1fr; }
}

.upload-column {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  padding: 20px;
  box-shadow: var(--shadow-sm);
}

.upload-column__header {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}

.upload-column__title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.upload-column__subtitle {
  font-size: 12px;
  color: var(--text-tertiary);
}

.file-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: #fff;
  flex-shrink: 0;
}

.file-badge--original { background: var(--accent); }
.file-badge--faq      { background: var(--brand); }

.file-card {
  margin-top: 12px;
  padding: 12px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
}

.file-card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}

.file-card__remove {
  border: none;
  background: transparent;
  color: var(--danger);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 6px;
}

/* 核心确认体验：完整文件名换行展示，禁止截断 */
.file-card__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-all;
  white-space: normal;
  line-height: 1.5;
}

.file-card__meta {
  display: flex;
  gap: 12px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.file-card__hint {
  margin-top: 8px;
  font-size: 12px;
  color: var(--warning);
}

.upload-warning {
  margin-top: 16px;
  padding: 10px 16px;
  border-radius: var(--radius-lg);
  background: var(--warning-soft);
  border: 1px solid var(--warning);
  color: var(--warning);
  font-size: 13px;
  font-weight: 500;
}

.upload-actions {
  margin-top: 20px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
}
```

- [ ] **Step 5: 死代码清理（先 grep 验证再删）**

Run: `grep -nE 'currentStep|stepConfig|totalSteps|getStepStatus|canGoToStep|goToStep|nextStep|prevStep|imageRefsDetected|detectedImageRefs|skipImageWarning' public/index.html`
Expected: 无输出（向导 HTML 已被替换）。

确认后删除 app.js 中不再被 HTML 引用的：`imageRefsDetected` / `detectedImageRefs` 状态、`skipImageWarning()` 方法、`_detectImageRefsFrontend()` 方法（已由 `_scanLocalRefs` 取代）。

再 Run: `grep -nE 'createTask|uploadImagesForTask|validateImages\(|finishTaskCreation|imageValidationResult|imageValidating' public/index.html`
若无输出，则一并删除 app.js 的 `createTask` / `uploadImagesForTask` / `validateImages` / `finishTaskCreation` 方法及 `imageValidationResult` / `imageValidating` / `currentTaskId` 状态（旧单任务流已被批次流完全取代）；若有输出（仍被引用），保留不删并在提交信息注明。

最后 Run: `grep -nE 'currentStep|_detectImageRefsFrontend|skipImageWarning' public/js/app.js`
Expected: 无输出。

- [ ] **Step 6: 手动验证**

`npm run dev`：
- 双栏并列；分别选文件后卡片显示完整文件名（选一个超长文件名验证换行不截断）
- 两栏选同名文件 → 黄色警示出现
- 只选一个文件 → 加入批次按钮置灰且提示缺哪个
- 双文件齐备 → 加入批次成功，双栏清空，批次面板出现
- 选含本地图片引用的 md（可用 `test-files/` 自造）→ 该栏卡片下方出现引用提示
- 图片目录选择 → JSZip 打包提示正常

- [ ] **Step 7: 提交**

```bash
git add public/index.html public/js/app.js public/css/style.css
git commit -m "feat(ui): 上传管理重构为单页双栏，文件名完整并列展示供比对确认"
```

---

### Task 7: 批次列表「原 ⇄ FAQ」配对展示

**Files:**
- Modify: `public/index.html:368-399`（批量任务列表条目）
- Modify: `public/css/style.css`（batch-item 样式）

- [ ] **Step 1: 替换批次条目 HTML**

index.html:368-399（`<div class="space-y-3 mt-4">` 整块）替换为：

```html
          <div class="space-y-3 mt-4">
            <template x-for="(task, index) in batchTasks" :key="task.id">
              <div class="batch-item">
                <span class="batch-item__index" x-text="'#' + (index + 1)"></span>
                <div class="flex-1 min-w-0">
                  <div class="batch-item__pair">
                    <span class="file-badge file-badge--original">原</span>
                    <span class="batch-item__name" x-text="task.originalFile.name"></span>
                    <span class="batch-item__arrow">⇄</span>
                    <span class="file-badge file-badge--faq">FAQ</span>
                    <span class="batch-item__name" x-text="task.faqFile.name"></span>
                  </div>
                  <div class="flex items-center gap-3 mt-1 flex-wrap">
                    <span class="text-xs" style="color: var(--text-tertiary)"
                          x-text="(task.originalFile.size / 1024).toFixed(0) + 'KB + ' + (task.faqFile.size / 1024).toFixed(0) + 'KB'"></span>
                    <span x-show="task.originalImageFiles.length > 0 || task.faqImageFiles.length > 0"
                          class="text-xs" style="color: var(--accent)"
                          x-text="'📁 ' + (task.originalImageFiles.length + task.faqImageFiles.length) + ' 张图片'"></span>
                    <span x-show="task.imageRefs.hasLocalRefs && task.originalImageFiles.length === 0 && task.faqImageFiles.length === 0"
                          class="text-xs" style="color: var(--warning)"
                          x-text="'⚠ 检测到 ' + task.imageRefs.count + ' 个图片引用未上传'"></span>
                    <span class="text-xs" style="color: var(--success)">✓ 就绪</span>
                  </div>
                </div>
                <button @click="removeFromBatch(index)" style="color: var(--danger)" class="ml-2 flex-shrink-0" title="移除">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
                  </svg>
                </button>
              </div>
            </template>
          </div>
```

- [ ] **Step 2: batch-item CSS（style.css 末尾追加）**

```css
/* --- Batch Pair Items --- */
.batch-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 16px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
}

.batch-item__index {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  flex-shrink: 0;
  padding-top: 2px;
}

.batch-item__pair {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 完整文件名换行，修复原 truncate 挤压 */
.batch-item__name {
  font-size: 13px;
  color: var(--text-primary);
  word-break: break-all;
  white-space: normal;
}

.batch-item__arrow {
  color: var(--text-tertiary);
  font-size: 13px;
  flex-shrink: 0;
}
```

- [ ] **Step 3: 批量分析进度条目同步修复截断**

index.html:461 `<span class="text-sm truncate flex-1" x-text="task.originalFile.name"></span>` 改为：

```html
                <span class="text-sm flex-1" style="word-break: break-all;" x-text="task.originalFile.name"></span>
```

- [ ] **Step 4: 手动验证 + 提交**

`npm run dev`：加入 2+ 个批次条目（含超长文件名），确认「原 ⇄ FAQ」配对展示、换行完整、单条移除正常。

```bash
git add public/index.html public/css/style.css
git commit -m "feat(ui): 批次列表改为「原⇄FAQ」配对展示，修复文件名截断"
```

---

### Task 8: 「需要处理」卡片 + 一键重试链（P1+P2）

**Files:**
- Modify: `public/js/app.js`（displayStatus 系列 helper、retryAnalysis、nowTick、删除旧 statusClass/statusText）
- Modify: `public/index.html:521-532, 548-570, 588-657`（列表徽章、详情头、指示器区块）
- Modify: `public/css/style.css`（badge-needs_attention、attention-card、status-dot）

- [ ] **Step 1: app.js 加 nowTick 秒级时钟 + lastRefreshedAt**

状态区加：

```js
    nowTick: Date.now(),
    lastRefreshedAt: null,
```

`init()`（app.js:88-92）内加：

```js
      setInterval(() => { this.nowTick = Date.now(); }, 1000);
```

`loadTasks`（app.js:164-174）成功分支 `this.tasks = data.tasks || [];` 之后加：

```js
          this.lastRefreshedAt = Date.now();
```

`startPolling` 的 poll 回调中 `if (this.selectedTaskId === taskId) { this.currentTask = data.task; }` 之后加：

```js
          this.lastRefreshedAt = Date.now();
```

- [ ] **Step 2: app.js 用派生状态 helper 替换 statusClass/statusText**

删除 `statusClass`（app.js:1420-1429）与 `statusText`（app.js:1432-1445），原位置替换为：

```js
    // 展示状态派生（纯函数在 taskDisplay.js，绝不回写后端状态）
    displayStatus(task) {
      return window.TaskDisplay.deriveDisplayStatus(task);
    },

    displayBadgeClass(task) {
      const map = {
        pending: 'badge-pending',
        queued: 'badge-queued',
        analyzing: 'badge-analyzing',
        needs_attention: 'badge-attention',
        completed: 'badge-completed',
        failed: 'badge-failed',
      };
      return map[this.displayStatus(task)] || 'badge-pending';
    },

    displayStatusText(task) {
      const ds = this.displayStatus(task);
      let text = window.TaskDisplay.displayStatusMeta(ds).label;
      if (ds === 'queued') {
        const pos = window.TaskDisplay.resolveQueuePosition(task, this.tasks);
        if (typeof pos === 'number') text += ` (第${pos + 1}位)`;
      }
      if (ds === 'analyzing') {
        const el = window.TaskDisplay.formatElapsed(task && task.triggeredAt, this.nowTick);
        if (el) text += ' · ' + el;
      }
      return text;
    },
```

- [ ] **Step 3: app.js 加 retryAnalysis（重试 = 放弃 → 重新触发）**

放在 `abortTask` 之后：

```js
    // 一键重试：先放弃当前进程，成功后重新触发；放弃失败则中止并提示
    async retryAnalysis(taskId) {
      const ok = await this.appConfirm(
        '将先终止当前分析进程，然后重新触发分析。任务数据不会丢失。',
        { title: '重试分析？', confirmText: '重试' }
      );
      if (!ok) return;
      try {
        const res = await this.apiFetch(`/api/tasks/${taskId}/abort`, { method: 'POST' });
        const data = await res.json();
        if (!data.success) {
          this.appAlert('放弃当前进程失败：' + (data.error || '未知错误') + '，已中止重试', '重试失败');
          return;
        }
      } catch (e) {
        this.appAlert('放弃当前进程失败：' + e.message + '，已中止重试', '重试失败');
        return;
      }
      await this.triggerAnalysis(taskId);
    },
```

- [ ] **Step 4: 更新 index.html 徽章与状态点调用**

(a) index.html:524 `:class="'status-dot-' + task.status"` 改为 `:class="'status-dot-' + displayStatus(task)"`
(b) index.html:529 `:class="statusClass(task.status)" x-text="statusText(task.status, task.queuePosition)"` 改为 `:class="displayBadgeClass(task)" x-text="displayStatusText(task)"`
(c) index.html:552 `:class="statusClass(currentTask && currentTask.status)" x-text="statusText(currentTask && currentTask.status, currentTask && currentTask.queuePosition)"` 改为 `:class="displayBadgeClass(currentTask)" x-text="displayStatusText(currentTask)"`

Run: `grep -nE 'statusClass\(|statusText\(' public/index.html`
Expected: 无输出。

- [ ] **Step 5: 重写详情页指示器区块（index.html:588-657）**

将「队列等待指示器」和「运行中指示器」两块整体替换为：

```html
                  <!-- 队列等待指示器 -->
                  <div x-show="currentTask && displayStatus(currentTask) === 'queued'" class="analyzing-indicator">
                    <div class="pulse-container">
                      <div class="pulse-ring" style="border-color: var(--accent);"></div>
                      <div class="pulse-ring delay-1" style="border-color: var(--accent);"></div>
                      <div class="pulse-core" style="background: var(--accent);"></div>
                    </div>
                    <p class="text-sm font-medium mt-4" style="color: var(--text-secondary)">任务正在排队等待...</p>
                    <p class="text-xs mt-1" style="color: var(--text-tertiary)"
                       x-text="(() => { const pos = window.TaskDisplay.resolveQueuePosition(currentTask, tasks); return typeof pos === 'number' ? '当前排在第 ' + (pos + 1) + ' 位，前方任务完成后将自动开始' : '等待 Agent 空闲后将自动开始分析'; })()"></p>
                  </div>

                  <!-- 运行中指示器（无异常） -->
                  <div x-show="currentTask && displayStatus(currentTask) === 'analyzing'" class="analyzing-indicator">
                    <div class="pulse-container">
                      <div class="pulse-ring"></div>
                      <div class="pulse-ring delay-1"></div>
                      <div class="pulse-core"></div>
                    </div>
                    <p class="text-sm font-medium mt-4" style="color: var(--text-secondary)">
                      正在分析中...
                      <span x-show="currentTask && currentTask.triggeredAt"
                            x-text="'已运行 ' + window.TaskDisplay.formatElapsed(currentTask.triggeredAt, nowTick)"></span>
                    </p>
                    <p class="text-xs mt-1" style="color: var(--text-tertiary)">请耐心等待，分析完成后将自动显示结果</p>
                  </div>

                  <!-- 需要处理卡片（analyzing + failReason，进程已退出但任务未标记失败） -->
                  <div x-show="currentTask && displayStatus(currentTask) === 'needs_attention'" class="attention-card">
                    <div class="flex items-center gap-2 mb-2">
                      <span class="text-base">⚠️</span>
                      <span class="text-sm font-semibold" style="color: var(--warning)">需要处理</span>
                      <span class="text-xs px-2 py-0.5 rounded-full attention-card__tag"
                            x-text="currentTask && (currentTask.failCategory || 'error')"></span>
                    </div>
                    <p class="text-sm" style="color: var(--text-primary)">
                      分析进程已退出，任务未被标记失败，可安全重试。
                    </p>
                    <p class="text-xs mt-1" style="color: var(--text-secondary)" x-text="currentTask && currentTask.failReason"></p>

                    <!-- 诊断详情（可折叠） -->
                    <button class="attention-card__toggle" @click="diagnosticsOpen = !diagnosticsOpen"
                            x-text="diagnosticsOpen ? '收起诊断详情 ▲' : '展开诊断详情 ▼'"></button>
                    <div x-show="diagnosticsOpen" class="mt-2">
                      <div x-show="currentTask && currentTask.cliExitCode != null" class="text-xs mt-1" style="color: var(--text-tertiary)">
                        退出码: <span x-text="currentTask && currentTask.cliExitCode"></span>
                      </div>
                      <div x-show="currentTask && currentTask.agentReturnStatus" class="text-xs mt-1" style="color: var(--text-tertiary)">
                        Agent 状态: <span x-text="currentTask && currentTask.agentReturnStatus"></span>
                      </div>
                      <div x-show="currentTask && currentTask.terminalError" class="text-xs mt-1" style="color: var(--text-tertiary)">
                        终态错误: <span x-text="currentTask && currentTask.terminalError"></span>
                      </div>
                      <div x-show="currentTask && currentTask.cliStderr" class="mt-3">
                        <p class="text-xs font-medium mb-1" style="color: var(--text-tertiary)">CLI 错误输出:</p>
                        <pre class="text-xs p-2 rounded overflow-x-auto whitespace-pre-wrap break-all attention-card__pre"
                             x-text="currentTask && currentTask.cliStderr"></pre>
                      </div>
                      <div x-show="currentTask && currentTask.cliRawStdout" class="mt-2">
                        <p class="text-xs font-medium mb-1" style="color: var(--text-tertiary)">CLI 原始输出:</p>
                        <pre class="text-xs p-2 rounded overflow-x-auto whitespace-pre-wrap break-all attention-card__pre"
                             x-text="currentTask && currentTask.cliRawStdout"></pre>
                      </div>
                      <div x-show="currentTask && currentTask.missingOutputs && currentTask.missingOutputs.length > 0"
                           class="text-xs mt-2" style="color: var(--text-tertiary)">
                        缺失产物: <span x-text="currentTask && currentTask.missingOutputs && currentTask.missingOutputs.join(', ')"></span>
                      </div>
                    </div>

                    <!-- 操作按钮就地放置（P2 修复） -->
                    <div class="flex gap-2 mt-4">
                      <button @click="retryAnalysis(currentTask.id)" class="btn-primary text-xs px-3 py-1.5">重试分析</button>
                      <button @click="abortTask()" class="btn-secondary text-xs px-3 py-1.5" style="color: var(--danger)">放弃任务</button>
                    </div>
                  </div>
```

同时在 app.js 状态区加：

```js
    diagnosticsOpen: false,
```

并在 `selectTask` 开头（`this.moreFilesOpen = false;` 之后）加 `this.diagnosticsOpen = false;`。

- [ ] **Step 6: 相关 CSS（style.css 末尾追加）**

```css
/* --- Needs Attention Card --- */
.attention-card {
  max-width: 640px;
  margin: 24px auto;
  padding: 20px;
  text-align: left;
  background: var(--warning-soft);
  border: 1px solid var(--warning);
  border-radius: var(--radius-lg);
}

.attention-card__tag {
  background: var(--warning-soft);
  color: var(--warning);
  border: 1px solid var(--warning);
}

.attention-card__toggle {
  margin-top: 10px;
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}

.attention-card__pre {
  background: var(--bg-base);
  color: var(--text-secondary);
  border: 1px solid var(--border);
  max-height: 150px;
  overflow-y: auto;
}

/* 徽章：需要处理（橙色，无脉冲） */
.badge-attention {
  background: var(--warning-soft);
  color: var(--warning);
}

/* 状态点：需要处理（橙色常亮，停止 blink） */
.status-dot-needs_attention {
  background: var(--warning);
  animation: none;
}
```

- [ ] **Step 7: 手动验证（mock meta）**

`npm run dev`，选一个已有任务，浏览器控制台注入 mock：

```js
// 在 Alpine 组件上模拟 needs_attention
const el = document.querySelector('[x-data]'); const app = Alpine.$data(el);
app.currentTask = { ...app.currentTask, status: 'analyzing', failReason: '模拟：CLI exit 1', failCategory: 'cli_error', cliExitCode: 1 };
```

Expected：橙色「需要处理」卡片出现（无蓝色脉冲、无红色错误框）、诊断可折叠、卡片内有 [重试分析][放弃任务]。列表徽章同步显示橙色「需要处理」。

- [ ] **Step 8: 提交**

```bash
git add public/js/app.js public/index.html public/css/style.css
git commit -m "feat(ui): 需要处理卡片替代状态矛盾展示，卡片内一键重试/放弃（P1+P2）"
```

---

### Task 9: P3 内联 Agent 选择 / P4 live-dot 真实状态 / P6 时长与更新时间

**Files:**
- Modify: `public/index.html:554-556, 575-576`（详情头 + live-dot）
- Modify: `public/js/app.js:848-855`（sseStatusText 文案）
- Modify: `public/css/style.css`（live-dot 三态）

（P5 排位已在 Task 8 Step 2/5 通过 `resolveQueuePosition` 落地；queue_full 文案已在批量进度条目中存在。）

- [ ] **Step 1: 详情头内联 agent 选择器（P3）**

index.html:554-556 的按钮区替换为：

```html
                  <div class="flex items-center gap-2">
                    <select x-show="currentTask && (currentTask.status === 'pending' || currentTask.status === 'failed')"
                            x-model="selectedAgent" class="detail-agent-select" title="选择分析 Agent">
                      <template x-for="agent in agents" :key="agent.id">
                        <option :value="agent.id" x-text="agent.name"></option>
                      </template>
                    </select>
                    <button x-show="currentTask && currentTask.status === 'pending'" @click="triggerAnalysis(currentTask.id)" class="btn-primary text-xs px-3 py-1.5">开始分析</button>
                    <button x-show="currentTask && currentTask.status === 'failed'" @click="triggerAnalysis(currentTask.id)" class="btn-danger text-xs px-3 py-1.5">重试</button>
                    <button x-show="currentTask && currentTask.status !== 'analyzing' && currentTask.status !== 'queued'" @click="deleteTask(currentTask.id)" class="p-1.5 rounded-lg transition" style="color: var(--danger)" title="删除">
                      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/>
                      </svg>
                    </button>
                  </div>
```

CSS（style.css 末尾追加）：

```css
.detail-agent-select {
  font-size: 12px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-primary);
  max-width: 160px;
}
```

（`triggerAnalysis` 本就读 `this.selectedAgent`，选择器直接绑定它即完成统一，无需改函数。）

- [ ] **Step 2: live-dot 绑定 SSE 真实状态（P4）**

index.html:576 `<span class="live-dot"></span>` 改为：

```html
                  <span class="live-dot" :class="'live-dot--' + (sseStatus || 'disconnected')"></span>
```

style.css 中找到 `.live-dot`（约 1684 行）块，替换为：

```css
.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--gray-400);
  flex-shrink: 0;
}

.live-dot--connected {
  background: var(--success);
  animation: liveDotPulse 1.5s ease-in-out infinite;
}

.live-dot--connecting,
.live-dot--error {
  background: var(--warning);
}

.live-dot--disconnected {
  background: var(--gray-400);
  animation: none;
}

@keyframes liveDotPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
```

（若原 `.live-dot` 附带其他 keyframes/伪元素规则，一并删除替换。）

- [ ] **Step 3: sseStatusText 文案对齐规格**

app.js:848-855 替换为：

```js
    sseStatusText() {
      switch (this.sseStatus) {
        case 'connecting': return '连接中';
        case 'connected':  return '实时';
        case 'error':      return '重连中';
        default:           return '已断开';
      }
    },
```

- [ ] **Step 4: 结果页「更新于 Xs 前」（P6 后半）**

index.html 结果 Tab 的已完成区块开头（`<div x-show="currentTask && currentTask.status === 'completed'">` 内首行，约第 681 行）加入：

```html
                    <p class="text-xs text-right mb-2" style="color: var(--text-tertiary)"
                       x-show="lastRefreshedAt"
                       x-text="'更新于 ' + Math.max(0, Math.floor((nowTick - lastRefreshedAt) / 1000)) + 's 前'"></p>
```

- [ ] **Step 5: 手动验证 + 提交**

`npm run dev`：
- pending 任务详情头出现 agent 下拉，切换后触发分析用所选 agent（网络面板确认 agentId）
- 打开实时会话 Tab：连接成功绿点脉冲+「实时」；停掉 dev server 模拟断连 → 橙点「重连中」
- analyzing 任务徽章带「· MM:SS」每秒递增；completed 任务结果页右上「更新于 Xs 前」

```bash
git add public/index.html public/js/app.js public/css/style.css
git commit -m "feat(ui): 内联 agent 选择、live-dot 实时状态、运行时长与更新时间（P3/P4/P6）"
```

---

### Task 10: 导航一致性 + 全量回归

**Files:**
- Modify: `public/index.html:61`（上传管理导航）

- [ ] **Step 1: 上传管理导航统一 switchView**

index.html:61 `@click="currentView='upload'"` 改为 `@click="switchView('upload')"`。
同样检查 index.html:417（批次面板「添加更多任务」按钮 `@click="currentView='upload'"`）改为 `@click="switchView('upload')"`。

Run: `grep -n "currentView='upload'" public/index.html`
Expected: 无输出（`currentView === 'upload'` 的 x-show 条件保留，不受影响）。

- [ ] **Step 2: 单测全量回归**

Run: `npx jest tests/unit/`
Expected: `taskDisplay.test.js`、`batchAnalyzer.test.js` 及其他既有单测 PASS（`npm test` 中既有的 integration 失败项与本次无关，不处理）。

- [ ] **Step 3: 手动回归清单（npm run dev）**

- 认证：输入 API Key 登录/退出
- 主题：三态切换 + 刷新持久化 + 系统跟随；所有页面无白底残留
- 上传：双栏选择 → 文件卡片完整文件名 → 同名警示 → 加入批次 → 批次「原⇄FAQ」配对 → 移除条目
- 批量：选 agent → 开始分析 → 上传/触发逐条状态 → 429 时 queue_full 提示
- 任务：列表徽章六态（含橙色需要处理）、排队位次、分析中时长递增
- 需要处理卡片：mock 验证（Task 8 Step 7 方法）重试链（放弃→触发）与放弃
- 实时会话：live-dot 三态、消息流、发送消息
- 弹窗/Toast：删除任务红色确认、toast 右上堆叠
- 设置：agent 增删改保存
- 窗口缩至 900px 以下：双栏折单栏，不破版

- [ ] **Step 4: E2E 标准对验证**

上传 `test-files/original.md` + `test-files/faq.md` → 触发分析 → 等待 5–15 分钟 → 确认 3 文件产出（revised-faq.md / analysis-report.md / score-summary.json）与评分仪表盘正常渲染。

- [ ] **Step 5: 最终提交**

```bash
git add -A public/ tests/unit/
git commit -m "feat(ui): 导航一致性修复，UI/UX 重设计全量回归通过"
```

---

## 自查记录（writing-plans Self-Review）

- **规格覆盖**：§2 主题 → Task 2/3；§3 上传重构 → Task 6/7；§4 P1–P6 → Task 1/8/9；§5 弹窗/Toast/导航 → Task 4/5/10；§6 测试 → Task 1 + Task 10；§7 红线 → 各任务约束段。
- **占位符扫描**：无 TBD/TODO；所有代码步骤含完整代码。
- **类型一致性**：`TaskDisplay.deriveDisplayStatus/displayStatusMeta/resolveQueuePosition/formatElapsed` 命名在 Task 1（定义）、Task 8（displayStatus helpers 与指示器）、Task 9（无直接引用）间一致；`appAlert/appConfirm/_showToast(message, type)` 签名在 Task 4/5/8 一致；`file-badge--original/--faq` 类在 Task 6/7 一致。
