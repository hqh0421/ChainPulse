'use strict';
/** V2 步骤：链上大额转账采集（编排层）
 *  用法：node src/collect-whales.js [--limit 50]
 *  前置：ETHERSCAN_API_KEYS（未配置自动跳过；WHALES_FORCE_RPC=1 纯公共 RPC 模式）；WHALES_ENABLED=0 关闭；WHALES_RPC_FALLBACK=0 关兜底
 *  逻辑：每 (链,合约) 增量游标 → 经 src/adapters/ 取 24h 起步窗口内 Transfer → USD 折算过滤分级 → 幂等入库
 *        → L3/L4（≥$10M）生成 events(type='whale') 接入动态 Feed；翻页超限记游标下轮续拉。
 *  取数策略（分页/兜底/精数学习）在 src/adapters/，本文件只做编排：不出现任何链特有调用。
 */
const dotenv = require('./lib/dotenv');
const { sleep } = require('./lib/http');
const db = require('./db');
const logger = require('./lib/logger');
const { ADAPTERS, getAdapter, CHAIN_LABEL, anyAdapterReady } = require('./adapters');

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--limit') + 1]) || Infinity;

// ── 配置（默认值即 doc 03 决策点 2/3/5 的推荐值，均可环境变量覆盖）──
const WHALE_MIN_USD = Number(process.env.WHALE_MIN_USD) || 100000;
const WHALE_MAX_PAGES = Number(process.env.WHALE_MAX_PAGES) || 3;
const RPC_FALLBACK = process.env.WHALES_RPC_FALLBACK !== '0';   // 默认开
const WHALES_FORCE_RPC = process.env.WHALES_FORCE_RPC === '1';  // 纯 RPC 模式：Etherscan 被墙/无 key 的部署（如国内 VPS）全走公共 RPC
const WATCH_MIN_USD = Number(process.env.WATCH_MIN_USD) || 10000;    // 关注钱包入库下限（低于大额门槛也可入库）
const WATCH_ALERT_USD = Number(process.env.WATCH_ALERT_USD) || 100000; // 关注钱包触发 ⭐ 动态的金额下限
const WINDOW_H = 24;                                             // 首轮回溯窗口（小时）

