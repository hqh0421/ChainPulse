'use strict';
/** 极简日志模块（零依赖）：双输出 stdout + 按日切分文件（data/logs/app-YYYYMMDD.log）
 *  容器部署时 stdout 由 docker logs 采集；文件用于持久回查。
 */
const fs = require('node:fs');
const path = require('node:path');

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, '..', '..', 'logs');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}

function logFile() {
  return path.join(LOG_DIR, `app-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.log`);
}

function write(level, mod, msg) {
  const line = `[${new Date().toISOString()}] [${level}]${mod ? '[' + mod + ']' : ''} ${msg}`;
  // stdout：docker logs / 终端直接可见
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
  // 文件：按日切分，失败静默（日志不应拖垮主流程）
  try { fs.appendFileSync(logFile(), line + '\n'); } catch (e) {}
}

module.exports = {
  info: (mod, msg) => write('INFO', mod, msg),
  warn: (mod, msg) => write('WARN', mod, msg),
  error: (mod, msg) => write('ERROR', mod, msg),
};
