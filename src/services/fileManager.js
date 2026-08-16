const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const AdmZip = require('adm-zip');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('fileManager');

class FileManager {
  constructor() {
    this.dataDir = config.dataDir;
    // per-task 的 meta 写入串行化链，key=taskId, value=Promise
    this._metaWriteChain = new Map();
    this._ensureDir(this.dataDir);
  }

  _ensureDir(dir) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  generateTaskId() {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    // 修复严重 bug：用 existing.length + 1 会在任务被删除后造成 ID 复用，
    // 新任务覆盖既有成功任务的 meta/产物（用户感知是"删了 abort 任务把成功的也删了"）
    // 正确做法：取当前已存在的最大序号 + 1，确保 ID 单调递增不复用
    const existing = fs.readdirSync(this.dataDir)
      .filter(d => d.startsWith(`task-${date}-`));
    let maxSeq = 0;
    for (const dir of existing) {
      const m = dir.match(/^task-\d{8}-(\d{3,})$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxSeq) maxSeq = n;
      }
    }
    // 额外防御：扫描已使用过但被删除的 .id-history 记录（如果存在），避免与历史冲突
    const historyFile = path.join(this.dataDir, '.id-history.json');
    try {
      if (fs.existsSync(historyFile)) {
        const history = JSON.parse(fs.readFileSync(historyFile, 'utf-8'));
        const datePrefix = `task-${date}-`;
        for (const id of history.usedIds || []) {
          if (id.startsWith(datePrefix)) {
            const m = id.match(/^task-\d{8}-(\d{3,})$/);
            if (m) {
              const n = parseInt(m[1], 10);
              if (n > maxSeq) maxSeq = n;
            }
          }
        }
      }
    } catch (_) { /* 历史文件损坏不阻塞业务，继续用最大目录序号 */ }

    const seq = String(maxSeq + 1).padStart(3, '0');
    const newId = `task-${date}-${seq}`;

    // 写入 history，将来即使 newId 对应的目录被删除，下次仍不会复用
    try {
      let history = { usedIds: [] };
      if (fs.existsSync(historyFile)) {
        history = JSON.parse(fs.readFileSync(historyFile, 'utf-8'));
      }
      if (!Array.isArray(history.usedIds)) history.usedIds = [];
      if (!history.usedIds.includes(newId)) history.usedIds.push(newId);
      // 保留最近 1000 条，防止文件无限增长
      if (history.usedIds.length > 1000) history.usedIds = history.usedIds.slice(-1000);
      fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
    } catch (e) {
      log.warn('[FileManager] 写入 .id-history.json 失败（已忽略）:', e.message);
    }

