'use strict';
/** DefiLlama 市场数据客户端（零依赖复用 lib/http.getJSON）
 *  端点：/v2/chains（链 TVL，带 gecko_id 可直连 coins.cg_id）
 *        coins.llama.fi/prices/current/coingecko:<ids>（批量现价）
 *  口径：TVL 取「该币原生链」汇总（gas token 语义），对 L1/L2 代币有效，纯 ERC20 无原生链则留空。
 */
const { getJSON } = require('./http');

const CHAINS_URL = 'https://api.llama.fi/v2/chains';
const PRICE_URL = 'https://coins.llama.fi/prices/current/';

/** 拉取链 TVL，按 gecko_id 归并（同币多链累加），返回 Map<gecko_id, tvlUsd> */
async function fetchChainTvl() {
  const r = await getJSON(CHAINS_URL, { timeoutMs: 30000, retries: 2 });
  if (r.status !== 200 || !Array.isArray(r.data)) return { ok: false, map: new Map(), error: `chains HTTP ${r.status}` };
  const map = new Map();
  for (const c of r.data) {
    if (!c.gecko_id || typeof c.tvl !== 'number') continue;
    map.set(c.gecko_id, (map.get(c.gecko_id) || 0) + c.tvl);
  }
  return { ok: true, map, count: map.size };
}

/** 批量现价（CoinGecko id 列表），返回 Map<cg_id, priceUsd>；URL 过长自动分批 */
async function fetchPrices(cgIds, batchSize = 100) {
  const out = new Map();
  for (let i = 0; i < cgIds.length; i += batchSize) {
    const batch = cgIds.slice(i, i + batchSize);
    const url = PRICE_URL + batch.map(id => `coingecko:${id}`).join(',');
    const r = await getJSON(url, { timeoutMs: 30000, retries: 2 });
    if (r.status !== 200 || !r.data?.coins) continue;
    for (const id of batch) {
      const p = r.data.coins[`coingecko:${id}`];
      if (p && typeof p.price === 'number') out.set(id, p.price);
    }
  }
  return { ok: out.size > 0, map: out };
}

/** 现价格式化（详情页/API 共用，与前端 usdFmt 对齐） */
function usdFmt(n) {
  const a = Math.abs(n || 0);
  if (a >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${(n || 0).toFixed(2)}`;
}

module.exports = { fetchChainTvl, fetchPrices, usdFmt };
