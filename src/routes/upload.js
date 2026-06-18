const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { execFile } = require('child_process');
const log = require('../utils/logger').createLogger('upload');
const fileManager = require('../services/fileManager');
const config = require('../utils/config');
const { validateTaskId } = require('../middleware/validate');

const router = express.Router();

// 受保护文件名列表（ZIP 解压时不允许覆盖）
const PROTECTED_FILES = ['original.md', 'faq.md', 'meta.json'];

/**
 * 检查文件是否为文本文件（非二进制）
 * 仅读取文件前 8KB 判断是否含 null byte，避免大文件全量读入内存
 * @param {string} filePath
 * @returns {boolean}
 */
function isTextFile(filePath) {
  const SAMPLE_SIZE = 8192;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(SAMPLE_SIZE);
    const bytesRead = fs.readSync(fd, buffer, 0, SAMPLE_SIZE, 0);
    // 检查是否包含 null bytes（二进制文件的特征）
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) return false;
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 磁盘空间预检查（异步，不阻塞事件循环）
 * @param {number} minMB - 最小可用空间（MB）
 * @returns {Promise<boolean>}
 */
function checkDiskSpace(minMB = 500) {
  return new Promise((resolve) => {
    // Linux/Mac: df 命令获取可用空间，用 execFile 异步执行避免阻塞事件循环
    execFile('df', ['-m', '/'], (err, stdout) => {
      if (err) {
        log.error('Disk space check failed:', err.message);
        return resolve(true); // 检查失败不阻断
      }
      try {
        const lines = stdout.trim().split('\n');
        const parts = lines[lines.length - 1].trim().split(/\s+/);
        const availableMB = parseInt(parts[3]);
        resolve(availableMB >= minMB);
      } catch (e) {
        log.error('Disk space parse failed:', e.message);
        resolve(true); // 解析失败不阻断
      }
    });
  });
}

// 配置 multer 存储
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // 临时存储，后续移动到正确位置
    const tmpDir = path.join(config.dataDir, '_tmp');
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
    cb(null, tmpDir);
  },
  filename: (req, file, cb) => {
    // 保留原始文件名（处理中文）
    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    cb(null, `${Date.now()}-${originalName}`);
  }
});

// 文件类型白名单
const ALLOWED_EXTENSIONS = ['.md', '.markdown', '.txt'];
const ALLOWED_MIMES = ['text/markdown', 'text/plain', 'application/octet-stream'];

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const ext = path.extname(originalName).toLowerCase();

    // 图片上传路由不检查扩展名（单独处理）
    if (req.path.includes('/images')) {
      return cb(null, true);
    }

    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return cb(new Error(`File type not allowed: ${ext}. Only .md files are accepted.`));
    }
    cb(null, true);
  }
});

