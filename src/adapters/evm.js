'use strict';
/** EVM 链适配器（ethereum / bsc / arbitrum / base / polygon）
 *  策略：Etherscan V2 tokentx 时间序分页主链路 + 公共 RPC eth_getLogs 兜底。
 *  实现契约见 ./README.md；本层不碰 DB——精数学习结果通过 learnedDecimals 交编排层回填。
 */
const es = require('../lib/etherscan');
const rpc = require('../lib/rpc');
const { sleep } = require('../lib/http');

const CHAINS = { ethereum: 'Ethereum', bsc: 'BSC', arbitrum: 'Arbitrum', base: 'Base', polygon: 'Polygon' };
// 出块秒数（编排层初始化游标回溯窗口）
const BLOCK_S = { ethereum: 12, bsc: 3, polygon: 2, arbitrum: 0.25, base: 2 };
// "单轮消化能力"折算参数（编排层追新跳跃 reach 计算）：Etherscan 3 页×1000 行；getLogs 初始区块区间
const PAGE_ROWS_ETHERSCAN = 3000;
const PAGE_SPAN_RPC = 2000;
// Etherscan 免费档对部分链（实测 BSC/Base）返回"Free API access is not supported"——永久性错误，
// 命中即编排层锁定走公共 RPC（成功后不清除标记，避免每轮浪费一次注定失败的调用）
const UNSUP_RE = /not supported for this chain/i;

const hasCredentials = () => es.KEY_COUNT > 0;

/** 每链最新区块：Etherscan 优先（preferEtherscan=false 时直接公共节点，用于纯 RPC 部署） */
async function latestBlock(chain, { preferEtherscan = true } = {}) {
  let n = preferEtherscan ? await es.latestBlock(chain) : null;
  if (!n) n = await rpc.ethBlockNumber(chain);
  return n;
}

/** 主链路：tokentx 分页，返回原始转账行（不做 USD 过滤——编排层 processTx 统一处理） */
async function fetchByEtherscan({ chain, contract, fromBlock, toBlock: latest, maxPages }) {
  const transfers = [];
  let learned = null, lastBlock = fromBlock, lastTime = null;
  for (let page = 1; page <= maxPages; page++) {
    const r = await es.tokentx(chain, contract, { startBlock: fromBlock + 1, endBlock: latest, page, offset: 1000 });
    if (!r.ok) return { ok: false, reason: r.reason };
    if (!r.rows.length) { lastBlock = latest; return { ok: true, complete: true, lastBlock, lastTime, transfers, learnedDecimals: learned }; }
    // 精数自学习：coins/list 端点不含精数（入库为 NULL），Etherscan 逐笔自带权威 tokenDecimal，首次成功即上报
    if (learned === null && Number.isFinite(Number(r.rows[0].tokenDecimal))) {
      const d = Number(r.rows[0].tokenDecimal);
      if (d >= 0 && d <= 36) learned = d;
    }
    for (const row of r.rows) {
      const t = {
        tx_hash: (row.hash || '').toLowerCase(),
        block_number: Number(row.blockNumber),
        block_time: new Date(Number(row.timeStamp) * 1000).toISOString(),
        from_addr: (row.from || '').toLowerCase(),
        to_addr: (row.to || '').toLowerCase(),
        value_raw: row.value,
        decimals: Number(row.tokenDecimal),
        symbol: row.tokenSymbol || null,
        source: 'etherscan',
      };
      lastBlock = t.block_number; lastTime = t.block_time;
      transfers.push(t);
    }
    if (r.rows.length < 1000) { lastBlock = latest; return { ok: true, complete: true, lastBlock, lastTime, transfers, learnedDecimals: learned }; }
  }
  // 翻页超限：游标停在最后处理区块，下轮续拉（热门币追平是常态，属设计内降级）
  return { ok: true, complete: false, lastBlock, lastTime, transfers, learnedDecimals: learned };
}