    return newId;
  }

  createTask(taskId, originalName, faqName) {
    const taskDir = path.join(this.dataDir, taskId);
    this._ensureDir(taskDir);
    this._ensureDir(path.join(taskDir, 'images'));
    this._ensureDir(path.join(taskDir, 'output'));

    const meta = {
      id: taskId,
      status: 'pending',
      createdAt: new Date().toISOString(),
      originalDoc: originalName,
      faqDoc: faqName,
      imageCount: 0,
      triggeredAt: null,
      completedAt: null,
      serverPath: path.join(this.dataDir, taskId)
    };

    this._writeMeta(taskId, meta);
    return meta;
  }

  _writeMeta(taskId, meta) {
    const metaPath = path.join(this.dataDir, taskId, 'meta.json');
    // 原子写：先写临时文件再 rename，避免并发读（dispatch getMeta / 前端轮询）看到截断的 JSON
    const tmpPath = metaPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf-8');
    fs.renameSync(tmpPath, metaPath);
  }

  async getMeta(taskId) {
    const metaPath = path.join(this.dataDir, taskId, 'meta.json');
    try {
      const raw = await fsPromises.readFile(metaPath, 'utf-8');
      return JSON.parse(raw);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async updateMeta(taskId, updates) {
    // 串行化同一 task 的 meta 写入，避免并发读-改-写竞态（TOCTOU）
    // 每个 task 维护一个 Promise 链，后续更新 await 前一个完成后再执行
    const prev = this._metaWriteChain.get(taskId) || Promise.resolve();
    const next = prev.then(async () => {
      const meta = await this.getMeta(taskId);
      if (!meta) return null;
      Object.assign(meta, updates);
      this._writeMeta(taskId, meta);
      return meta;
    }).catch(async (err) => {
      // 前一个链出错不应阻塞当前更新，独立重试
      const meta = await this.getMeta(taskId);
      if (!meta) return null;
      Object.assign(meta, updates);
      this._writeMeta(taskId, meta);
      return meta;
    });
    this._metaWriteChain.set(taskId, next);
    return next;
  }

  async listTasks() {
    try {
      const dirs = await fsPromises.readdir(this.dataDir);
      const taskDirs = dirs.filter(d => d.startsWith('task-'));
      const metas = await Promise.all(
        taskDirs.map(d => this.getMeta(d).catch(() => null))
      );
      return metas
        .filter(Boolean)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    } catch (e) {
      // P1 修复：dataDir ENOENT 不再静默返回空
      // 构造函数 _ensureDir 已保证启动期目录存在，运行期 ENOENT = 挂载丢失/外部删除
      // 静默返空会让用户以为"任务消失了"，必须暴露为错误，便于路由层返 503
      if (e.code === 'ENOENT') {
        const err = new Error(`Data directory missing at runtime: ${this.dataDir}`);
        err.code = 'EDATADIR_MISSING';
        err.userVisible = true;
        throw err;
      }
      throw e;
    }
  }

  getTaskDir(taskId) {
    return path.join(this.dataDir, taskId);
  }

  _isValidTaskId(taskId) {
    return /^task-\d{8}-\d{3,}$/.test(taskId);
  }

  /**
   * ZIP 解压公共逻辑：预检查（路径遍历/大小/文件数/压缩比）+ 安全解压
   * 提取自 extractZip / extractZipToDir，消除重复代码
   * @param {string} zipPath - ZIP 文件路径
   * @param {string} destDir - 解压目标目录
   * @param {number} maxSizeMB - 最大解压总大小（MB）
   * @param {number} maxFiles - 最大文件数
   * @param {boolean} preserveStructure - 是否保留 ZIP 内目录结构（true=保留，false=扁平到 destDir）
   * @returns {{imageCount: number}} 解压的图片数量
   */
  _extractZipCommon(zipPath, destDir, maxSizeMB, maxFiles, preserveStructure) {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();
    const MAX_SIZE = maxSizeMB * 1024 * 1024;
    const MAX_SINGLE_FILE = 50 * 1024 * 1024; // 50MB per file
    const MAX_COMPRESSION_RATIO = 50;
    const IMAGE_REGEX = /\.(jpg|jpeg|png|gif|bmp|webp)$/i;

    // 预检查：路径遍历、总大小、文件数、压缩比
    let totalSize = 0;
    let totalCompressedSize = 0;
    let fileCount = 0;
    let imageCount = 0;

    for (const entry of entries) {
      if (entry.isDirectory) continue;

      // 检查 ZIP 内路径遍历
      const entryPath = path.normalize(entry.entryName);
      if (entryPath.startsWith('..') || path.isAbsolute(entryPath)) {
        fs.unlinkSync(zipPath);
        throw new Error('ZIP contains invalid path: ' + entry.entryName);
      }

      totalSize += entry.header.size;
      totalCompressedSize += entry.header.compressedSize || entry.header.size;
      fileCount++;

      if (totalSize > MAX_SIZE) {
        fs.unlinkSync(zipPath);
        throw new Error(`ZIP extraction exceeds size limit (${maxSizeMB}MB)`);
      }

      if (fileCount > maxFiles) {
        fs.unlinkSync(zipPath);
        throw new Error(`ZIP contains too many files (max: ${maxFiles})`);
      }

      if (IMAGE_REGEX.test(entry.entryName)) {
        imageCount++;
      }
    }

    // 压缩比检查（防 zip bomb）
    if (totalCompressedSize > 0 && (totalSize / totalCompressedSize) > MAX_COMPRESSION_RATIO) {
      fs.unlinkSync(zipPath);
      throw new Error('ZIP compression ratio too high (potential zip bomb)');
    }

    // 安全解压：逐文件解压并检查单文件大小
    for (const entry of entries) {
      if (entry.isDirectory) continue;

      // 跳过超大单文件
      if (entry.header.size > MAX_SINGLE_FILE) {
        log.warn(`[ZIP] Skipping oversized file: ${entry.entryName} (${(entry.header.size / 1024 / 1024).toFixed(1)}MB > 50MB)`);
        if (IMAGE_REGEX.test(entry.entryName)) {
          imageCount--;
        }
        continue;
      }

      // 扁平模式：只取文件名，丢弃 ZIP 内目录结构
      const entryName = preserveStructure ? entry.entryName : path.basename(entry.entryName);
      const targetPath = path.join(destDir, entryName);
      const targetDir = path.dirname(targetPath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      fs.writeFileSync(targetPath, entry.getData());
    }

    // 删除临时 zip 文件
    fs.unlinkSync(zipPath);

    return imageCount;
  }

  extractZip(zipPath, destDir, maxSizeMB = 200, maxFiles = 500) {
    // 扁平解压：不保留目录结构，图片计数由公共方法返回
    return this._extractZipCommon(zipPath, destDir, maxSizeMB, maxFiles, false);
  }

  /**
   * 解压目录 ZIP 到指定目录，保留目录结构
   * 用于目录上传模式，解压到 taskDir 以保留 images/subfolder/pic.jpg 结构
   * @param {string} zipPath - ZIP 文件路径
   * @param {string} baseDir - 解压目标目录（taskDir）
   * @param {number} maxSizeMB - 最大解压大小（MB）
   * @param {number} maxFiles - 最大文件数
   * @returns {number} 解压的图片数量
   */
  extractZipToDir(zipPath, baseDir, maxSizeMB = 200, maxFiles = 500) {
    // 保留目录结构解压
    return this._extractZipCommon(zipPath, baseDir, maxSizeMB, maxFiles, true);
  }

  countImages(taskId) {
    const imgDir = path.join(this.dataDir, taskId, 'images');
    if (!fs.existsSync(imgDir)) return 0;
    return this._countImagesRecursive(imgDir);
  }

  /**
   * 递归统计目录中的图片文件数量
   * @param {string} dir - 目录路径
   * @returns {number}
   */
  _countImagesRecursive(dir) {
    let count = 0;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        count += this._countImagesRecursive(path.join(dir, entry.name));
      } else if (/\.(jpg|jpeg|png|gif|bmp|webp)$/i.test(entry.name)) {
        count++;
      }
    }
    return count;
  }

  async checkOutput(taskId) {
    const outputDir = path.join(this.dataDir, taskId, 'output');
    const REQUIRED_FILES = ['revised-faq.md', 'analysis-report.md', 'score-summary.json'];

    let allFiles;
    try {
      allFiles = (await fsPromises.readdir(outputDir)).filter((f) => /\.(md|json)$/i.test(f));
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { hasOutput: false, complete: false, files: [], missing: [...REQUIRED_FILES], coverage: null };
      }
      throw e;
    }

    const missing = REQUIRED_FILES.filter((req) => !allFiles.includes(req));

    let coverage = null;
    try {
      const taskDir = path.join(this.dataDir, taskId);
      const faqFile = path.join(taskDir, 'faq.md');
      const revisedFile = path.join(outputDir, 'revised-faq.md');
      const summaryFile = path.join(outputDir, 'score-summary.json');

      const countQuestions = async (filepath) => {
        try {
          const content = await fsPromises.readFile(filepath, 'utf-8');
          const matches = content.match(/^(?:###|##)\s/gm);
          return matches ? matches.length : 0;
        } catch (e) {
          if (e.code === 'ENOENT') return null;
          throw e;
        }
      };

      const [inputCount, revisedCount] = await Promise.all([
        countQuestions(faqFile),
        countQuestions(revisedFile)
      ]);

      let summaryTotal = null;
      let summaryPerLen = null;
      try {
        const raw = await fsPromises.readFile(summaryFile, 'utf-8');
        const j = JSON.parse(raw);
        summaryTotal = typeof j.total_questions === 'number' ? j.total_questions : null;
        summaryPerLen = Array.isArray(j.per_question_scores) ? j.per_question_scores.length : null;
      } catch (_) { /* 忽略 JSON 解析失败 */ }

      if (inputCount !== null) {
        const consistent = revisedCount !== null
          && summaryTotal !== null
          && summaryPerLen !== null
          && revisedCount === inputCount
          && summaryTotal === inputCount
          && summaryPerLen === inputCount;
        coverage = {
          inputCount,
          revisedCount,
          summaryTotal,
          summaryPerLen,
          consistent,
          coverageRate: inputCount > 0 ? Math.round((revisedCount || 0) / inputCount * 100) / 100 : null
        };
      }
    } catch (_e) {
      coverage = null;
    }

    return {
      hasOutput: allFiles.length > 0,
      complete: missing.length === 0,
      files: allFiles,
      missing,
      coverage
    };
  }

  async getOutputContent(taskId, filename) {
    if (!this._isValidTaskId(taskId)) {
      throw new Error('Invalid taskId format');
    }

    const baseDir = path.resolve(this.dataDir, taskId, 'output');
    const filePath = path.resolve(baseDir, filename);

    if (!filePath.startsWith(baseDir + path.sep)) {
      throw new Error('Access denied: path traversal detected');
    }

    let stat;
    try {
      stat = await fsPromises.stat(filePath);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }

    if (!stat.isFile()) {
      throw new Error('Access denied: not a file');
    }

    return fsPromises.readFile(filePath, 'utf-8');
  }

  deleteTask(taskId) {
    if (!this._isValidTaskId(taskId)) {
      throw new Error('Invalid taskId format');
    }
    const taskDir = path.join(this.dataDir, taskId);
    if (fs.existsSync(taskDir)) {
      fs.rmSync(taskDir, { recursive: true, force: true });
    }
  }

  /**
   * 解析 Markdown 文件中的图片引用
   * @param {string} content - Markdown 文件内容
   * @returns {{ localRefs: string[], urlRefs: string[] }}
   */
  parseImageRefs(content) {
    const localRefs = [];
    const urlRefs = [];

    // Markdown 格式: ![alt](path)
    const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
    let match;
    while ((match = mdRegex.exec(content)) !== null) {
      const ref = match[1].trim();
      if (/^https?:\/\//i.test(ref)) {
        urlRefs.push(ref);
      } else {
        localRefs.push(ref);
      }
    }

    // HTML 格式: <img src="path">
    const htmlRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
    while ((match = htmlRegex.exec(content)) !== null) {
      const ref = match[1].trim();
      if (/^https?:\/\//i.test(ref)) {
        urlRefs.push(ref);
      } else {
        localRefs.push(ref);
      }
    }

    return { localRefs, urlRefs };
  }

  /**
   * 标准化本地图片路径（去除开头的 ./）
   * @param {string} refPath
   * @returns {string}
   */
  _normalizePath(refPath) {
    return refPath.replace(/^\.[\/\\]/, '');
  }

  /**
   * 验证任务目录中是否包含所有被引用的本地图片
   * @param {string} taskId
   * @returns {{ missing: string[], found: string[], total: number }}
   */
  validateImageCompleteness(taskId) {
    const taskDir = path.join(this.dataDir, taskId);
    const missing = [];
    const found = [];

    // 读取 original.md 和 faq.md 的图片引用
    let allLocalRefs = [];
    const originalPath = path.join(taskDir, 'original.md');
    const faqPath = path.join(taskDir, 'faq.md');

    if (fs.existsSync(originalPath)) {
      const content = fs.readFileSync(originalPath, 'utf-8');
      const refs = this.parseImageRefs(content);
      allLocalRefs = allLocalRefs.concat(refs.localRefs);
    }
    if (fs.existsSync(faqPath)) {
      const content = fs.readFileSync(faqPath, 'utf-8');
      const refs = this.parseImageRefs(content);
      allLocalRefs = allLocalRefs.concat(refs.localRefs);
    }

    // 去重（标准化后去重）
    const uniqueRefs = [...new Set(allLocalRefs.map(r => this._normalizePath(r)))];

    for (const ref of uniqueRefs) {
      const fullPath = path.join(taskDir, ref);
      // 路径遍历防护：确保解析后的路径仍在 taskDir 内，防止 ../../etc/passwd 探测
      const resolvedPath = path.resolve(fullPath);
      const resolvedTaskDir = path.resolve(taskDir);
      if (!resolvedPath.startsWith(resolvedTaskDir + path.sep) && resolvedPath !== resolvedTaskDir) {
        // 路径逃逸出 taskDir，视为缺失，不进行文件探测
        missing.push(ref);
        continue;
      }
      if (fs.existsSync(fullPath)) {
        found.push(ref);
      } else {
        missing.push(ref);
      }
    }

    return { missing, found, total: uniqueRefs.length };
  }
}

module.exports = new FileManager();
