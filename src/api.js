'use strict';
/** ChainPulse API + 静态前端服务（node:http，零依赖）
 *  用法：node src/api.js  → http://localhost:8399
 */
const dotenv = require('./lib/dotenv');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const db = require('./db');
const scheduler = require('./scheduler');
const gh = require('./lib/gh');
const logger = require('./lib/logger');
const { TAGS, CORE_TAGS } = require('./lib/semantics');
const { usdFmt } = require('./lib/market');
const { toCSV } = require('./lib/csv');

const PORT = Number(process.env.PORT) || 8399;
const WEB_DIR = path.join(__dirname, '..', 'web');
const BOT = `AND (COALESCE(cm.author_login,'') NOT LIKE '%bot%' AND COALESCE(cm.author_name,'') NOT LIKE '%bot%' AND COALESCE(cm.author_login,'') != 'web-flow')`;
// KPI 口径治理：零地址参与（铸造/销毁）非市场行为；单笔 >$100 亿视为桥上假币×主网价类失真，均不计入统计
const KPI_GUARD = `AND from_addr != '${'0'.repeat(42)}' AND to_addr != '${'0'.repeat(42)}' AND amount_usd < 1e10`;

const json = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(data));
};

/** 服务端 USD 短格式（背离提示等文本用） */
const usdFmtCn = n => Math.abs(n) >= 1e8 ? `$${(n / 1e8).toFixed(1)} 亿` : Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${(n / 1e3).toFixed(0)}K`;

/** 每个活跃币种的聚合指标（核心查询；非协议代码仓库不计入活跃度） */
function coinMetrics(where = '', params = []) {
  return db.prepare(`
    SELECT co.id, co.cg_id, co.rank, co.name, co.symbol, co.chain, co.category, co.status,
           (SELECT COUNT(*) FROM repos r WHERE r.coin_id = co.id) AS repo_count,
           COALESCE((SELECT SUM(r.releases_30d) FROM repos r WHERE r.coin_id = co.id), 0) AS rel30,
           COALESCE((SELECT SUM(n.c) FROM (
             SELECT COUNT(*) c FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
               AND cm.committed_at >= datetime('now','-30 days') GROUP BY r.id) n), 0) AS c30,
           COALESCE((SELECT SUM(n.c) FROM (
             SELECT COUNT(*) c FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
               AND cm.committed_at >= datetime('now','-7 days') GROUP BY r.id) n), 0) AS c7,
           COALESCE((SELECT COUNT(DISTINCT COALESCE(cm.author_login, cm.author_name)) FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
               AND cm.committed_at >= datetime('now','-30 days')), 0) AS devs30,
           COALESCE((SELECT SUM(cm.additions) FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
               AND cm.committed_at >= datetime('now','-30 days')), 0) AS adds,
           COALESCE((SELECT SUM(cm.deletions) FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
               AND cm.committed_at >= datetime('now','-30 days')), 0) AS dels,
           (SELECT MAX(cm.committed_at) FROM commits cm JOIN repos r ON r.id=cm.repo_id
             WHERE r.coin_id=co.id AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}) AS last_push
    FROM coins co WHERE 1=1 ${where} ORDER BY co.rank
  `).all(...params);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    // ---------- API ----------
    if (url.pathname === '/api/overview') {
      const coins = db.prepare(`SELECT COUNT(*) n FROM coins WHERE status='active'`).get().n;
      const repos = db.prepare(`SELECT COUNT(*) n FROM repos r JOIN coins c ON c.id=r.coin_id WHERE c.status='active'`).get().n;
      const c24 = db.prepare(`SELECT COUNT(*) n FROM commits cm WHERE cm.doc_only=0 ${BOT} AND cm.committed_at >= datetime('now','-1 day')`).get().n;
      const pr24 = db.prepare(`SELECT COALESCE(SUM(prs_24h),0) n FROM repos`).get().n;
      const devs = db.prepare(`SELECT COUNT(DISTINCT COALESCE(cm.author_login, cm.author_name)) n FROM commits cm WHERE cm.doc_only=0 ${BOT} AND cm.committed_at >= datetime('now','-1 day')`).get().n;
      const collected = db.prepare(`SELECT COUNT(*) n FROM repos WHERE last_collect IS NOT NULL`).get().n;
      return json(res, 200, { coins, repos, c24, pr24, devs, collected });
    }

    if (url.pathname === '/api/coins') {
      const q = url.searchParams.get('q') || '';
      const chain = url.searchParams.get('chain') || '';
      const top = Number(url.searchParams.get('top')) || 0;
      const archived = url.searchParams.get('archived') === '1';
      const conds = [], params = [];
      if (!archived) conds.push(`co.status='active'`);
      else conds.push(`co.status IN ('active','archived')`);
      if (q) { conds.push(`(co.name LIKE ? OR co.symbol LIKE ?)`); params.push(`%${q}%`, `%${q}%`); }
      if (chain) { conds.push(`(co.chain=? OR co.category=?)`); params.push(chain, chain); }
      if (top) conds.push(`co.rank <= ${top}`);
      const rows = coinMetrics(conds.length ? `AND ${conds.join(' AND ')}` : '', params);
      // 搜索时按相关度排序：代币符号精确 > 符号前缀 > 项目名精确 > 项目名前缀 > 其他，同级按市值排名
      // （币圈用户习惯按代币代码搜索，如搜 AR 期望 Arweave(AR) 第一）
      let out = rows;
      if (q) {
        const U = q.toUpperCase();
        out = rows.slice().sort((a, b) => {
          const w = c => {
            const sym = (c.symbol || '').toUpperCase(), nm = (c.name || '').toUpperCase();
            if (sym === U) return 0;
            if (sym.startsWith(U)) return 1;
            if (sym.includes(U)) return 2;
            if (nm === U) return 3;
            if (nm.startsWith(U)) return 4;
            if (nm.includes(U)) return 5;
            return 6;
          };
          return (w(a) - w(b)) || ((a.rank ?? 9999) - (b.rank ?? 9999));
        });
      }
      out = out.map(r => ({ ...r, hasData: r.last_push != null }));
      // 每币种近 12 天真实 commit 趋势（排行榜迷你柱状图）
      const trendRows = db.prepare(`
        SELECT r.coin_id AS id, date(cm.committed_at) AS d, COUNT(*) AS n
        FROM commits cm JOIN repos r ON r.id=cm.repo_id
        WHERE r.non_protocol=0 AND cm.doc_only=0 ${BOT} AND cm.committed_at >= datetime('now','-12 days')
        GROUP BY r.coin_id, d`).all();
      const days = [];
      for (let i = 11; i >= 0; i--) days.push(new Date(Date.now() - i * 86400e3).toISOString().slice(0, 10));
      const byId = {};
      for (const t of trendRows) (byId[t.id] = byId[t.id] || {})[t.d.slice(0, 10)] = t.n;
      for (const row of out) {
        const m = byId[row.id] || {};
        row.trend = days.map(d => m[d] || 0);
      }
      // 综合活跃分：commits 40% + 活跃开发者 40% + 新鲜度 20%（log 归一化抗极值）+ Release 加成
      const maxC = Math.max(...out.map(r => r.c30 || 0), 1);
      const maxD = Math.max(...out.map(r => r.devs30 || 0), 1);
      const logn = (v, max) => Math.log1p(v || 0) / Math.log1p(max);
      const fresh30 = r => r.last_push ? Math.max(0, 1 - (Date.now() - new Date(r.last_push).getTime()) / (30 * 86400e3)) : 0;
      const scoreOf = r => Math.round((40 * logn(r.c30, maxC) + 40 * logn(r.devs30, maxD) + 20 * fresh30(r) + ((r.rel30 || 0) > 0 ? 5 : 0)) * 10) / 10;
      for (const row of out) row.score = scoreOf(row);

      return json(res, 200, out);
    }

    if (url.pathname.startsWith('/api/coins/')) {
      const id = Number(url.pathname.split('/')[3]);
      const coin = db.prepare(`SELECT * FROM coins WHERE id=?`).get(id);
      if (!coin) return json(res, 404, { error: 'not found' });
      const [metrics] = coinMetrics(`AND co.id=?`, [id]);
      // 活跃分需全库对比（log 归一化基于全库最大值），并计算活跃排名
      const allRows = coinMetrics();
      const maxC = Math.max(...allRows.map(r => r.c30 || 0), 1);
      const maxD = Math.max(...allRows.map(r => r.devs30 || 0), 1);
      const logn = (v, max) => Math.log1p(v || 0) / Math.log1p(max);
      const fresh30 = r => r.last_push ? Math.max(0, 1 - (Date.now() - new Date(r.last_push).getTime()) / (30 * 86400e3)) : 0;
      const scored = allRows.map(r => ({ ...r, score: 40 * logn(r.c30, maxC) + 40 * logn(r.devs30, maxD) + 20 * fresh30(r) + ((r.rel30 || 0) > 0 ? 5 : 0) }))
        .sort((a, b) => b.score - a.score);
      metrics.score = Math.round(scored.find(r => r.id === id)?.score || 0);
      metrics.scoreRank = scored.findIndex(r => r.id === id) + 1;
      metrics.prev30 = db.prepare(`
        SELECT COUNT(*) n FROM commits cm JOIN repos r ON r.id=cm.repo_id
        WHERE r.coin_id=? AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
          AND cm.committed_at < datetime('now','-30 days') AND cm.committed_at >= datetime('now','-60 days')`).get(id).n;
      const repos = db.prepare(`SELECT id, full_name, name, stars, pushed_at, prs_24h, prs_30d, non_protocol, releases_30d, description, readme_intro FROM repos WHERE coin_id=?`).all(id);
      const trend = db.prepare(`
        SELECT d AS date, SUM(n) AS count FROM (
          SELECT date(cm.committed_at) d, COUNT(*) n FROM commits cm JOIN repos r ON r.id=cm.repo_id
          WHERE r.coin_id=? AND r.non_protocol=0 AND cm.doc_only=0 ${BOT} AND cm.committed_at >= datetime('now','-30 days')
          GROUP BY r.id, d)
        GROUP BY d ORDER BY d`).all(id);
      const contributors = db.prepare(`
        SELECT COALESCE(cm.author_login, cm.author_name) AS author, COUNT(*) AS commits
        FROM commits cm JOIN repos r ON r.id=cm.repo_id
        WHERE r.coin_id=? AND r.non_protocol=0 AND cm.doc_only=0 ${BOT} AND cm.committed_at >= datetime('now','-30 days')
        GROUP BY author ORDER BY commits DESC LIMIT 5`).all(id);
      const recent = db.prepare(`
        SELECT cm.sha, cm.author_login AS author, cm.committed_at AS time, cm.message, cm.additions AS adds, cm.deletions AS dels, cm.semantic_tag
        FROM commits cm JOIN repos r ON r.id=cm.repo_id
        WHERE r.coin_id=? AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
        ORDER BY cm.committed_at DESC LIMIT 8`).all(id);
      const alerts = db.prepare(`SELECT rule, severity, detail, last_seen FROM alerts WHERE coin_id=? ORDER BY last_seen DESC`).all(id);
      // V2.1：详情页 On-chain 区块（口径同 /api/whales KPI：排除铸造/销毁与口径异常单）
      const GUARD = KPI_GUARD.replaceAll('from_addr', 't.from_addr').replaceAll('to_addr', 't.to_addr');
      const wc = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM transfers t WHERE t.coin_id=? AND t.block_time >= datetime('now','-1 day') ${GUARD}`).get(id);
      const wIn = db.prepare(`
        SELECT COALESCE(SUM(t.amount_usd),0) v FROM transfers t
        JOIN address_labels al ON al.chain=t.chain AND al.address=t.to_addr AND al.type='exchange'
        WHERE t.coin_id=? AND t.block_time >= datetime('now','-1 day') ${GUARD}`).get(id);
      const wOut = db.prepare(`
        SELECT COALESCE(SUM(t.amount_usd),0) v FROM transfers t
        JOIN address_labels al ON al.chain=t.chain AND al.address=t.from_addr AND al.type='exchange'
        WHERE t.coin_id=? AND t.block_time >= datetime('now','-1 day') ${GUARD}`).get(id);
      const wTop = db.prepare(`
        SELECT t.block_time, t.amount_usd, t.symbol, t.level, t.chain, t.from_addr, t.to_addr,
               lf.label AS from_label, lt.label AS to_label,
               wf.alias AS from_watch_alias, wt.alias AS to_watch_alias
        FROM transfers t
        LEFT JOIN address_labels lf ON lf.chain=t.chain AND lf.address=t.from_addr
        LEFT JOIN address_labels lt ON lt.chain=t.chain AND lt.address=t.to_addr
        LEFT JOIN watch_wallets wf ON wf.chain=t.chain AND wf.address=t.from_addr
        LEFT JOIN watch_wallets wt ON wt.chain=t.chain AND wt.address=t.to_addr
        WHERE t.coin_id=? ORDER BY t.block_time DESC LIMIT 5`).all(id);
      // ── V2.3 市场脉搏：DefiLlama 最新快照 + 7 天环比 ──
      const mkt = db.prepare(`SELECT tvl_usd, price_usd, captured_at FROM market_snapshots WHERE coin_id=? ORDER BY captured_at DESC LIMIT 1`).get(id) || {};
      const mkt7 = db.prepare(`SELECT tvl_usd, price_usd FROM market_snapshots WHERE coin_id=? AND captured_at <= datetime('now','-6 days') ORDER BY captured_at DESC LIMIT 1`).get(id) || {};
      const pct = (now, old) => (now != null && old != null && old !== 0) ? Math.round((now / old - 1) * 1000) / 10 : null;
      const market = {
        tvlUsd: mkt.tvl_usd ?? null, tvlChg7d: pct(mkt.tvl_usd, mkt7.tvl_usd),
        priceUsd: mkt.price_usd ?? coin.price_usd ?? null, priceChg7d: pct(mkt.price_usd, mkt7.price_usd),
        capturedAt: mkt.captured_at || null,
      };

      // ── V2.3 语义分布：核心开发占比（反刷量核心指标）──
      const semRows = db.prepare(`
        SELECT cm.semantic_tag tag, COUNT(*) n FROM commits cm JOIN repos r ON r.id=cm.repo_id
        WHERE r.coin_id=? AND r.non_protocol=0 AND cm.doc_only=0 ${BOT}
          AND cm.committed_at >= datetime('now','-30 days') AND cm.semantic_tag IS NOT NULL
        GROUP BY cm.semantic_tag`).all(id);
      const semTotal = semRows.reduce((s, r) => s + r.n, 0);
      const coreN = semRows.filter(r => CORE_TAGS.includes(r.tag)).reduce((s, r) => s + r.n, 0);
      const semantics = {
        total: semTotal,
        coreRatio: semTotal ? Math.round(coreN / semTotal * 1000) / 10 : null,
        tags: semRows.map(r => ({ ...r, label: TAGS[r.tag]?.label || r.tag, color: TAGS[r.tag]?.color || '#888780', core: TAGS[r.tag]?.core || false })),
      };

      // ── V2.3 真背离信号：开发趋势 × 资金流向 × 市场（TVL/价格）三维交叉 ──
      const divergences = [];
      const netEx = wIn.v - wOut.v;
      const devChg = metrics.prev30 >= 10 ? (metrics.c30 / metrics.prev30 - 1) : null;
      const devDown = devChg != null && devChg <= -0.5;
      const devUp = devChg != null && devChg >= 1;
      const devPct = devChg != null ? Math.round(Math.abs(devChg) * 100) : 0;
      // 规则 1（对标 DeveloperActivity building-while-price-falls）：开发升温 × 价格下跌
      if (market.priceChg7d != null && market.priceChg7d <= -10 && (devUp || metrics.c30 >= 20))
        divergences.push({ type: 'build_price_fall', severity: 'mid', text: `开发活跃（30D ${metrics.c30} commits）但价格 7 天跌 ${Math.abs(market.priceChg7d)}% —— 逆势建设信号` });
      // 规则 2：开发降温 × 价格/TVL 上涨（基本面与热度背离，风险）
      const mktUp = market.priceChg7d != null && market.priceChg7d >= 15 || market.tvlChg7d != null && market.tvlChg7d >= 15;
      if (devDown && mktUp)
        divergences.push({ type: 'cool_hot', severity: 'high', text: `开发降温（30D 环比 -${devPct}%）但市场走热（价格 ${market.priceChg7d != null ? '+' + market.priceChg7d + '%' : '—'} / TVL ${market.tvlChg7d != null ? '+' + market.tvlChg7d + '%' : '—'}）—— 热度缺乏研发支撑` });
      // 规则 3（原 V2.1）：开发升温 × 净流入交易所（潜在抛压）
      if (devUp && netEx > 5e5)
        divergences.push({ type: 'dev_inflow', severity: 'mid', text: `开发升温（30D 环比 +${devPct}%）× 大额资金净流入交易所 ${usdFmtCn(netEx)}（潜在抛压）` });
      // 规则 4：开发降温 × 净提币离所（囤币信号）
      if (devDown && netEx < -5e5)
        divergences.push({ type: 'dev_outflow', severity: 'low', text: `开发降温（30D 环比 -${devPct}%）× 大额资金净提币离所 ${usdFmtCn(-netEx)}` });
      // 规则 5：核心开发占比过低（刷量嫌疑）
      if (semantics.total >= 20 && semantics.coreRatio != null && semantics.coreRatio < 20)
        divergences.push({ type: 'low_core', severity: 'mid', text: `核心开发占比仅 ${semantics.coreRatio}%（${semantics.total} 条已分类 commit）—— 大量杂务/文档提交，注意刷量` });

      const divergence = divergences[0]?.text || null;  // 兼容旧前端单条文案
      return json(res, 200, { coin, metrics, repos, trend, contributors, recent, alerts, prev30: metrics.prev30,
        whales: { count24h: wc.n, usd24h: wc.usd, inflowEx24h: wIn.v, outflowEx24h: wOut.v, top: wTop },
        market, semantics, divergences, divergence });
    }

    if (url.pathname === '/api/events') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 15, 50);
      const rows = db.prepare(`
        SELECT e.id, e.type, e.text, e.occurred_at, e.adds, e.dels, co.name AS coin
        FROM events e LEFT JOIN coins co ON co.id=e.coin_id
        ORDER BY e.occurred_at DESC LIMIT ?`).all(limit);
      return json(res, 200, rows);
    }

    if (url.pathname === '/api/alerts') {
      const rows = db.prepare(`
        SELECT a.id, a.rule, a.severity, a.detail, a.last_seen, co.name AS coin
        FROM alerts a LEFT JOIN coins co ON co.id=a.coin_id
        ORDER BY CASE a.severity WHEN 'high' THEN 0 WHEN 'mid' THEN 1 ELSE 2 END, a.last_seen DESC`).all();
      return json(res, 200, rows);
    }

    // ---------- V2 大额转账 ----------
    if (url.pathname === '/api/whales') {
      const chain = url.searchParams.get('chain') || '';
      const coinId = Number(url.searchParams.get('coin_id')) || 0;
      const level = Number(url.searchParams.get('level')) || 0;
      const hours = Number(url.searchParams.get('hours')) || 24;
      const minUsd = Number(url.searchParams.get('min_usd')) || 0;
      const watch = url.searchParams.get('watch') === '1';
      const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
      const conds = [`t.block_time >= datetime('now', '-${Math.min(Math.max(hours, 1), 720)} hours')`], params = [];
      if (chain) { conds.push('t.chain=?'); params.push(chain); }
      if (coinId) { conds.push('t.coin_id=?'); params.push(coinId); }
      if (level >= 1 && level <= 4) { conds.push('t.level=?'); params.push(level); }
      if (minUsd > 0) { conds.push('t.amount_usd >= ?'); params.push(minUsd); }
      if (watch) {
        conds.push(`EXISTS (SELECT 1 FROM watch_wallets w WHERE w.chain=t.chain AND w.address IN (t.from_addr, t.to_addr))`);
      }
      const where = 'AND ' + conds.join(' AND ');
      const items = db.prepare(`
        SELECT t.id, t.coin_id, t.chain, t.tx_hash, t.block_number, t.block_time, t.contract, t.symbol,
               t.from_addr, t.to_addr, t.amount, t.amount_usd, t.level, t.source,
               lf.label AS from_label, lf.type AS from_label_type,
               lt.label AS to_label, lt.type AS to_label_type,
               wf.alias AS from_watch_alias, wt.alias AS to_watch_alias,
               co.name AS coin_name, co.symbol AS coin_symbol, co.rank AS coin_rank
        FROM transfers t
        LEFT JOIN address_labels lf ON lf.chain=t.chain AND lf.address=t.from_addr
        LEFT JOIN address_labels lt ON lt.chain=t.chain AND lt.address=t.to_addr
        LEFT JOIN watch_wallets wf ON wf.chain=t.chain AND wf.address=t.from_addr
        LEFT JOIN watch_wallets wt ON wt.chain=t.chain AND wt.address=t.to_addr
        LEFT JOIN coins co ON co.id=t.coin_id
        WHERE 1=1 ${where}
        ORDER BY t.block_time DESC, t.amount_usd DESC LIMIT ?`).all(...params, limit);
      // KPI 固定 24h 口径（不随筛选联动，保证卡片数值稳定可比）；交易所流向按标签 type='exchange'；排除铸造/销毁与口径异常单
      const k24 = db.prepare(`
        SELECT COUNT(*) count, COALESCE(SUM(amount_usd),0) usd, COALESCE(MAX(amount_usd),0) max
        FROM transfers WHERE block_time >= datetime('now','-1 day') ${KPI_GUARD}`).get();
      const chains = db.prepare(`SELECT COUNT(DISTINCT chain) n FROM transfers WHERE block_time >= datetime('now','-1 day') ${KPI_GUARD}`).get().n;
      const inflow = db.prepare(`
        SELECT COALESCE(SUM(t.amount_usd),0) v, COUNT(*) n FROM transfers t
        JOIN address_labels al ON al.chain=t.chain AND al.address=t.to_addr AND al.type='exchange'
        WHERE t.block_time >= datetime('now','-1 day') ${KPI_GUARD.replaceAll('from_addr', 't.from_addr').replaceAll('to_addr', 't.to_addr')}`).get();
      const outflow = db.prepare(`
        SELECT COALESCE(SUM(t.amount_usd),0) v, COUNT(*) n FROM transfers t
        JOIN address_labels al ON al.chain=t.chain AND al.address=t.from_addr AND al.type='exchange'
        WHERE t.block_time >= datetime('now','-1 day') ${KPI_GUARD.replaceAll('from_addr', 't.from_addr').replaceAll('to_addr', 't.to_addr')}`).get();
      return json(res, 200, {
        kpi: { count24h: k24.count, usd24h: k24.usd, max24h: k24.max, chains,
               inflowEx24h: inflow.v, inflowExCount: inflow.n, outflowEx24h: outflow.v, outflowExCount: outflow.n },
        items,
      });
    }

    // 关注钱包面板：名单 + 24h 流入/流出统计
    if (url.pathname === '/api/wallets') {
      const wallets = db.prepare(`SELECT chain, address, alias FROM watch_wallets ORDER BY chain, address`).all();
      const dayAgo = `datetime('now','-1 day')`;
      const out = wallets.map(w => {
        const tin = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) v FROM transfers WHERE chain=? AND to_addr=? AND block_time >= ${dayAgo}`).get(w.chain, w.address);
        const tout = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) v FROM transfers WHERE chain=? AND from_addr=? AND block_time >= ${dayAgo}`).get(w.chain, w.address);
        const last = db.prepare(`SELECT MAX(block_time) t FROM transfers WHERE chain=? AND (from_addr=? OR to_addr=?)`).get(w.chain, w.address, w.address);
        return { ...w, in24h: { count: tin.n, usd: tin.v }, out24h: { count: tout.n, usd: tout.v }, lastActivity: last.t };
      });
      return json(res, 200, out);
    }

    // 大额页筛选下拉：有数据的链 + 覆盖币种数
    if (url.pathname === '/api/whales/meta') {
      const chains = db.prepare(`SELECT chain, COUNT(*) n FROM transfers GROUP BY chain ORDER BY n DESC`).all();
      const levels = db.prepare(`SELECT level, COUNT(*) n FROM transfers GROUP BY level`).all();
      return json(res, 200, { chains, levels });
    }

    // ---------- V2.3 市场脉搏 ----------
    if (url.pathname === '/api/market') {
      const id = Number(url.searchParams.get('coin_id')) || 0;
      if (id) {
        const rows = db.prepare(`SELECT tvl_usd, price_usd, captured_at FROM market_snapshots WHERE coin_id=? ORDER BY captured_at DESC LIMIT 30`).all(id);
        return json(res, 200, rows);
      }
      const latest = db.prepare(`SELECT MAX(captured_at) t FROM market_snapshots`).get()?.t;
      const rows = latest ? db.prepare(`
        SELECT co.id, co.symbol, co.name, co.rank, ms.tvl_usd, ms.price_usd, ms.captured_at
        FROM market_snapshots ms JOIN coins co ON co.id=ms.coin_id
        WHERE ms.captured_at=? ORDER BY ms.tvl_usd DESC`).all(latest) : [];
      return json(res, 200, { capturedAt: latest, count: rows.length, items: rows });
    }

    // ---------- V2.3 CSV 导出（零依赖，复用 lib/csv）----------
    if (url.pathname.startsWith('/api/export/')) {
      const kind = url.pathname.split('/')[3];
      let rows = [], columns = [], name = kind;
      if (kind === 'coins') {
        const cm = coinMetrics(`AND co.status='active'`);
        rows = cm;
        columns = [['symbol','代币'],['name','项目'],['rank','市值排名'],['c30','30D Commits'],['devs30','活跃开发者'],['adds','代码增'],['dels','代码删'],['score','活跃分'],['price_usd','价格USD']].map(([key,label]) => ({key,label}));
      } else if (kind === 'alerts') {
        rows = db.prepare(`SELECT a.rule, a.severity, a.detail, a.last_seen, co.name AS coin, co.symbol FROM alerts a LEFT JOIN coins co ON co.id=a.coin_id ORDER BY a.last_seen DESC`).all();
        columns = [['symbol','代币'],['coin','项目'],['rule','规则'],['severity','级别'],['detail','详情'],['last_seen','最近触发']].map(([key,label]) => ({key,label}));
      } else if (kind === 'whales') {
        const hours = Math.min(Number(url.searchParams.get('hours')) || 24, 720);
        rows = db.prepare(`SELECT t.block_time, t.chain, t.symbol, t.amount_usd, t.level, t.from_addr, t.to_addr, co.name AS coin FROM transfers t LEFT JOIN coins co ON co.id=t.coin_id WHERE t.block_time >= datetime('now', ?) ORDER BY t.block_time DESC LIMIT 5000`).all(`-${hours} hours`);
        columns = [['block_time','时间'],['chain','链'],['coin','项目'],['symbol','代币'],['amount_usd','USD价值'],['level','级别'],['from_addr','From'],['to_addr','To']].map(([key,label]) => ({key,label}));
      } else if (kind === 'commits') {
        const coinId = Number(url.searchParams.get('coin_id')) || 0;
        rows = db.prepare(`SELECT co.symbol, cm.committed_at, cm.message, cm.semantic_tag, cm.author_login, cm.additions, cm.deletions FROM commits cm JOIN repos r ON r.id=cm.repo_id JOIN coins co ON co.id=r.coin_id WHERE (?=0 OR co.id=?) AND cm.doc_only=0 ORDER BY cm.committed_at DESC LIMIT 10000`).all(coinId, coinId);
        columns = [['symbol','代币'],['committed_at','时间'],['semantic_tag','语义'],['author_login','作者'],['message','消息'],['additions','增'],['deletions','删']].map(([key,label]) => ({key,label}));
      } else {
        return json(res, 404, { error: 'unknown export type' });
      }
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="chainpulse-${name}-${new Date().toISOString().slice(0,10)}.csv"`,
        'access-control-allow-origin': '*',
      });
      return res.end(toCSV(rows, columns));
    }

    // ---------- 调度引擎状态 ----------
    if (url.pathname === '/api/scheduler') {
      return json(res, 200, {
        intervalHours: scheduler.INTERVAL_H,
        running: scheduler.state.running,
        runningStep: scheduler.state.runningStep,
        lastRun: scheduler.state.lastRun,
        nextRunAt: scheduler.state.nextRunAt,
        history: scheduler.state.history.slice(0, 30),
      });
    }

    // ---------- 静态文件 ----------
    let file = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const full = path.join(WEB_DIR, path.normalize(file).replace(/^([.][.][/\\])+/, ''));
    if (!full.startsWith(WEB_DIR)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
      res.writeHead(200, { 'content-type': types[path.extname(full)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(full));
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  const es = require('./lib/etherscan');
  console.log(`ChainPulse API → http://localhost:${PORT}`);
  console.log(`配置摘要 → token 池: ${gh.TOKEN_COUNT} 个 | 代理: ${process.env.HTTPS_PROXY || '直连'} | CoinGecko key: ${process.env.X_CG_DEMO_API_KEY ? '已配置' : '未配置'} | Etherscan key: ${es.KEY_COUNT} 个 | 调度间隔: ${scheduler.INTERVAL_H}h`);
  scheduler.start();
});
