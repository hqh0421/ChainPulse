'use strict';
/** 链适配器注册表：新链接入 = 写 adapters/<chain>.js 实现契约（见 README.md）→ 在 ADAPTERS 注册 */
const evm = require('./evm');
const tron = require('./tron');
const solana = require('./solana');
const btc = require('./btc');

const ADAPTERS = [evm, tron, solana, btc];

/** 按链名解析适配器；未注册返回 null（编排层跳过并告警） */
function getAdapter(chain) {
  return ADAPTERS.find(a => chain in a.chains) || null;
}

/** 全部适配器链名 → 显示名合并；collect-whales 的 "*" 通配展开、日志文案基于此 */
const CHAIN_LABEL = Object.assign({}, ...ADAPTERS.map(a => a.chains));

/** 是否至少有一个适配器可用：需要凭证的适配器至少一个有凭证；不需要凭证的（如 mempool.space）视为就绪 */
function anyAdapterReady() {
  const gated = ADAPTERS.filter(a => typeof a.hasCredentials === 'function');
  return gated.length === 0 || gated.some(a => a.hasCredentials());
}

module.exports = { ADAPTERS, getAdapter, CHAIN_LABEL, anyAdapterReady };