const now = () => new Date().toISOString();
const insTransfer = db.prepare(`
  INSERT OR IGNORE INTO transfers
    (coin_id, chain, tx_hash, block_number, block_time, contract, symbol, from_addr, to_addr, amount, amount_usd, level, source, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
try { db.exec('ALTER TABLE whale_cursors ADD COLUMN last_err TEXT'); } catch (e) {}  // 轻量迁移：记录上轮失败原因（须在语句 prepare 前执行）
const insEvent = db.prepare(`INSERT INTO events (coin_id, repo_id, type, text, adds, dels, occurred_at, created_at) VALUES (?, NULL, 'whale', ?, 0, 0, ?, ?)`);
const insWatchEvent = db.prepare(`INSERT INTO events (coin_id, repo_id, type, text, adds, dels, occurred_at, created_at) VALUES (?, NULL, 'watch', ?, 0, 0, ?, ?)`);
const getCursorRow = db.prepare(`SELECT * FROM whale_cursors WHERE chain=? AND contract=?`);
const insCursor = db.prepare(`INSERT OR IGNORE INTO whale_cursors (chain, contract, cursor_block, updated_at) VALUES (?, ?, NULL, ?)`);
const updCursorOk = db.prepare(`UPDATE whale_cursors SET cursor_block=?, cursor_time=?, fail_count=0, source=?, last_err=?, updated_at=? WHERE chain=? AND contract=?`);
const updCursorFail = db.prepare(`UPDATE whale_cursors SET fail_count=CASE WHEN fail_count<99 THEN fail_count+1 ELSE fail_count END, last_err=?, updated_at=? WHERE chain=? AND contract=?`);

// ── A/B 路线：地址标签 + 关注钱包 ──
const SEED_LABELS = require('./address-labels.json');
const SEED_WALLETS = require('./watch-wallets.json');
// 地址格式放宽：EVM(0x) / Tron(T+base58) / BTC(bech32 或 legacy) / Solana(base58 32-44)。
// 注意 base58/bech32 区分大小写，只有 EVM 地址小写化。
function normAddr(a) {
  a = String(a);
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a;
}
const ADDR_OK = (a) =>
  /^0x[0-9a-f]{40}$/.test(a) ||
  /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a) ||
  /^bc1[a-z0-9]{25,62}$/.test(a) ||
  /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(a) ||
  /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
// 链 ↔ 地址格式匹配（"*" 通配展开时防止 EVM 地址写进 bitcoin/tron/solana 等非 EVM 链）
function addrMatchesChain(chain, a) {
  if (chain === 'tron') return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  if (chain === 'bitcoin') return /^bc1[a-z0-9]{25,62}$/.test(a) || /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(a);
  if (chain === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) && !/^0x/.test(a);
  return /^0x[0-9a-f]{40}$/.test(a);   // EVM 5 链
}
let LABELS = new Map();   // chain:addr → { label, type }
let WATCH = new Map();    // chain:addr → alias

/** 标签种子幂等入库（address-labels.json → address_labels 表；"*" 通配全部已注册链） */
function loadAddressLabels() {
  const ins = db.prepare(`INSERT OR IGNORE INTO address_labels (chain, address, label, entity, type, source) VALUES (?, ?, ?, ?, ?, 'seed:address-labels.json')`);
  // 一次性清理："*" 通配曾把 EVM 地址误写进非 EVM 链（新链接入过渡期污染），格式不符即清除
  db.exec(`DELETE FROM address_labels WHERE address LIKE '0x%' AND chain IN ('tron', 'solana', 'bitcoin')`);
  let n = 0;
  for (const [chainKey, addrs] of Object.entries(SEED_LABELS)) {
    if (chainKey.startsWith('_')) continue;
    const chains = chainKey === '*' ? Object.keys(CHAIN_LABEL) : [chainKey];
    for (const chain of chains) {
      if (!CHAIN_LABEL[chain]) continue;
      for (const [addr, meta] of Object.entries(addrs)) {
        const a = normAddr(addr);
        if (!ADDR_OK(a) || !addrMatchesChain(chain, a)) continue;
        n += ins.run(chain, a, String(meta.label || meta), meta.entity || null, meta.type || null).changes;
      }
    }
  }
  return n;
}

/** 关注名单镜像同步（watch-wallets.json 为唯一真源：文件里没有的即删除） */
function syncWatchWallets() {
  const nowTs = now();
  const up = db.prepare(`INSERT INTO watch_wallets (chain, address, alias, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chain, address) DO UPDATE SET alias=excluded.alias`);
  const rows = db.prepare(`SELECT id, chain, address FROM watch_wallets`).all();
  const want = new Set();
  let n = 0;
  for (const [chainKey, addrs] of Object.entries(SEED_WALLETS)) {
    if (chainKey.startsWith('_') || !CHAIN_LABEL[chainKey]) continue;
    for (const [addr, meta] of Object.entries(addrs)) {
      const a = normAddr(addr);
      if (!ADDR_OK(a)) continue;
      want.add(chainKey + ':' + a);
      up.run(chainKey, a, (meta && typeof meta === 'object' ? meta.alias : meta) || null, nowTs);
      n++;
    }
  }
  const del = db.prepare(`DELETE FROM watch_wallets WHERE id=?`);
  let removed = 0;
  for (const r of rows) {
    if (!want.has(r.chain + ':' + r.address)) { del.run(r.id); removed++; }
  }
  return { active: n, removed };
}

/** 地址方向标注（事件文本用）：→ Binance（流入）/ Binance →（流出）/ A → B（内部互转） */
function dirLabel(chain, fromAddr, toAddr) {
  const f = LABELS.get(chain + ':' + fromAddr), t = LABELS.get(chain + ':' + toAddr);
  if (f && t) return `（${f.label} → ${t.label}）`;
  if (t) return `（→ ${t.label}）`;
  if (f) return `（${f.label} →）`;
  return '';
}

const usdShort = n => n >= 1e8 ? `$${(n / 1e8).toFixed(1)}亿` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`;
const amtShort = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toFixed(2);
const levelOf = usd => usd >= 100e6 ? 4 : usd >= 10e6 ? 3 : usd >= 1e6 ? 2 : 1;

/** 单条转账：USD 折算 → 阈值过滤（关注钱包走低门槛）→ 分级 → 幂等入库
 *  返回 { level, ev?, watchEv? }：ev 为 L3/L4 大额动态参数，watchEv 为关注钱包流入/流出动态参数 */
function processTx(pair, t) {
  const dec = Number.isFinite(t.decimals) && t.decimals >= 0 ? t.decimals : (pair.decimals ?? 18);
  let amount;
  try { amount = Number(BigInt(t.value_raw)) / 10 ** dec; } catch (e) { return null; }
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const usd = amount * pair.price_usd;
  const watchHit = WATCH.has(pair.chain + ':' + t.from_addr) || WATCH.has(pair.chain + ':' + t.to_addr);
  if (usd < (watchHit ? WATCH_MIN_USD : WHALE_MIN_USD)) return null;
  const level = levelOf(usd);
  const r = insTransfer.run(
    pair.coin_id, pair.chain, t.tx_hash, t.block_number, t.block_time, pair.contract,
    t.symbol || pair.symbol || null, t.from_addr, t.to_addr, amount, usd, level, t.source, now()
  );
  if (r.changes === 0) return null;   // 已存在（幂等去重）
  const sym = t.symbol || pair.symbol || '';
  const dir = dirLabel(pair.chain, t.from_addr, t.to_addr);
  const ev = level >= 3 ? (() => {
    const dot = ['🟠', '🔴'][level - 3];
    return { block_time: t.block_time,
      text: `${dot} 大额转账 ${usdShort(usd)} · ${amtShort(amount)} ${sym}${dir ? ' ' + dir : ''}（${CHAIN_LABEL[pair.chain]}）` };
  })() : null;
  let watchEv = null;
  if (watchHit && usd >= WATCH_ALERT_USD) {
    const toHit = WATCH.has(pair.chain + ':' + t.to_addr), fromHit = WATCH.has(pair.chain + ':' + t.from_addr);
    const alias = (toHit ? WATCH.get(pair.chain + ':' + t.to_addr) : null) || (fromHit ? WATCH.get(pair.chain + ':' + t.from_addr) : null) || t.to_addr.slice(0, 10);
    const arrow = toHit && fromHit ? `${alias} 内部互转` : toHit ? `${alias} 流入` : `${alias} 流出`;
    watchEv = { block_time: t.block_time,
      text: `⭐ ${arrow} ${usdShort(usd)} · ${amtShort(amount)} ${sym}${dir ? ' ' + dir : ''}（${CHAIN_LABEL[pair.chain]}）` };
  }
  return { level, ev, watchEv };
}

/** 地址驱动型适配器（如 btc）的监控地址：LABELS + WATCH 中该链全部地址（且格式匹配该链） */
function chainAddresses(chain) {
  const s = new Set();
  for (const k of LABELS.keys()) if (k.startsWith(chain + ':')) s.add(k.slice(chain.length + 1));
  for (const k of WATCH.keys()) if (k.startsWith(chain + ':')) s.add(k.slice(chain.length + 1));
  return [...s].filter(a => addrMatchesChain(chain, a));
}

/** 单 (链,合约) 采集：适配器取数 → 学习精数回填 → processTx 过滤分级入库 → 单对汇总
 *  fromTime：游标时间（Tron 类时间索引链用作窗口起点，EVM 忽略） */
async function collectPair(adapter, pair, startFrom, latest, useRpc, fromTime) {
  const r = await adapter.fetchTransfers({
    chain: pair.chain, contract: pair.contract, symbol: pair.symbol, decimals: pair.decimals,
    fromBlock: startFrom, toBlock: latest, maxPages: WHALE_MAX_PAGES,
    priceUsd: pair.price_usd,
    minUsdFloor: Math.min(WHALE_MIN_USD, WATCH_MIN_USD),   // 预过滤下限（性能提示；关注钱包低门槛转账靠它保留）
    forceRpc: useRpc,
    fromTime,
    addresses: adapter.addressDriven ? chainAddresses(pair.chain) : undefined,
  });
  const out = { ok: r.ok, reason: r.reason, complete: r.complete, lastBlock: r.lastBlock, lastTime: r.lastTime, scanned: 0, inserted: 0, events: [], watchEvents: [], byLevel: {} };
  if (!r.ok) return out;
  if (Number.isFinite(r.learnedDecimals) && r.learnedDecimals !== pair.decimals) {
    db.prepare(`UPDATE token_contracts SET decimals=? WHERE chain=? AND contract=?`).run(r.learnedDecimals, pair.chain, pair.contract);
    pair.decimals = r.learnedDecimals;
  }
  for (const t of r.transfers) {
    out.scanned++;
    const res = processTx(pair, t);
    if (res) {
      out.inserted++; out.byLevel[res.level] = (out.byLevel[res.level] || 0) + 1;
      if (res.ev && out.events.length < 10) out.events.push(res.ev);
      if (res.watchEv && out.watchEvents.length < 10) out.watchEvents.push(res.watchEv);
    }
  }
  return out;
}

async function main() {
  if (process.env.WHALES_ENABLED === '0') { console.log('WHALES_ENABLED=0，大额采集关闭'); return; }
  if (!WHALES_FORCE_RPC && !anyAdapterReady()) {
    logger.warn('whales', '未配置 ETHERSCAN_API_KEYS，本轮大额采集跳过（免费申请：https://etherscan.io/apis → API Keys；或 WHALES_FORCE_RPC=1 走纯公共 RPC）');
    return;
  }

  // A/B 路线：加载地址标签与关注名单（JSON 种子 → 表）
  const newLabels = loadAddressLabels();
  const wsync = syncWatchWallets();
  for (const r of db.prepare(`SELECT chain, address, label, type FROM address_labels`).all()) LABELS.set(r.chain + ':' + r.address, r);
  for (const r of db.prepare(`SELECT chain, address, alias FROM watch_wallets`).all()) WATCH.set(r.chain + ':' + r.address, r.alias);
  if (newLabels || wsync.active || wsync.removed) {
    logger.info('whales', `标签/名单：address_labels ${LABELS.size} 条（新增种子 ${newLabels}）· 关注钱包 ${WATCH.size} 个（同步 ${wsync.active}/移除 ${wsync.removed}，门槛 ${usdShort(WATCH_MIN_USD)}，⭐ 阈值 ${usdShort(WATCH_ALERT_USD)}）`);
  }

  const pairs = db.prepare(`
    SELECT tc.chain, tc.contract, tc.decimals, c.id AS coin_id, c.symbol, c.price_usd
    FROM token_contracts tc JOIN coins c ON c.id = tc.coin_id
    WHERE c.status='active' AND c.price_usd IS NOT NULL
    ORDER BY c.rank ${limit === Infinity ? '' : 'LIMIT ?'}
  `).all(...(limit === Infinity ? [] : [limit]));
  const noPrice = db.prepare(`
    SELECT COUNT(*) n FROM token_contracts tc JOIN coins c ON c.id = tc.coin_id
    WHERE c.status='active' AND c.price_usd IS NULL`).get().n;
  if (!pairs.length) {
    logger.warn('whales', `无可用 (链,合约) 对（先跑 sync-contracts 建立映射${noPrice ? '；另有 ' + noPrice + ' 个映射币缺 price_usd，待榜单同步补价' : ''}）`);
    return;
  }
  logger.info('whales', `大额采集开始：${pairs.length} 对 (链,合约)，阈值 ${usdShort(WHALE_MIN_USD)}，翻页上限 ${WHALE_MAX_PAGES}，RPC 兜底 ${RPC_FALLBACK ? '开' : '关'}${noPrice ? `（${noPrice} 对缺价格本轮跳过）` : ''}`);

  // 每链最新区块（适配器内部：Etherscan 优先，失败落公共节点；纯 RPC 模式直连节点）
  const latestByChain = {};
  for (const chain of [...new Set(pairs.map(p => p.chain))]) {
    const adapter = getAdapter(chain);
    latestByChain[chain] = adapter ? await adapter.latestBlock(chain, { preferEtherscan: !WHALES_FORCE_RPC }) : null;
    logger.info('whales', `${CHAIN_LABEL[chain] || chain} 最新区块：${latestByChain[chain] ?? '获取失败'}`);
  }

  const stat = { scanned: 0, inserted: 0, byLevel: { 1: 0, 2: 0, 3: 0, 4: 0 }, sources: { etherscan: 0, rpc: 0 }, pairsOk: 0, pairsFail: 0, backlog: 0, watchEvents: 0 };
  const skippedAdapters = new Set();
  for (const pair of pairs) {
    const adapter = getAdapter(pair.chain);
    if (!adapter) { logger.warn('whales', `${pair.symbol}·${pair.chain} 未注册适配器，跳过（见 src/adapters/README.md）`); continue; }
    if (adapter.hasCredentials && !adapter.hasCredentials()) {
      if (!skippedAdapters.has(adapter.id)) {
        skippedAdapters.add(adapter.id);
        logger.warn('whales', `${adapter.id} 适配器缺凭证，本轮跳过其 ${pairs.filter(p => getAdapter(p.chain) === adapter).length} 对（配置后自动生效）`);
      }
      continue;
    }
    const latest = latestByChain[pair.chain];
    if (!latest) continue;
    let cur = getCursorRow.get(pair.chain, pair.contract);
    if (!cur) { insCursor.run(pair.chain, pair.contract, now()); cur = getCursorRow.get(pair.chain, pair.contract); }
    // 选源：纯 RPC 模式；或免费档不支持的链（永久性）/连续失败 ≥2 轮 → 公共 RPC 兜底
    const useRpc = WHALES_FORCE_RPC || (RPC_FALLBACK && (cur.fail_count >= 2 || (adapter.UNSUP_RE && adapter.UNSUP_RE.test(cur.last_err || ''))));

    const from = cur.cursor_block ?? Math.max(1, latest - Math.floor(WINDOW_H * 3600 / (adapter.blockSeconds[pair.chain] || 12)));
    // 追新跳跃：游标落后超过 3 倍单轮消化能力时直接跳到"最新 - 单轮能力"处，
    // 热门对（USDT-BSC 日转账 >20 万笔）永远追不平全量，保新鲜度优于补历史（冷门对不受影响）
    const reach = WHALE_MAX_PAGES * (useRpc ? adapter.pageCapacity.fallback : adapter.pageCapacity.main);
    let startFrom = from;
    if (latest - from > reach * 3) {
      startFrom = latest - reach;
      logger.info('whales', `${pair.symbol}·${CHAIN_LABEL[pair.chain]} 游标落后 ${latest - from} 块 > 消化能力，追新跳跃至 ${startFrom}（接受区间缺口）`);
    }
    if (startFrom >= latest) { updCursorOk.run(from, cur.cursor_time, cur.source || 'etherscan', cur.last_err || null, now(), pair.chain, pair.contract); continue; }

    let r;
    try {
      r = await collectPair(adapter, pair, startFrom, latest, useRpc, cur.cursor_time);
    } catch (e) {
      r = { ok: false, reason: e.message, scanned: 0, inserted: 0 };
    }
    if (r.ok) {
      // RPC 兜底成功时保留 last_err（链不支持的锁定标记）；Etherscan 成功则清除
      updCursorOk.run(r.lastBlock, r.lastTime || now(), useRpc ? 'rpc' : 'etherscan', useRpc ? (cur.last_err || null) : null, now(), pair.chain, pair.contract);
      stat.pairsOk++; stat.scanned += r.scanned; stat.inserted += r.inserted;
      stat.sources[useRpc ? 'rpc' : 'etherscan']++;
      if (!r.complete) stat.backlog++;
      for (const l of [1, 2, 3, 4]) stat.byLevel[l] += r.byLevel?.[l] || 0;
      for (const ev of r.events) {
        insEvent.run(pair.coin_id, ev.text, ev.block_time, now());
      }
      for (const wev of r.watchEvents || []) {
        insWatchEvent.run(pair.coin_id, wev.text, wev.block_time, now());
        stat.watchEvents++;
      }
      if (r.inserted > 0) logger.info('whales', `${pair.symbol}·${CHAIN_LABEL[pair.chain]} 新增大额 ${r.inserted}（扫 ${r.scanned} 条${r.complete ? '' : '，翻页超限下轮续拉'}）`);
    } else {
      updCursorFail.run((r.reason || 'unknown').slice(0, 200), now(), pair.chain, pair.contract);
      stat.pairsFail++;
      if (adapter.UNSUP_RE && adapter.UNSUP_RE.test(r.reason || '')) {
        logger.warn('whales', `${pair.symbol}·${CHAIN_LABEL[pair.chain]} Etherscan 免费档不支持该链 → 下轮起固定走公共 RPC 兜底`);
      } else {
        logger.warn('whales', `${pair.symbol}·${CHAIN_LABEL[pair.chain]} ${useRpc ? 'RPC' : 'Etherscan'} 采集失败：${r.reason}${!useRpc && RPC_FALLBACK ? '（连续失败 2 轮将切 RPC 兜底）' : ''}`);
      }
    }
    await sleep(60);
  }

  const tot = db.prepare(`SELECT COUNT(*) n FROM transfers`).get().n;
  logger.info('whales', `大额采集完成：扫描 ${stat.scanned} 条 → 入库 ${stat.inserted}（L1 ${stat.byLevel[1]} / L2 ${stat.byLevel[2]} / L3 ${stat.byLevel[3]} / L4 ${stat.byLevel[4]}）· ⭐ 关注动态 ${stat.watchEvents} · 来源 E ${stat.sources.etherscan}/R ${stat.sources.rpc} · 失败对 ${stat.pairsFail} · 有积压对 ${stat.backlog} · transfers 总量 ${tot}`);
}

main().catch(e => { logger.error('whales', String(e && e.stack || e)); process.exit(1); });
