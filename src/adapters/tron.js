'use strict';
/** Tron 链适配器（tron）
 *  策略：TronGrid v1 事件接口按时间窗拉 TRC-20 Transfer（confirmed 过滤 + fingerprint 翻页）；
 *        精数经 triggerconstantcontract decimals() 链上学习（同 evm RPC 路径模式）。
 *  光标语义：Tron 事件按时间索引，本适配器用 opts.fromTime（= whale_cursors.cursor_time）做窗口起点，
 *        返回 lastTime 供编排层回写 cursor_time；fromBlock/toBlock 仅作展示与兜底，不参与取数。
 *  地址：链上返回 hex-20，统一转 Tron base58（T 开头）后入库。
 *  契约见 ./README.md；无 key 可用（TRONGRID_API_KEY 可选提额）。
 */
const crypto = require('crypto');
const { getJSON } = require('../lib/http');

const BASES = process.env.TRONGRID_BASE ? [process.env.TRONGRID_BASE] : ['https://api.trongrid.io', 'https://api.tronstack.io'];
const CHAINS = { tron: 'Tron' };
const BLOCK_S = { tron: 3 };
const WINDOW_MS_DEFAULT = 24 * 3600 * 1000;   // 首轮（无 cursor_time）回溯窗口
const ROWS_PER_PAGE = 200;
// TronGrid 事件接口单窗指纹翻页上限（防刷爆；USDT-Tron 日转账远超此数，靠下轮 cursor_time 续拉）
const MAX_PAGES = () => Number(process.env.TRON_MAX_PAGES) || 3;

const hasCredentials = () => true;   // 无 key 可用
function keyHeaders() {
  return process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {};
}

/** 双 base 故障切换（trongrid → tronstack，同款 java-tron HTTP 接口）：网络错误或非 200 即切换 */
async function apiGet(path) {
  let last;
  for (const base of BASES) {
    const r = await getJSON(base + path, { headers: keyHeaders() });
    if (r.status === 200) return r;
    last = r;
  }
  return last;
}
async function apiPost(path, body) {
  let last;
  for (const base of BASES) {
    try {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...keyHeaders() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 200 && data) return { status: 200, data };
      last = { status: res.status, data };
    } catch (e) { last = { status: 0, data: null }; }
  }
  return last;
}

// ── 地址编码：hex-20（0x + 40 位）→ Tron base58check（41 前缀 + sha256d 校验和）──
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Encode(buf) {
  let n = BigInt('0x' + buf.toString('hex')), out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function hexToTronAddress(hex) {
  const h = String(hex || '').toLowerCase().replace(/^0x/, '').padStart(40, '0');
  const payload = Buffer.concat([Buffer.from([0x41]), Buffer.from(h, 'hex')]);
  const checksum = crypto.createHash('sha256').update(crypto.createHash('sha256').update(payload).digest()).digest().subarray(0, 4);
  return base58Encode(Buffer.concat([payload, checksum]));
}

/** 链上精数：triggerconstantcontract decimals()（constant 调用免费；该端点仅支持 POST） */
async function learnDecimals(contract) {
  const { status, data } = await apiPost('/wallet/triggerconstantcontract', {
    owner_address: hexToTronAddress('0x' + '00'.repeat(20)),
    contract_address: contract,
    function_selector: 'decimals()',
    visible: true,
  });
  if (status !== 200 || !data || !Array.isArray(data.constant_result) || !data.constant_result.length) return null;
  try {
    const n = Number(BigInt('0x' + String(data.constant_result[0]).replace(/^0x/, '')));
    return n >= 0 && n <= 36 ? n : null;
  } catch (e) { return null; }
}

async function latestBlock() {
  const { status, data } = await apiGet('/wallet/getnowblock');
  if (status !== 200 || !data || !data.block_header) return null;
  return Number(data.block_header?.raw_data?.number) || null;
}

/** 主链路：confirmed Transfer 事件，时间窗 (fromTime, toTime]，fingerprint 翻页，升序 */
async function fetchTransfers(opts) {
  const { contract, symbol, decimals, maxPages, priceUsd, minUsdFloor } = opts;
  const toTime = Date.now();
  const fromTime = opts.fromTime ? Date.parse(opts.fromTime) : toTime - WINDOW_MS_DEFAULT;
  if (!Number.isFinite(fromTime) || fromTime >= toTime) {
    return { ok: true, complete: true, lastBlock: opts.fromBlock || 0, lastTime: new Date(toTime).toISOString(), transfers: [], learnedDecimals: null };
  }
  let dec = Number.isFinite(decimals) && decimals >= 0 ? decimals : null;
  let learned = null;
  if (dec === null) {
    dec = await learnDecimals(contract);
    if (dec !== null) learned = dec;
  }
  const useDec = dec ?? 6;
  const floor = Number.isFinite(minUsdFloor) && Number.isFinite(priceUsd) ? minUsdFloor : 0;

  const transfers = [];
  let lastBlock = opts.fromBlock || 0, lastTime = new Date(fromTime).toISOString();
  let fingerprint = null, pages = 0;
  while (pages < Math.max(maxPages || 3, 1) * 2) {   // Tron 200 行/页（EVM 1000 行），页数等比放宽
    const q = new URLSearchParams({
      event_name: 'Transfer', limit: String(ROWS_PER_PAGE), confirmed: 'true',
      // 时间过滤是块级粒度（ms 不可靠）：API 层不做 +1ms 边界，客户端跳过严格早于 fromTime 的行；
      // 边界块（ts === fromTime）重取，重复行由 transfers UNIQUE 约束幂等去重
      min_timestamp: String(fromTime), max_timestamp: String(toTime),
      order_by: 'block_timestamp,asc',
    });
    if (fingerprint) q.set('fingerprint', fingerprint);
    const { status, data } = await apiGet(`/v1/contracts/${contract}/events?${q}`);
    if (status !== 200 || !data || data.success !== true) {
      return { ok: false, reason: `trongrid http ${status}` };
    }
    const events = data.data || [];
    for (const e of events) {
      if (e._unconfirmed) continue;
      const ts = Number(e.block_timestamp);
      if (ts < fromTime) continue;
      const row = {
        tx_hash: String(e.transaction_id || '').toLowerCase(),
        block_number: Number(e.block_number),
        block_time: new Date(ts).toISOString(),
        from_addr: hexToTronAddress(e.result?.from),
        to_addr: hexToTronAddress(e.result?.to),
        value_raw: String(e.result?.value ?? '0'),
        decimals: useDec,
        symbol: symbol || null,
        source: 'trongrid',
      };
      if (floor > 0) {   // 预过滤下限（性能提示；精确过滤在编排层 processTx）
        let amount;
        try { amount = Number(BigInt(row.value_raw)) / 10 ** useDec; } catch (err) { continue; }
        if (!Number.isFinite(amount) || amount <= 0 || amount * priceUsd < floor) continue;
      }
      lastBlock = Math.max(lastBlock, row.block_number);
      lastTime = new Date(ts).toISOString();
      transfers.push(row);
    }
    pages++;
    fingerprint = data.meta?.fingerprint && (data.meta?.links?.next ? data.meta.fingerprint : null);
    if (!fingerprint || !events.length) break;
  }
  return { ok: true, complete: !fingerprint, lastBlock, lastTime, transfers, learnedDecimals: learned };
}

module.exports = {
  id: 'tron',
  chains: CHAINS,
  blockSeconds: BLOCK_S,
  pageCapacity: { main: 400, fallback: 400 },   // 200 行/页折算占位（Tron 走时间游标，reach 仅防呆）
  hasCredentials,
  latestBlock,
  fetchTransfers,
};
