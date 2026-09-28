'use strict';
/** 公共 RPC 兜底客户端：eth_getLogs 按 Transfer topic 扫区块日志，自行解码（零依赖）
 *  用途：① Etherscan 免费档不支持的链（BSC/Base）与限流/共享池耗尽时接管；② 翻页大户不吃 Etherscan 额度。
 *  节点：BSC/Base 用官方节点，其余 publicnode.com；可用 RPC_URL_<CHAIN大写> 覆盖（如 RPC_URL_ETHEREUM）。
 *  注意：eth_getLogs 不含区块时间，需按块号回查 eth_getBlockByNumber（带内存缓存）。
 */
const { sleep } = require('./http');

// ERC-20 Transfer 事件签名 keccak256("Transfer(address,address,uint256)")
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// 每链节点池：2026-09-28 VPS 直连实测排序（全部矩阵验证通过；llamarpc 全挂、cloudflare-eth 限流、
// polygon-rpc.com 已 401 强制鉴权均已剔除）。BSC 的 dataseed 块号/冷合约可用但热合约 getLogs 硬限制
// ——rpcCall 的范围提示保留机制保证它不再污染 publicnode 的可行动错误。
const RPC_ENDPOINTS = {
  ethereum: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth'],
  bsc: ['https://bsc-rpc.publicnode.com', 'https://1rpc.io/bnb', 'https://bsc-dataseed.bnbchain.org'],
  arbitrum: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc', 'https://arb.drpc.org'],
  base: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.drpc.org'],
  polygon: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'],
};

// 轮换指针：某节点连续失败时切到池内下一个（进程内记忆，均摊限流压力）
const rotateIdx = {};
function endpoints(chain) {
  const env = process.env['RPC_URL_' + String(chain).toUpperCase()];
  return env ? [env] : (RPC_ENDPOINTS[chain] || []);
}
function rpcUrl(chain) {
  const pool = endpoints(chain);
  if (!pool.length) return null;
  const i = rotateIdx[chain] || 0;
  return pool[i % pool.length];
}
function rotate(chain) {
  const pool = endpoints(chain);
  if (pool.length > 1) rotateIdx[chain] = ((rotateIdx[chain] || 0) + 1) % pool.length;
}

// 限速步进：全局最小调用间隔 300ms（公共节点对突发/大 Volume 敏感，WAF 会 403）
const MIN_GAP = 300;
let lastCall = 0;
async function pace() {
  const wait = lastCall + MIN_GAP - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
}

/** JSON-RPC POST（超时 + 重试换节点 + 限速步进）。返回 { ok, result, error }
 *  多节点轮换失败时，优先返回带 "retry with the range" 的错误——那是唯一可行动的提示
 *  （publicnode 超结果集时附带的精确可用区间），绝不能被后续节点的笼统报错覆盖。 */
async function rpcCall(chain, method, params = [], { timeoutMs = 20000 } = {}) {
  if (!endpoints(chain).length) return { ok: false, error: new Error(`链 ${chain} 未配置 RPC 地址`) };
  const attempts = Math.max(endpoints(chain).length, 1);
  let lastErr, hintErr;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      await pace();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(rpcUrl(chain), {
        method: 'POST',
        // 无 UA 会被 Cloudflare/WAF 直接 403（实测 publicnode）
        headers: { 'content-type': 'application/json', 'user-agent': 'ChainPulse/0.1 (+crypto onchain radar)' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.status !== 200) {
        // 记录响应体前 120 字符，便于区分 WAF 拦截 / 节点限流 / 参数问题
        const body = await res.text().catch(() => '');
        lastErr = new Error(`RPC http ${res.status}: ${body.slice(0, 120) || '无响应体'}`);
        rotate(chain);
        continue;
      }
      const data = await res.json();
      if (data.error) {
        lastErr = new Error(String(data.error.message || JSON.stringify(data.error)).slice(0, 160));
        if (/retry with the range/i.test(lastErr.message) && !hintErr) hintErr = lastErr;
        rotate(chain);
        continue;
      }
      return { ok: true, result: data.result };
    } catch (e) {
      lastErr = e;
      rotate(chain);
    }
  }
  return { ok: false, error: hintErr || lastErr || new Error('rpc failed') };
}

async function ethBlockNumber(chain) {
  const r = await rpcCall(chain, 'eth_blockNumber');
  return r.ok ? Number(BigInt(r.result)) : null;
}

/**
 * 按合约拉一段区块区间的 Transfer 日志。
 * 返回 { ok, logs } 或 { ok:false, error }（调用方对报错按"区间过大"处理：缩小区间重试）。
 */
async function getLogs(chain, address, fromBlock, toBlock) {
  const r = await rpcCall(chain, 'eth_getLogs', [{
    address: address.toLowerCase(),
    topics: [TRANSFER_TOPIC],
    fromBlock: '0x' + BigInt(fromBlock).toString(16),
    toBlock: '0x' + BigInt(toBlock).toString(16),
  }], { timeoutMs: 30000 });
  if (!r.ok) return r;
  return { ok: true, logs: Array.isArray(r.result) ? r.result : [] };
}

// 区块时间戳缓存（进程内，按链分桶）
const tsCache = new Map();
async function getBlockTimestamp(chain, blockNumber) {
  const key = `${chain}:${blockNumber}`;
  if (tsCache.has(key)) return tsCache.get(key);
  const r = await rpcCall(chain, 'eth_getBlockByNumber', ['0x' + BigInt(blockNumber).toString(16), false]);
  let ts = null;
  if (r.ok && r.result && r.result.timestamp) ts = Number(BigInt(r.result.timestamp));
  if (tsCache.size > 20000) tsCache.clear();
  tsCache.set(key, ts);
  return ts;
}

/** ERC-20 decimals()：eth_call 选择器 0x313ce567（免费档不支持的链拿不到 Etherscan 逐笔精数，用此兜底） */
async function getTokenDecimals(chain, address) {
  const r = await rpcCall(chain, 'eth_call', [{ to: address.toLowerCase(), data: '0x313ce567' }, 'latest']);
  if (!r.ok || !r.result || r.result === '0x') return null;
  try {
    const n = Number(BigInt(r.result));
    return n >= 0 && n <= 36 ? n : null;
  } catch (e) { return null; }
}

/** Transfer 日志解码：topics[1]=from topics[2]=to（32 字节左补零），data=amount（hex） */
function decodeTransferLog(log) {
  try {
    const topics = log.topics || [];
    if (topics.length < 3) return null;
    return {
      tx_hash: (log.transactionHash || '').toLowerCase(),
      block_number: Number(BigInt(log.blockNumber)),
      from_addr: '0x' + topics[1].slice(26),
      to_addr: '0x' + topics[2].slice(26),
      value_raw: BigInt(log.data || '0x0').toString(),
    };
  } catch (e) { return null; }
}

module.exports = { rpcCall, ethBlockNumber, getLogs, getBlockTimestamp, getTokenDecimals, decodeTransferLog, TRANSFER_TOPIC, RPC_ENDPOINTS };
