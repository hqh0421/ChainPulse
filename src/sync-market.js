'use strict';
/** V2.3：同步 DefiLlama 市场快照（TVL + 现价）→ market_snapshots
 *  用法：node src/sync-market.js [--force]
 *  每币每日一条快照（按 UTC 日期去重），供详情页市场脉搏与「代码×资金×市场」背离信号使用。
 *  零依赖；失败不阻塞其他数据。
 */
require('./lib/dotenv');
const db = require('./db');
const logger = require('./lib/logger');
const { fetchChainTvl, fetchPrices, usdFmt } = require('./lib/market');

const args = process.argv.slice(2);
const force = args.includes('--force');
const today = new Date().toISOString().slice(0, 10);

async function main() {
  const coins = db.prepare(`SELECT id, cg_id, symbol FROM coins WHERE status='active' AND cg_id IS NOT NULL`).all();
  if (!coins.length) { logger.info('market', '无活跃币种，跳过'); return; }
  logger.info('market', `开始同步市场快照：${coins.length} 币种 · 日期 ${today}`);

  // 今日已同步则跳过（--force 强制重跑）
  const done = db.prepare(`SELECT COUNT(*) n FROM market_snapshots WHERE captured_at LIKE ?`).get(`${today}%`).n;
  if (done > 0 && !force) { logger.info('market', `今日已有 ${done} 条快照，跳过（--force 强制重跑）`); return; }

  const [tvlResult, priceResult] = await Promise.all([
    fetchChainTvl(),
    fetchPrices(coins.map(c => c.cg_id)),
  ]);
  logger.info('market', `DefiLlama：链 TVL ${tvlResult.ok ? tvlResult.count + ' 币映射' : '失败'} · 现价 ${priceResult.map.size} 币`);

  const up = db.prepare(`
    INSERT INTO market_snapshots (coin_id, tvl_usd, price_usd, captured_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(coin_id, captured_at) DO UPDATE SET tvl_usd=excluded.tvl_usd, price_usd=excluded.price_usd
  `);
  const now = new Date().toISOString();
  let tvlN = 0, priceN = 0;
  for (const c of coins) {
    const tvl = tvlResult.map.get(c.cg_id) ?? null;
    const price = priceResult.map.get(c.cg_id) ?? null;
    if (tvl == null && price == null) continue;
    up.run(c.id, tvl, price, now);
    if (tvl != null) tvlN++;
    if (price != null) priceN++;
  }
  logger.info('market', `市场快照落库：${tvlN} 币含 TVL · ${priceN} 币含现价 · 合计 ${tvlN + priceN} 条`);
  if (tvlN) {
    const top = db.prepare(`SELECT co.symbol, ms.tvl_usd FROM market_snapshots ms JOIN coins co ON co.id=ms.coin_id WHERE ms.captured_at=? AND ms.tvl_usd IS NOT NULL ORDER BY ms.tvl_usd DESC LIMIT 3`).all(now);
    logger.info('market', 'TVL Top3：' + top.map(t => `${t.symbol} ${usdFmt(t.tvl_usd)}`).join(' | '));
  }
}

main().catch(e => { logger.error('market', `同步失败：${e.message}`); process.exitCode = 1; });