// POST /api/upload - 创建新任务并上传文档
router.post('/', upload.fields([
  { name: 'original', maxCount: 1 },
  { name: 'faq', maxCount: 1 }
]), async (req, res) => {
  // 预声明到 try 块外，确保 catch 块能访问到 taskId 执行回滚
  let taskId = null;
  try {
    // 磁盘空间预检查（异步，不阻塞事件循环）
    if (!await checkDiskSpace(500)) {
      return res.status(507).json({ success: false, error: '服务器磁盘空间不足，请联系管理员' });
    }

    if (!req.files || !req.files.original || !req.files.faq) {
      return res.status(400).json({ error: '请同时上传原始文档和FAQ文档' });
    }

    const originalFile = req.files.original[0];
    const faqFile = req.files.faq[0];

    // 解析原始文件名
    const originalName = Buffer.from(originalFile.originalname, 'latin1').toString('utf8');
    const faqName = Buffer.from(faqFile.originalname, 'latin1').toString('utf8');

    // 文件内容验证（Magic Bytes 检查）：确保上传的是文本文件（先验证再创建任务）
    if (!isTextFile(originalFile.path)) {
      fs.unlinkSync(originalFile.path);
      fs.unlinkSync(faqFile.path);
      return res.status(400).json({ success: false, error: '原始文档不是有效的文本文件' });
    }
    if (!isTextFile(faqFile.path)) {
      fs.unlinkSync(originalFile.path);
      fs.unlinkSync(faqFile.path);
      return res.status(400).json({ success: false, error: 'FAQ文档不是有效的文本文件' });
    }

    // 验证通过后创建任务
    taskId = fileManager.generateTaskId();
    const meta = fileManager.createTask(taskId, originalName, faqName);
    const taskDir = fileManager.getTaskDir(taskId);

    // 移动文件到任务目录（失败时回滚任务）
    try {
      fs.renameSync(originalFile.path, path.join(taskDir, 'original.md'));
      fs.renameSync(faqFile.path, path.join(taskDir, 'faq.md'));
    } catch (moveErr) {
      log.error('File move failed, rolling back task:', moveErr);
      fileManager.deleteTask(taskId);
      throw moveErr;
    }

    // 检测图片引用
    let imageRefs = null;
    try {
      const originalContent = fs.readFileSync(path.join(taskDir, 'original.md'), 'utf-8');
      const faqContent = fs.readFileSync(path.join(taskDir, 'faq.md'), 'utf-8');

      const originalDocRefs = fileManager.parseImageRefs(originalContent);
      const faqDocRefs = fileManager.parseImageRefs(faqContent);

      // 合并所有本地引用并去重（标准化后去重）
      const allLocalRefsRaw = [...originalDocRefs.localRefs, ...faqDocRefs.localRefs];
      const allLocalRefs = [...new Set(allLocalRefsRaw.map(r => r.replace(/^\.[\/\\]/, '')))];

      // 提取第一级目录名
      const requiredDirs = [...new Set(allLocalRefs
        .map(r => r.split(/[\/\\]/)[0])
        .filter(d => d && !d.includes('.'))
      )];

      imageRefs = {
        hasLocalRefs: allLocalRefs.length > 0,
        originalDoc: originalDocRefs,
        faqDoc: faqDocRefs,
        allLocalRefs,
        requiredDirs
      };
    } catch (refErr) {
      // 图片检测失败不阻断任务创建
      log.error('Image refs detection error:', refErr);
    }

    res.json({ success: true, task: meta, imageRefs });
  } catch (err) {
    log.error('Upload error:', err);
    // 回滚已创建的任务（如果 taskId 已生成）
    if (typeof taskId !== 'undefined' && taskId) {
      try { fileManager.deleteTask(taskId); } catch (e) { log.error('Rollback failed:', e.message); }
    }
    const message = err.message && err.message.includes('File type not allowed') 
      ? err.message 
      : 'Upload failed';
    res.status(500).json({ error: message });
  }
});

// POST /api/upload/:taskId/images - 上传图片
router.post('/:taskId/images', validateTaskId, upload.array('images', 100), async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    const taskDir = fileManager.getTaskDir(taskId);
    const imagesDir = path.join(taskDir, 'images');
    let imageCount = 0;

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: '请选择图片文件' });
    }

    for (const file of req.files) {
      const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');

      if (originalName.endsWith('.zip')) {
        // 修复：严格布尔解析
        const isDirectoryZip = req.body.isDirectoryZip === 'true' || req.body.isDirectoryZip === true;

        if (isDirectoryZip) {
          // 防止目录 ZIP 覆盖关键文件：检查 ZIP 内容
          const AdmZip = require('adm-zip');
          const zip = new AdmZip(file.path);
          const entries = zip.getEntries();
          const hasProtected = entries.some(entry => {
            const basename = path.basename(entry.entryName);
            return PROTECTED_FILES.includes(basename);
          });
          if (hasProtected) {
            fs.unlinkSync(file.path);
            return res.status(400).json({ success: false, error: 'ZIP 中包含受保护文件（original.md, faq.md, meta.json），不允许覆盖' });
          }
          // 目录 ZIP：解压到 taskDir（保留目录结构）
          imageCount += fileManager.extractZipToDir(file.path, taskDir);
        } else {
          // 普通 ZIP：解压到 imagesDir（平铺）
          imageCount += fileManager.extractZip(file.path, imagesDir);
        }
      } else {
        // 普通图片文件
        fs.renameSync(file.path, path.join(imagesDir, originalName));
        imageCount++;
      }
    }

    // 更新图片计数
    const totalImages = fileManager.countImages(taskId);
    await fileManager.updateMeta(taskId, { imageCount: totalImages });

    res.json({ success: true, imageCount: totalImages });
  } catch (err) {
    log.error('Image upload error:', err);
    // 清理 multer 临时文件：异常发生时 req.files 中的文件可能未被 rename/unlink，残留在 _tmp 目录
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        try {
          if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        } catch (_) { /* 临时文件清理失败不阻塞错误响应 */ }
      }
    }
    res.status(500).json({ error: '图片上传失败: ' + err.message });
  }
});

// GET /api/upload/:taskId/images/validate - 验证图片完整性
router.get('/:taskId/images/validate', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    const result = fileManager.validateImageCompleteness(taskId);
    res.json({
      complete: result.missing.length === 0,
      missing: result.missing,
      found: result.found,
      total: result.total
    });
  } catch (err) {
    log.error('Validate images error:', err);
    res.status(500).json({ error: '验证失败: ' + err.message });
  }
});

module.exports = router;