/** RPC 兜底：getLogs 按区块区间扫 + 块号回查时间戳；报错按"区间过大"缩区间重试 */
async function fetchByRpc({ chain, contract, symbol, decimals, fromBlock, toBlock: latest, maxPages, priceUsd, minUsdFloor }) {
  // 精数：BSC/Base 走不到 Etherscan（无从逐笔自学习），直接链上 eth_call decimals() 补齐
  if (!Number.isFinite(decimals)) {
    const d = await rpc.getTokenDecimals(chain, contract);
    if (d != null) { decimals = d; learned = d; }   // 仅在"确实学到了"时上报（编排层回填）
  }
  const dec = Number.isFinite(decimals) && decimals >= 0 ? decimals : 18;
  const floor = Number.isFinite(minUsdFloor) && Number.isFinite(priceUsd) ? minUsdFloor : 0;
  const transfers = [];
  let learned = null, start = fromBlock + 1, pages = 0, hintUses = 0, clamps = 0, lastBlock = fromBlock, lastTime = null, span = PAGE_SPAN_RPC;
  while (start <= latest) {
    if (pages >= maxPages) return { ok: true, complete: false, lastBlock, lastTime, transfers, learnedDecimals: learned };
    const end = Math.min(latest, start + span - 1);
    const r = await rpc.getLogs(chain, contract, start, end);
    if (!r.ok) {
      const msg = (r.error && r.error.message) || '';
      // publicnode 等免费节点只服务最近 ~128 块（更旧报 Archive 错误）：钳位到节点窗口内重试
      if (/archive/i.test(msg) && clamps < 3) {
        clamps++;
        start = Math.max(fromBlock + 1, latest - 100);
        span = Math.min(span, 100);
        continue;
      }
      // publicnode 超结果集时附带精确可用区间提示（"retry with the range a-b"），直接采纳（不消耗页数）
      const m = msg.match(/retry with the range (\d+)-(\d+)/);
      if (m && hintUses < 20) {
        hintUses++;
        const a = Number(m[1]), b = Number(m[2]);
        if (b >= a && a >= start && a <= end) { start = a; span = Math.max(1, b - a + 1); continue; }
      }
      if (span > 10) { span = Math.max(10, Math.floor(span / 4)); continue; }   // 缩区间重试（下限 10 块，兼容 USDT-BSC 类超热合约）
      return { ok: false, reason: msg || 'rpc error' };
    }
    const tsCache = new Map();
    for (const log of r.logs) {
      const d = rpc.decodeTransferLog(log);
      if (!d) continue;
      // 先按 USD 下限预过滤（性能提示，免时间戳回查）——热门对一页数千条日志，可砍掉 99% 的回查请求；
      // 精确过滤在编排层 processTx（关注钱包低门槛也保留）
      let amount;
      try { amount = Number(BigInt(d.value_raw)) / 10 ** dec; } catch (e) { continue; }
      if (!Number.isFinite(amount) || amount <= 0 || amount * priceUsd < floor) continue;
      let ts = tsCache.get(d.block_number);
      if (ts === undefined) { ts = await rpc.getBlockTimestamp(chain, d.block_number); tsCache.set(d.block_number, ts); }
      if (!ts) continue;
      lastBlock = d.block_number; lastTime = new Date().toISOString();
      transfers.push({ ...d, block_time: new Date(ts * 1000).toISOString(), decimals: dec, symbol: symbol || null, source: 'rpc' });
    }
    lastBlock = end; lastTime = new Date().toISOString(); start = end + 1; pages++;
    await sleep(150);
  }
  return { ok: true, complete: true, lastBlock: latest, lastTime, transfers, learnedDecimals: learned };
}

async function fetchTransfers(opts) {
  // 注意：Etherscan 失败时不在此切 RPC——主/兜底切换决策在编排层（依据游标 fail_count，下轮生效）
  return opts.forceRpc ? fetchByRpc(opts) : fetchByEtherscan(opts);
}

module.exports = {
  id: 'evm',
  chains: CHAINS,
  blockSeconds: BLOCK_S,
  pageCapacity: { main: PAGE_ROWS_ETHERSCAN, fallback: PAGE_SPAN_RPC },   // 编排层"单轮消化能力"折算
  UNSUP_RE,
  hasCredentials,
  latestBlock,
  fetchTransfers,
};
