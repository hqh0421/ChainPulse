'use strict';
/** Bitcoin 链适配器（bitcoin）—— 地址流专项（UTXO 模型不适用"Token 全量转账"范式）
 *  策略：不扫全网区块（免费 API 下不可行），只盯 WATCH/标签名单里的已知 BTC 大户地址
 *        （交易所冷钱包等），经 mempool.space Esplora REST 拉地址近期交易，输出超过阈值
 *        的输入/输出为 transfers 行。
 *  数据源：mempool.space REST（免费无 key）；block_time 秒级。
 *  简化口径（详见 README）：UTXO 多输入时 from 取第一个输入地址（多签/聚合输入不拆分）；
 *        Esplora 地址接口只回最近 ~25 笔确认交易，高频地址存在截断（冷钱包场景够用）。
 *  契约见 ./README.md；contract 为 'native' 哨兵（BTC 无合约概念），监控地址由编排层经
 *  opts.addresses 传入（取自 watch_wallets + address_labels 的 bitcoin 节点）。
 */
const { getJSON, sleep } = require('../lib/http');

// 双源故障切换（同款 Esplora REST 接口）：mempool.space 主 → blockstream.info 备
const BASES = process.env.MEMPOOL_BASE ? [process.env.MEMPOOL_BASE] : ['https://mempool.space/api', 'https://blockstream.info/api'];
const CHAINS = { bitcoin: 'Bitcoin' };
const BLOCK_S = { bitcoin: 600 };
const SLEEP_MS = 800;   // 地址间礼貌间隔（免费公共 API）

const hasCredentials = () => true;   // 免费 API，无需 key

async function latestBlock() {
  let status, data;
  for (const base of BASES) {
    const r = await getJSON(`${base}/blocks/tip/height`);
    if (r.status === 200 && r.data != null) { status = r.status; data = r.data; break; }
    status = r.status; data = r.data;
  }
  if (status !== 200 || data == null) return null;
  const n = Number(data);
  return Number.isFinite(n) ? n : null;
}

/** 单地址近期交易 → 超过 floor 的输出/输入统一行（400 常为 mempool 突发限流，重试一次） */
async function fetchAddressTxs(addr, opts, fromBlock, toBlock, seen) {
  const { priceUsd, minUsdFloor, symbol, decimals } = opts;
  const floor = Number.isFinite(minUsdFloor) && Number.isFinite(priceUsd) ? minUsdFloor : 0;
  let status, data, body = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const base of BASES) {
      const r = await getJSON(`${base}/address/${encodeURIComponent(addr)}/txs`);
      if (r.status === 200 || r.status === 404) { status = r.status; data = r.data; break; }
      status = r.status; data = r.data;
    }
    if (status === 200 || status === 404) break;
    if (attempt === 0 && status === 400) {
      // 带响应体诊断（400 常为 mempool 突发限流）
      try { body = await fetch(`${BASES[0]}/address/${encodeURIComponent(addr)}/txs`).then(x => x.text()); } catch (e) { body = String(e.message).slice(0, 60); }
      if (body.length > 120) body = body.slice(0, 120);
      await sleep(2000);
      continue;
    }
    break;
  }
  if (status !== 200 || !Array.isArray(data)) {
    return { ok: false, reason: `mempool http ${status} addr=${addr.slice(0, 16)} body=${body}` };
  }
  const rows = [];
  let lastBlock = fromBlock;
  for (const tx of data) {
    const st = tx.status || {};
    if (!st.confirmed) continue;
    const h = Number(st.block_height);
    if (!(h > fromBlock && h <= toBlock)) continue;   // 只看新窗口内
    lastBlock = Math.max(lastBlock, h);
    const ts = new Date(Number(st.block_time) * 1000).toISOString();
    const vin = tx.vin || [], vout = tx.vout || [];
    const firstIn = (vin[0]?.prevout?.scriptpubkey_address) || 'unknown';
    const isSender = vin.some(v => v.prevout?.scriptpubkey_address === addr);
    const isReceiver = vout.some(v => v.scriptpubkey_address === addr);
    if (!isSender && !isReceiver) continue;
    if (isSender) {
      for (const v of vout) {
        const to = v.scriptpubkey_address;
        if (!to || to === addr) continue;             // 找零不记
        const key = `${tx.txid}:${v.vout ?? '?'}:out`;
        if (seen.has(key)) continue;
        // v.value 单位是聪：先换算 BTC 再折 USD
        if (floor > 0 && (Number(v.value) / 1e8) * priceUsd < floor) continue;
        seen.add(key);
        rows.push({
          tx_hash: tx.txid, block_number: h, block_time: ts,
          from_addr: addr, to_addr: to,
          value_raw: String(v.value), decimals: decimals ?? 8,
          symbol: symbol || 'BTC', source: 'mempool-space',
        });
      }
    }
    if (isReceiver && !isSender) {
      for (const v of vout) {
        if (v.scriptpubkey_address !== addr) continue;
        const key = `${tx.txid}:${v.vout ?? '?'}:in`;
        if (seen.has(key)) continue;
        if (floor > 0 && (Number(v.value) / 1e8) * priceUsd < floor) continue;
        seen.add(key);
        rows.push({
          tx_hash: tx.txid, block_number: h, block_time: ts,
          from_addr: firstIn, to_addr: addr,
          value_raw: String(v.value), decimals: decimals ?? 8,
          symbol: symbol || 'BTC', source: 'mempool-space',
        });
      }
    }
  }
  return { ok: true, rows, lastBlock };
}

async function fetchTransfers(opts) {
  const addresses = (opts.addresses || []).filter(Boolean);
  if (!addresses.length) {
    // 地址驱动型：名单为空时安静返回（首次接入尚未配置 BTC 大户名单属正常）
    return { ok: true, complete: true, lastBlock: opts.toBlock, lastTime: new Date().toISOString(), transfers: [], learnedDecimals: opts.decimals ?? 8 };
  }
  const fromBlock = Number(opts.fromBlock) || 0;
  const toBlock = Number(opts.toBlock) || fromBlock;
  const seen = new Set();
  const transfers = [];
  let lastBlock = fromBlock;
  for (const addr of addresses) {
    const r = await fetchAddressTxs(addr, opts, fromBlock, toBlock, seen);
    if (!r.ok) return { ok: false, reason: r.reason };
    lastBlock = Math.max(lastBlock, r.lastBlock);
    transfers.push(...r.rows);
    await sleep(SLEEP_MS);
  }
  return { ok: true, complete: true, lastBlock: toBlock, lastTime: new Date().toISOString(), transfers, learnedDecimals: opts.decimals ?? 8 };
}

module.exports = {
  id: 'bitcoin',
  chains: CHAINS,
  blockSeconds: BLOCK_S,
  pageCapacity: { main: 1, fallback: 1 },   // 地址驱动：每地址 1 请求，无区块分页概念（reach 折算占位）
  addressDriven: true,                       // 编排层据此把 LABELS/WATCH 里的本链地址经 opts.addresses 传入
  hasCredentials,
  latestBlock,
  fetchTransfers,
};
