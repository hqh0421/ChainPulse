'use strict';
/** Solana 链适配器（solana）
 *  前置：公共 RPC 没有"某 SPL Token 全量转账"的索引（mint 账户只见 mint/burn，普通转账发生在
 *        token 账户上），扫块解析在免费额度内不可行——故走 Helius Enhanced API（免费注册，1M credits/月）。
 *  取数：GET /v0/addresses/{mint}/transactions（按时间倒序翻页 before=signature）。注意该查询以地址为锚
 *        但不按 mint 过滤（混有 wSOL/其他代币腿），逐条 tokenTransfers 按 mint 精确匹配后输出；
 *        精数经 getAccountInfo 读 SPL Mint 布局第 44 字节（DAS /v0/assets 对同质化代币不可用）。
 *  最新块：有 key 走 Helius RPC，无 key 走公共 RPC getBlockHeight（用于调度健康检查）。
 *  光标语义：slot（block_number）+ cursor_time 双轨； transfers.value_raw 优先 rawTokenAmount（整数原值）。
 *  契约见 ./README.md。HELIUS_API_KEY 未配置时 hasCredentials()=false，编排层自动跳过该链。
 */
const CHAINS = { solana: 'Solana' };
const BLOCK_S = { solana: 0.4 };              // slot 400ms；仅用于游标初始化窗口估算
const WINDOW_MS_DEFAULT = 24 * 3600 * 1000;
const ROWS_PER_PAGE = 100;

const KEY = () => process.env.HELIUS_API_KEY || '';
const hasCredentials = () => !!KEY();

function apiKey() {
  const k = KEY();
  if (!k) throw new Error('HELIUS_API_KEY 未配置（免费注册 https://helius.dev）');
  return k;
}

/** JSON-RPC（Helius RPC 优先 → publicnode 的 Solana 节点（VPS 直连实测可达）→ 官方公共节点兜底） */
async function rpcCall(method, params) {
  const urls = KEY()
    ? [`https://mainnet.helius-rpc.com/?api-key=${KEY()}`, 'https://solana-rpc.publicnode.com']
    : ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) { lastErr = new Error(`http ${res.status}`); continue; }
      const data = await res.json();
      if (data.error) { lastErr = new Error(String(data.error.message || '').slice(0, 120)); continue; }
      return { ok: true, result: data.result };
    } catch (e) { lastErr = e; }
  }
  return { ok: false, error: lastErr || new Error('rpc failed') };
}

async function latestBlock() {
  const r = await rpcCall('getBlockHeight', []);
  return r.ok ? Number(r.result) || null : null;
}

/** 精数学习：getAccountInfo 读 SPL Mint 账户第 44 字节（decimals，u8）——DAS /v0/assets 对同质化代币报错，不可用 */
async function learnDecimals(mint) {
  const r = await rpcCall('getAccountInfo', [mint, { encoding: 'base64' }]);
  if (!r.ok || !r.result?.value?.data) return null;
  try {
    const raw = Buffer.from(r.result.value.data[0], 'base64');
    if (raw.length < 45) return null;
    const n = raw[44];
    return n >= 0 && n <= 12 ? n : null;
  } catch (e) { return null; }
}

/** 单条 token transfer → 统一行；value_raw 尽量取整数原值（rawTokenAmount），否则由十进制值还原 */
function toRow(tt, tx, dec, symbol, floor, priceUsd) {
  const raw = tt.rawTokenAmount?.tokenAmount;
  let valueRaw;
  if (raw !== undefined && raw !== null) {
    valueRaw = String(raw);
  } else {
    try { valueRaw = BigInt(Math.round(Number(tt.tokenAmount) * 10 ** dec)).toString(); } catch (e) { return null; }
  }
  if (floor > 0) {   // 预过滤下限（性能提示；精确过滤在编排层 processTx）
    let amount;
    try { amount = Number(BigInt(valueRaw)) / 10 ** dec; } catch (e) { return null; }
    if (!Number.isFinite(amount) || amount <= 0 || amount * priceUsd < floor) return null;
  }
  return {
    tx_hash: String(tx.signature || '').toLowerCase(),
    block_number: Number(tx.slot || 0),
    block_time: new Date(Number(tx.timestamp) * 1000).toISOString(),
    // 用户账户可能为 null（部分 CPI 不解析归属）：回退到 token 账户地址（同为真实链上地址）
    from_addr: tt.fromUserAccount || tt.fromTokenAccount || null,
    to_addr: tt.toUserAccount || tt.toTokenAccount || null,
    value_raw: valueRaw,
    decimals: dec,
    symbol: tt.tokenSymbol || symbol || null,
    source: 'helius',
  };
}

