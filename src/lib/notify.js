'use strict';
/** 预警推送渠道：Telegram Bot + Discord Webhook（零依赖 fetch）
 *  配置：TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID / DISCORD_WEBHOOK_URL
 *  发送失败静默记录并返回 false，不阻塞调度。
 */
const { getJSON } = require('./http');

/** Telegram：GET https://api.telegram.org/bot<token>/sendMessage?...（URL 编码由 URLSearchParams 处理） */
async function sendTelegram(text, cfg) {
  if (!cfg.token || !cfg.chatId) return false;
  try {
    const url = new URL(`https://api.telegram.org/bot${cfg.token}/sendMessage`);
    url.searchParams.set('chat_id', cfg.chatId);
    url.searchParams.set('text', text.slice(0, 4000));
    url.searchParams.set('parse_mode', 'HTML');
    const r = await getJSON(url.toString(), { timeoutMs: 15000, retries: 1 });
    return r.status === 200 && r.data?.ok === true;
  } catch (e) { return false; }
}

/** Discord：POST webhook { content } */
async function sendDiscord(text, cfg) {
  if (!cfg.webhook) return false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch(cfg.webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text.slice(0, 2000) }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    return res.status >= 200 && res.status < 300;
  } catch (e) { return false; }
}

/** 从环境变量构造渠道配置 */
function channelsFromEnv(env = process.env) {
  return {
    telegram: { token: env.TELEGRAM_BOT_TOKEN || '', chatId: env.TELEGRAM_CHAT_ID || '' },
    discord:  { webhook: env.DISCORD_WEBHOOK_URL || '' },
  };
}

/** HTML 转义（Telegram parse_mode=HTML 必做） */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 格式化预警为推送文案 */
function formatAlert(row) {
  const icon = row.severity === 'high' ? '🔴' : row.severity === 'mid' ? '🟡' : '⚪';
  return `<b>ChainPulse 预警 ${icon}</b>\n${esc(row.coin || '未知项目')} · ${esc(row.rule)}\n${esc(row.detail)}\n时间：${esc(row.last_seen)}`;
}

module.exports = { sendTelegram, sendDiscord, channelsFromEnv, formatAlert };
