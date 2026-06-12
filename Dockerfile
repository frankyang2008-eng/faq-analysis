FROM node:22-alpine

WORKDIR /app

# Alpine 自带 busybox timeout，无需额外安装
RUN timeout --help > /dev/null 2>&1 || echo "WARNING: timeout not available"

# 创建非 root 用户
RUN addgroup -g 1001 appuser && \
    adduser -D -u 1001 -G appuser appuser

COPY package*.json ./
RUN npm install --production

COPY . .

# 创建数据和配置目录，并设置权限
RUN mkdir -p /data/tasks /app/config && \
    chown -R appuser:appuser /data /app

# 创建 openclaw 符号链接（需要 root 权限建立）
RUN ln -sf /usr/lib/node_modules/openclaw/openclaw.mjs /usr/local/bin/openclaw

# 切换到非 root 用户
USER appuser

EXPOSE 3001

CMD ["node", "src/server.js"]
