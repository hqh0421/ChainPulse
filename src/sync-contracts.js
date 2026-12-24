'use strict';
/** V2 步骤：币种 → 5 条 EVM 链合约映射（Token+Chain+Contract 三元组，CoinGecko 驱动）
 *  用法：node src/sync-contracts.js
 *  实现：GET /coins/list?include_platform=true 一次调用返回全量币种的平台合约，
 *        零逐币调用（300 币 1 次搞定，公共限额也不会 429）；每轮全量刷新，随榜单周期维护。
 *  decimals：该端点不含精数，入库为 NULL；由 collect-whales 从 Etherscan 逐笔 tokenDecimal 自学习回填。
 *  注意：CoinGecko 需代理。
 */
const dotenv = require('./lib/dotenv');
const { getJSON } = require('./lib/http');
const db = require('./db');
const logger = require('./lib/logger');

const CG = 'https://api.coingecko.com/api/v3';
const CG_KEY = process.env.X_CG_DEMO_API_KEY || '';
const cgHeaders = CG_KEY ? { 'x-cg-demo-api-key': CG_KEY } : {};

// CoinGecko 平台名 → 本项目链名（V2 一期 5 链）
const PLATFORM_MAP = {
  ethereum: 'ethereum',
  'binance-smart-chain': 'bsc',
  'arbitrum-one': 'arbitrum',
  base: 'base',
  'matic-network': 'polygon',
  tron: 'tron',
  solana: 'solana',
};

// 各链地址校验（token_contracts.contract 入库前过滤）：EVM / Tron / Solana base58 / BTC 哨兵占位
const CHAIN_ADDR_RE = {
  __evm: /^0x[0-9a-f]{40}$/,
  tron: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  bitcoin: /^native$/,   // BTC 无合约概念，'native' 为伪合约哨兵（btc 适配器忽略该值）
};
function validContract(chain, addr) {
  if (CHAIN_ADDR_RE[chain]) return CHAIN_ADDR_RE[chain].test(addr);
  return CHAIN_ADDR_RE.__evm.test(addr);   // 未显式声明的链按 EVM 格式
}

async function main() {
  const { status, data } = await getJSON(`${CG}/coins/list?include_platform=true`, { headers: cgHeaders });
  if (status !== 200 || !Array.isArray(data)) {
    logger.error('sync-contracts', `coins/list 拉取失败（status=${status}）`);
    process.exit(1);
  }
  const byId = new Map(data.map(c => [c.id, c.platforms || {}]));

  const coins = db.prepare(`SELECT id, cg_id, symbol FROM coins WHERE status='active'`).all();
  const upsert = db.prepare(`
    INSERT INTO token_contracts (coin_id, chain, contract, decimals) VALUES (?, ?, ?, NULL)
    ON CONFLICT(chain, contract) DO UPDATE SET coin_id=excluded.coin_id
  `);
  let mapped = 0, triplets = 0;
  for (const c of coins) {
    const plats = byId.get(c.cg_id);
    if (!plats) continue;
    let n = 0;
    for (const [plat, addr] of Object.entries(plats)) {
      const chain = PLATFORM_MAP[plat];
      if (!chain || !addr || typeof addr !== 'string') continue;
      // EVM 地址小写化入库；Tron/BTC 等非 EVM 地址大小写敏感，保留原样
      const contract = /^0x/.test(addr) ? addr.toLowerCase() : addr;
      if (!validContract(chain, contract)) continue;
      upsert.run(c.id, chain, contract);
      n++; triplets++;
    }
    if (n > 0) mapped++;
  }

  // 手工覆盖补丁：CoinGecko platforms 缺漏的知名合约（详见 contract-overrides.json 内说明）
  const before = db.prepare(`SELECT COUNT(*) n FROM token_contracts`).get().n;
  const overrides = require('./contract-overrides.json');
  for (const [cgId, chains] of Object.entries(overrides)) {
    if (cgId.startsWith('_')) continue;
    const coin = coins.find(c => c.cg_id === cgId);
    if (!coin) continue;
    for (const [chainKey, addrs] of Object.entries(chains)) {
      // 覆盖文件的 key 直接用本项目链名；兼容 CoinGecko 平台名写法；bitcoin 等无合约链走 CHAIN_ADDR_RE 声明
      const chain = PLATFORM_MAP[chainKey]
        || (Object.values(PLATFORM_MAP).includes(chainKey) ? chainKey : null)
        || (CHAIN_ADDR_RE[chainKey] && chainKey !== '__evm' ? chainKey : null);
      if (!chain) continue;
      for (const raw of (Array.isArray(addrs) ? addrs : [addrs])) {
        const contract = /^0x/.test(String(raw)) ? String(raw).toLowerCase() : String(raw);
        if (!validContract(chain, contract)) continue;
        upsert.run(coin.id, chain, contract);
      }
    }
  }
  const total = db.prepare(`SELECT COUNT(*) n FROM token_contracts`).get().n;
  logger.info('sync-contracts', `合约映射完成：${mapped}/${coins.length} 个币有合约映射（${Object.values(PLATFORM_MAP).length}+ 链），CoinGecko 写入 ${triplets} 个三元组，覆盖补丁新增 ${total - before} 个，总数 ${total}`);
}

main().catch(e => { logger.error('sync-contracts', String(e && e.stack || e)); process.exit(1); });
