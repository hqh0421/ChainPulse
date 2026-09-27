'use strict';
/** Etherscan V2 客户端：多链（chainid 切链）+ key 池轮换 + 限速步进（免费档 5 次/秒）
 *  ETHERSCAN_API_KEYS 逗号分隔多 key（不同账号额度叠加）；兼容旧 ETHERSCAN_API_KEY 单值。
 *  V2 特性：单 endpoint https://api.etherscan.io/v2/api，chainid 参数通吃 50+ 链。
 *  免费档限额：5 次/秒、10 万次/天、单次最多 1000 条；高峰期共享池可能被全体用户耗尽（报 rate limit）。
 */
const { getJSON, sleep } = require('./http');

const BASE = 'https://api.etherscan.io/v2/api';
const CHAIN_IDS = { ethereum: 1, bsc: 56, arbitrum: 42161, base: 8453, polygon: 137 };

const KEYS = (process.env.ETHERSCAN_API_KEYS || process.env.ETHERSCAN_API_KEY || '')
  .split(',').map(t => t.trim()).filter(Boolean);

let kIdx = 0;
const advance = () => { if (KEYS.length > 1) kIdx = (kIdx + 1) % KEYS.length; };

// 限速步进：全局最小调用间隔 220ms（< 5 次/秒），多 key 共享同一节奏
const MIN_GAP = 220;
let lastCall = 0;
async function pace() {
  const wait = lastCall + MIN_GAP - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
}

/**
 * Etherscan V2 GET。返回三类结果：
 *   { ok: true,  rows: [...] }        业务成功（含空数组）
 *   { ok: true,  data: {...} }        proxy 模块等非数组结果
 *   { ok: false, reason }             全部 key 轮换后仍失败（ratelimit | invalid | empty-err）
 * Etherscan 业务错误走 HTTP 200 + status:"0"，需在结果层判别而非 HTTP 层。
 */
async function esGet(params = {}) {
  let lastReason = 'unknown';
  const attempts = Math.max(KEYS.length, 1);
  for (let i = 0; i < attempts; i++) {
    await pace();
    const q = new URLSearchParams({ ...params, apikey: KEYS[kIdx] || '' });
    const res = await getJSON(`${BASE}?${q}`, { noRetryOnRateLimit: false });
    if (res.status !== 200 || !res.data) { lastReason = `http-${res.status}`; continue; }
    const d = res.data;
    if (Array.isArray(d.result)) return { ok: true, rows: d.result, message: d.message || '' };
    if (d.result && typeof d.result === 'object') return { ok: true, data: d.result, message: d.message || '' };
    // result 为字符串 = 业务错误；rate limit 类错误轮换 key 重试，其余（如 Invalid API Key）也换下一个 key
    const msg = String(d.result || d.message || '');
    if (/rate limit|daily/i.test(msg)) lastReason = 'ratelimit';
    else if (/invalid api key/i.test(msg)) lastReason = 'invalid-key';
    else lastReason = msg.slice(0, 120) || 'NOTOK';
    advance();
  }
  return { ok: false, reason: lastReason };
}

/** 按合约拉 ERC-20 转账流水（时间序）。空结果返回空数组（No transactions found 属正常）。 */
async function tokentx(chain, contract, { startBlock, endBlock = 99999999, page = 1, offset = 1000 } = {}) {
  const r = await esGet({
    chainid: String(CHAIN_IDS[chain] || chain),
    module: 'account', action: 'tokentx',
    contractaddress: contract,
    startblock: String(startBlock), endblock: String(endBlock),
    page: String(page), offset: String(offset), sort: 'asc',
  });
  return r;
}

/** 最新区块号（proxy 模块） */
async function latestBlock(chain) {
  const r = await esGet({ chainid: String(CHAIN_IDS[chain] || chain), module: 'proxy', action: 'eth_blockNumber' });
  if (r.ok && r.data && r.data.result) {
    const n = Number(BigInt(r.data.result));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

const KEY_COUNT = KEYS.length;
module.exports = { tokentx, latestBlock, CHAIN_IDS, KEY_COUNT };