/** 主链路：mint 维度 TRANSFER 事件，按时间倒序翻页，越过 fromTime 即止 */
async function fetchTransfers(opts) {
  const mint = opts.contract;
  const toTime = Date.now();
  const fromTime = opts.fromTime ? Date.parse(opts.fromTime) : toTime - WINDOW_MS_DEFAULT;
  if (!Number.isFinite(fromTime) || fromTime >= toTime) {
    return { ok: true, complete: true, lastBlock: opts.fromBlock || 0, lastTime: new Date(toTime).toISOString(), transfers: [], learnedDecimals: null };
  }
  let dec = Number.isFinite(opts.decimals) && opts.decimals >= 0 ? opts.decimals : null;
  let learned = null;
  if (dec === null) {
    dec = await learnDecimals(mint);
    if (dec !== null) learned = dec;
  }
  const useDec = dec ?? 9;   // Solana 主流 mint 精数 6/9，缺学习时取 9（保守：数值偏小不虚报）
  const floor = Number.isFinite(opts.minUsdFloor) && Number.isFinite(opts.priceUsd) ? opts.minUsdFloor : 0;

  const transfers = [];
  let lastBlock = opts.fromBlock || 0, lastTime = new Date(fromTime).toISOString();
  let before = null, pages = 0, complete = false;
  // 页预算：地址锚定查询混有大量非目标代币行（实测 ~40% 命中），USDC/USDT 类超热 mint 需要更深的
  // 倒序切片才能覆盖到 ≥$100K 转账；SOLANA_MAX_PAGES 可覆盖（默认 20 页 = 2000 条/对/轮）
  const budget = Number(process.env.SOLANA_MAX_PAGES) || Math.max((opts.maxPages || 3) * 6, 20);
  while (pages < budget) {
    // 不带 type 过滤：地址锚定查询会混入 wSOL/其他代币/无转账行，mint 精确过滤在下方客户端完成
    const q = new URLSearchParams({ 'api-key': apiKey(), limit: String(ROWS_PER_PAGE) });
    if (before) q.set('before', before);
    const res = await fetch(`https://api.helius.xyz/v0/addresses/${mint}/transactions?${q}`, { signal: AbortSignal.timeout(30000) });
    if (res.status === 429) return { ok: false, reason: 'helius 429 限流（credits 不足或速率超限）' };
    if (!res.ok) return { ok: false, reason: `helius http ${res.status}` };
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return { ok: false, reason: 'helius 响应非数组' };
    if (!rows.length) { complete = true; break; }
    for (const tx of rows) {
      const ts = Number(tx.timestamp || 0) * 1000;
      if (ts <= fromTime) { complete = true; continue; }   // 越过窗口起点：本页剩余更旧，可停
      for (const tt of tx.tokenTransfers || []) {
        if (tt.mint && tt.mint !== mint) continue;
        const row = toRow(tt, tx, useDec, opts.symbol, floor, opts.priceUsd);
        if (!row || !row.from_addr || !row.to_addr) continue;   // 双端地址缺失（极端 CPI）无法入库
        lastBlock = Math.max(lastBlock, row.block_number);
        lastTime = row.block_time;
        transfers.push(row);
      }
    }
    pages++;
    before = rows[rows.length - 1].signature;
    const oldestTs = Number(rows[rows.length - 1].timestamp || 0) * 1000;
    if (oldestTs <= fromTime) { complete = true; break; }  // 页尾已越过起点
    if (rows.length < ROWS_PER_PAGE) { complete = true; break; }
  }
  return { ok: true, complete, lastBlock, lastTime, transfers, learnedDecimals: learned };
}

module.exports = {
  id: 'solana',
  chains: CHAINS,
  blockSeconds: BLOCK_S,
  pageCapacity: { main: ROWS_PER_PAGE, fallback: ROWS_PER_PAGE },   // Helius 100 行/页（编排层 reach 折算用）
  hasCredentials,
  latestBlock,
  fetchTransfers,
};
