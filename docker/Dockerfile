# ChainPulse — 零依赖 Node 24 运行时
FROM node:24-alpine

# 中国时区（日志与调度时间按北京时间走）
RUN apk add --no-cache tzdata tini
ENV TZ=Asia/Shanghai

# tini：正确转发信号（Ctrl-C / docker stop 优雅退出）
ENTRYPOINT ["/sbin/tini", "--"]

WORKDIR /app
ENV NODE_ENV=production

# 零依赖项目：无需 npm install，直接拷贝运行代码
COPY package.json src/ ./src/
COPY web/ ./web/

# data/（SQLite 与日志）通过 volume 挂载持久化，不打入镜像
RUN mkdir -p /app/data /app/logs && chown -R node:node /app
USER node

VOLUME ["/app/data", "/app/logs"]
EXPOSE 8399

# 健康检查：API 可用即健康
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://localhost:8399/api/overview').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "src/api.js"]
