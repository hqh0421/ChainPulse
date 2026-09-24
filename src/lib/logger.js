'use strict';
/** 极简日志模块（零依赖）：双输出 stdout + 按日切分文件（logs/app-YYYYMMDD.log）
 *  容器部署时 stdout 由 docker logs 采集；文件用于持久回查。
 *  时间统一中国时间（北京时间 UTC+8），按北京日期切分文件。
 */
const fs = require('node:fs');
const path = require('node:path');

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, '..', '..', 'logs');

// 统一中国时间（北京时间，UTC+8），格式 YYYY-MM-DD HH:mm:ss
const cnTime = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false });

// 当日日志文件首次写入时加 UTF-8 BOM：Windows 记事本/Excel 直接打开不乱码
function appendUtf8(file, line) {
  let bom = '';
  if (!fs.existsSync(file)) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {}
    bom = '\uFEFF';
  }
  fs.appendFileSync(file, bom + line + '\n', 'utf8');
}

// 按北京时间切分日志文件
function logFile() {
  const d = new Date(Date.now() + 8 * 3600e3);
  return path.join(LOG_DIR, `app-${d.toISOString().slice(0, 10).replace(/-/g, '')}.log`);
}

function write(level, mod, msg) {
  const line = `[${cnTime()}] [${level}]${mod ? '[' + mod + ']' : ''} ${msg}`;
  // stdout：docker logs / 终端直接可见
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
  // 文件：按日切分，统一 UTF-8 编码，失败静默（日志不应拖垮主流程）
  try { appendUtf8(logFile(), line); } catch (e) {}
}

module.exports = {
  info: (mod, msg) => write('INFO', mod, msg),
  warn: (mod, msg) => write('WARN', mod, msg),
  error: (mod, msg) => write('ERROR', mod, msg),
};
