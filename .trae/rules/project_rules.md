# 项目协作偏好与规则（faq-analysis-platform）

> 本文件用于让 SOLO/Trae 助手在新会话启动时继承本项目的协作偏好。  
> 维护者：frankyang-mp2  
> 最后更新：2026-06-21

---

## 一、Git 操作偏好（**强制**）

### 1.1 默认推送方式
- **必须使用本地 git CLI** 完成 `add` / `commit` / `push`。
- **禁止默认使用 GitHub MCP** 进行 commit / push。

### 1.2 何时允许使用 GitHub MCP（例外白名单）
仅在以下场景，且**必须事先告知用户**后才能切换到 GitHub MCP：
1. 操作 PR：审阅、评论、合并、列出 PR
2. 操作 Issue：创建、评论、查询、关闭
3. 跨仓库批量操作：如同步模板到多个 repo
4. 不在本地工作树时（无 clone 环境，纯 API 编辑）
5. 读取 GitHub 元数据：commit history、release、CI status 等

### 1.3 推送前自检（建议）
- push 前应先 `git status` + `git log origin/main..HEAD` 确认改动
- 如本仓库存在 lint/typecheck 命令，commit 前应运行（参考 `package.json` scripts）

---

## 二、SSH / 服务器访问偏好

### 2.1 SSH Host 别名
- 通过 `~/.ssh/config` 中的 `Host openviking-tunnel` 别名访问服务器
- 使用 SSH key 认证，**禁止使用密码**
- 标准登录端口为 33991，登录用户为 `root`

### 2.2 隧道恢复
- 使用 `~/OpenClaw/log/tun-tools.sh` 一键重建 8 条 SSH 隧道（脚本内容与原 restart.sh 完全一致，仅文件位置变更）
- 子命令：
  - `~/OpenClaw/log/tun-tools.sh`         # 重建所有隧道
  - `~/OpenClaw/log/tun-tools.sh status`  # 仅查看当前状态
  - `~/OpenClaw/log/tun-tools.sh stop`    # 仅停止隧道
  - `~/OpenClaw/log/tun-tools.sh -v`      # verbose 模式
- 隧道日志：`~/OpenClaw/log/openviking-tunnel.log`

### 2.3 服务器/容器写操作的安全约束
- **当用户明确告知"任务正在跑"时，禁止对服务器或容器做任何写操作**（包括 scp / docker cp / docker exec -u root / kubectl 等）
- 只读查询（grep / cat / ls / docker inspect）允许，但需保持原子性

---

## 三、OpenClaw / FAQ-V2 工作约束

### 3.1 验证优先（**核心原则**）
- **所有数据必须验证后才能使用**
- **不允许照搬外部方案**，必须从代码层（容器内 `/opt/openclaw/dist/`）实证后再给建议
- **禁止臆想任何字段、配置项、默认值**

### 3.2 容器内可用工具
- 已确认存在：`jq`、`tree`、`mawk`(awk)、`grep`、`sed` 等
- 不需要再 apt-get install 上述任何一项
- 如需新工具，先验证 `which xxx`，不存在再补 Dockerfile

### 3.3 SKILL 反向校验脚本规范
- 反向校验类的 grep（"找到坏东西就报错"）**必须避开 grep -c / grep 无匹配 = exit 1 陷阱**
- 推荐使用 `awk '/pattern/{c++} END{print c+0}'` + 显式 `exit 0/1/2` 三档退出码：
  - exit 0：业务全过
  - exit 1：业务真失败（列出明细）
  - exit 2：基础环境错（文件不存在等）

### 3.4 OpenClaw 配置变更
- `agents.defaults.compaction.*` 等可热重载字段：**改 `openclaw.json` 后无需重启容器**
- gateway 端口 / auth token 等不可热重载字段：必须重启
- 修改前必须 `openclaw doctor` 校验通过

---

## 四、文档与记忆约定

### 4.1 OpenViking 长期记忆
- 每日重要修复 / 决策 / 实战验证后，调用 `mcp_openviking-dever_remember` 累积
- 记录结构：上下文 / 验证过程 / 最终决策 / 经验教训 / 检索关键词

### 4.2 项目内文档
- 不主动创建 `*.md` / `README` 文件，除非用户明确要求
- 重大事件可写入 `docs/reports/yyyy-MM-dd-*.md`

---

## 五、代码风格

### 5.1 注释
- 默认**不加注释**，除非用户要求
- 当用户要求"代码加注释"时，使用中文注释，且仅给关键节点和难懂逻辑加

### 5.2 通用编码
- 避免不必要的 clone / copy
- 多层嵌套 → 提前 return
- 对超过 20 行的新生成代码，主动评估聚合与拆分
- 禁止暴露密钥、token、私钥到日志或 commit

---

## 六、回答语言

- 默认使用**简体中文**回答（与用户最近一条消息语言一致）
- 代码注释（如有）也使用中文
- 错误信息、命令输出等保留英文原样
