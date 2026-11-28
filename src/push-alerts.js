'use strict';
/** V2.3：推送新预警到 Telegram/Discord（按 notify_state 去重，同规则只推 last_seen 变化的）
 *  用法：node src/push-alerts.js [--dry]
 *  零依赖；未配置任何渠道时记日志跳过。
 */
require('./lib/dotenv');
const db = require('./db');
const logger = require('./lib/logger');
const { sendTelegram, sendDiscord, channelsFromEnv, formatAlert } = require('./lib/notify');

const dry = process.argv.includes('--dry');

async function main() {
  const ch = channelsFromEnv();
  const enabled = [];
  if (ch.telegram.token && ch.telegram.chatId) enabled.push('telegram');
  if (ch.discord.webhook) enabled.push('discord');
  if (!enabled.length && !dry) { logger.info('notify', '未配置 TELEGRAM_* / DISCORD_WEBHOOK_URL，跳过推送'); return; }
  if (dry) enabled.push('telegram', 'discord');

  const rows = db.prepare(`
    SELECT a.id, a.coin_id, a.rule, a.severity, a.detail, a.last_seen, co.name AS coin
    FROM alerts a LEFT JOIN coins co ON co.id=a.coin_id
    ORDER BY a.last_seen DESC`).all();
  if (!rows.length) { logger.info('notify', '无预警记录，跳过'); return; }

  const getState = db.prepare(`SELECT last_seen FROM notify_state WHERE channel=? AND alert_key=?`);
  const setState = db.prepare(`
    INSERT INTO notify_state (channel, alert_key, last_seen) VALUES (?, ?, ?)
    ON CONFLICT(channel, alert_key) DO UPDATE SET last_seen=excluded.last_seen
  `);
  let sent = 0;
  for (const row of rows) {
    const key = `${row.coin_id}:${row.rule}`;
    for (const channel of enabled) {
      if (dry) continue;
      const prev = getState.get(channel, key)?.last_seen;
      if (prev && prev >= row.last_seen) continue;  // 已推送过该状态
      const text = `<b>ChainPulse 预警</b> · ${channel === 'telegram' ? 'Telegram' : 'Discord'}\n` + formatAlert(row).replace(/^<b>[^<]*<\/b>\n/, '');
      const ok = channel === 'telegram'
        ? await sendTelegram(text, ch.telegram)
        : await sendDiscord(text, ch.discord);
      if (ok) { setState.run(channel, key, row.last_seen); sent++; }
      else logger.warn('notify', `${channel} 推送失败：${row.coin} ${row.rule}`);
    }
  }
  logger.info('notify', dry ? `dry-run：${rows.length} 条预警待推送（未发送）` : `推送完成：${sent} 条（渠道 ${enabled.join(',')}）`);
}

main().catch(e => { logger.error('notify', `推送失败：${e.message}`); process.exitCode = 1; });
