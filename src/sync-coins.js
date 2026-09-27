'use strict';
/** 步骤1：同步 CoinGecko 市值 Top N 币种（榜单每日可重跑，rank 变动自动更新）
 *  用法：node src/sync-coins.js [--limit 300]
 *  注意：CoinGecko 需代理运行 → NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7892
 */
const dotenv = require('./lib/dotenv');
const { getJSON } = require('./lib/http');
const db = require('./db');

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--limit') + 1]) || 300;

async function main() {
  const coins = [];
  let page = 1;
  while (coins.length < limit) {
    const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}`;
    const { status, data } = await getJSON(url);
    if (status !== 200 || !Array.isArray(data) || data.length === 0) {
      console.error(`markets 第 ${page} 页拉取失败或为空（status=${status}）`);
      break;
    }
    coins.push(...data);
    page++;
    await new Promise(r => setTimeout(r, 1500));
  }
  coins.length = Math.min(coins.length, limit);

  const now = new Date().toISOString();
  const upsert = db.prepare(`
    INSERT INTO coins (cg_id, rank, name, symbol, price_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(cg_id) DO UPDATE SET rank = excluded.rank, name = excluded.name,
      symbol = excluded.symbol, price_usd = excluded.price_usd, updated_at = excluded.updated_at
  `);
  let n = 0;
  for (const c of coins) {
    if (!c.id || c.market_cap_rank == null) continue;
    // price_usd：榜单接口自带现价（零额外调用），供大额转账 USD 折算（V2）
    upsert.run(c.id, c.market_cap_rank, c.name, (c.symbol || '').toUpperCase(), c.current_price ?? null, now);
    n++;
  }

  // 出榜归档（PRD 决策：跌出 Top300 → archived，回榜自动恢复 active）
  const ids = coins.map(c => c.id);
  const all = db.prepare(`SELECT id, cg_id, status FROM coins`).all();
  const archive = db.prepare(`UPDATE coins SET status='archived', updated_at=? WHERE cg_id=?`);
  const reactivate = db.prepare(`UPDATE coins SET status='active', updated_at=? WHERE cg_id=?`);
  let archived = 0, revived = 0;
  for (const row of all) {
    if (ids.includes(row.cg_id)) {
      if (row.status !== 'active') { reactivate.run(now, row.cg_id); revived++; }
    } else if (row.status === 'active') {
      archive.run(now, row.cg_id); archived++;
    }
  }
  console.log(`同步完成：共 ${n} 个币种入榜（新增/更新），归档 ${archived}，恢复 ${revived}`);
}
main().catch(e => { console.error(e); process.exit(1); });
