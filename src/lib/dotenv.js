'use strict';
/** 零依赖 .env 加载器：进程启动时调用一次，把项目根 .env 注入 process.env。
 *  规则：已存在的环境变量优先（不覆盖）；支持 # 注释行。
 *  用法：在每个入口文件的第一行 require（必须在读取 process.env 的模块之前）。
 */
const fs = require('node:fs');
const path = require('node:path');

const envPath = path.join(__dirname, '..', '..', '.env');
try {
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
    }
  }
} catch (e) { /* .env 缺失不阻塞启动 */ }
