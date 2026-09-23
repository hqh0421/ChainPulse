'use strict';
/** 用 Electric Capital crypto-ecosystems 数据集建立 币种→GitHub 仓库 映射（免费无 key）
 *
 *  用法：
 *    node src/map-eco.js             # 仅匹配报告（不写库、不调 GitHub）——看覆盖率
 *    node src/map-eco.js --apply     # 对 mapped=0 的币：选主仓库（star 最高）并写库
 *    node src/map-eco.js --apply --limit 50
 *
 *  数据集位置：data/crypto-ecosystems（git clone --depth 1，走代理）
 *  格式：migrations/ 下 824 个月度指令文件，按文件名时间序重放：
 *    ecoadd <name>                     生态加入
 *    repadd <eco> <url>                仓库加入
 *    reprem <eco> <url>                仓库移除
 *    repmov <oldUrl> <newUrl>          仓库全局改名
 *    ecocon <parent> <child>           子生态并入父生态
 *    ecorem/ecodis <a> <b>             移除/停用（MVP 忽略 ecodis 细节）
 */
const fs = require('node:fs');
const path = require('node:path');
const { ghRepo } = require('./lib/gh');
const { sleep } = require('./lib/http');
const db = require('./db');

const BAD_REPO_HINTS = /docs|sdk|example|sample|whitepaper|assets|website|grant|brand|hack/i;

const ECO_DIR = path.join(__dirname, '..', 'data', 'crypto-ecosystems', 'migrations');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const limit = Number(args[args.indexOf('--limit') + 1]) || Infinity;

const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const tokenize = line => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);

/** 重放全部 mutations，返回 生态名 → Set<repoUrl> */
function replay() {
  const files = fs.readdirSync(ECO_DIR).filter(f => f.endsWith('_mutations')).sort();
  const state = new Map(); // eco -> Map<url,true>
  const eco = name => { if (!state.has(name)) state.set(name, new Map()); return state.get(name); };

  for (const f of files) {
    for (const line of fs.readFileSync(path.join(ECO_DIR, f), 'utf-8').split('\n')) {
      const t = tokenize(line.trim());
      if (!t.length || !t[0] || t[0].startsWith('--')) continue;
      const [verb, a, b, c] = t;
      try {
        // repadd/reprem 行：t[1]=生态名, t[2]=URL, t[3+]=标签(#protocol/#wallet 等)
        if (verb === 'ecoadd') eco(a);
        else if (verb === 'repadd' && a && b) {
          const tags = new Set(t.slice(3).filter(x => x.startsWith('#')));
          const cur = eco(a).get(b);
          if (cur) for (const tag of tags) cur.add(tag);
          else eco(a).set(b, tags);
        }
        else if (verb === 'reprem' && a && b) eco(a).delete(b);
        else if (verb === 'repmov' && a && b) {
          for (const m of state.values()) if (m.has(a)) { const tags = m.get(a); m.delete(a); m.set(b, tags || new Set()); }
        }
        else if (verb === 'ecocon' && a && b) {
          const child = state.get(b);
          if (child) { for (const [url, tags] of child) { const cur = eco(a).get(url); if (cur) { for (const tg of tags) cur.add(tg); } else eco(a).set(url, tags); } state.delete(b); }
        }
        else if (verb === 'ecorem') state.delete(a);
        // ecodis / ecomov：细节影响小，忽略
      } catch (e) { /* 跳过坏行 */ }
    }
  }
  return state;
}

const GENERIC = new Set(['general', 'other', 'test', 'testnet', 'defi', 'nft']);

/** 生态名 → 币种匹配（收紧模糊：仅限 ≥4 字符的前缀关系，防误伤） */
function matchEco(coin, ecoIndex) {
  const keys = [norm(coin.symbol), norm(coin.name), norm(coin.cg_id)].filter(k => k.length >= 2);
  for (const k of keys) if (ecoIndex.has(k)) return { eco: ecoIndex.get(k), name: k, fuzzy: false };
  for (const k of keys) {
    const alias = ALIASES[k];
    if (alias && ecoIndex.has(alias)) return { eco: ecoIndex.get(alias), name: alias, fuzzy: false };
  }
  for (const k of keys) {
    if (k.length >= 4) {
      const hit = [...ecoIndex.keys()].find(e => (e.startsWith(k) || k.startsWith(e)) && Math.min(e.length, k.length) >= 4);
      if (hit) return { eco: ecoIndex.get(hit), name: hit, fuzzy: true };
    }
  }
  return null;
}

const ALIASES = {
  bnb: 'bnbchain', binancecoin: 'bnbchain', binance: 'bnbchain',
  matic: 'polygon', pol: 'polygon', maticnetwork: 'polygon',
  usdt: 'tether', usdc: 'usdcoin',
  atom: 'cosmos', ada: 'cardano', avax: 'avalanche', dot: 'polkadot',
  xrp: 'xrpledger', ripple: 'xrpledger', ltc: 'litecoin', bch: 'bitcoincash',
  trx: 'tron', ton: 'ton', sui: 'sui', apt: 'aptos', near: 'nearprotocol',
  xmr: 'monero', xlm: 'stellar', etc: 'ethclassic', fil: 'filecoin',
};

/** 从生态仓库集合中挑主仓库候选：#protocol 标签（官方主仓库信号）+ 名字相关性打分 */
function pickCandidates(urls, coin, max = 5) {
  const syms = [norm(coin.symbol), norm(coin.name), norm(coin.cg_id)].filter(x => x.length >= 3);
  const scored = [];
  for (const [url, tags] of urls) {
    if (!url.includes('github.com/')) continue;
    const parts = url.replace('https://github.com/', '').split('/').filter(Boolean);
    if (parts.length !== 2) continue; // 裸组织链接暂不处理
    const [owner, repo] = parts;
    if (BAD_REPO_HINTS.test(repo)) continue;
    const rl = norm(repo), ol = norm(owner);
    let score = tags && tags.has('#protocol') ? 10 : 0;
    for (const s of syms) {
      if (rl === s) score += 8;
      else if (rl.includes(s)) score += 4;
      if (ol === s) score += 5;
      else if (ol.includes(s)) score += 2;
    }
    if (score > 0) scored.push({ url, score, owner, repo });
  }
  scored.sort((a, b) => b.score - a.score);
  const seen = new Set();
  return scored.filter(s => !seen.has(s.url) && seen.add(s.url)).slice(0, max);
}

async function main() {
  if (!fs.existsSync(ECO_DIR)) {
    console.error('数据集不存在：请先克隆 data/crypto-ecosystems');
    process.exit(1);
  }
  console.log('重放 mutations…');
  const state = replay();
  const ecoIndex = new Map();
  for (const [name, urls] of state) {
    const n = norm(name);
    if (!n || GENERIC.has(n)) continue;
    // 短名优先：同名归一化冲突时保留仓库更多的生态
    if (!ecoIndex.has(n) || urls.size > ecoIndex.get(n).urls.size) ecoIndex.set(n, { name, urls });
  }
  console.log(`生态总数：${state.size}，归一化索引：${ecoIndex.size}`);

  const coins = db.prepare(`SELECT * FROM coins WHERE status='active' ${APPLY ? 'AND mapped=0' : ''} ORDER BY rank LIMIT ?`)
    .all(limit === Infinity ? -1 : limit);

  let hit = 0, fuzzy = 0, miss = 0;
  const missing = [];
  const plan = [];
  for (const coin of coins) {
    const m = matchEco(coin, ecoIndex);
    if (!m) { miss++; missing.push(`#${coin.rank} ${coin.name} (${coin.symbol})`); continue; }
    if (m.fuzzy) fuzzy++; else hit++;
    const cands = pickCandidates(m.eco.urls, coin);
    if (!cands.length) { miss++; missing.push(`#${coin.rank} ${coin.name} (${coin.symbol}) → 生态[${m.name}]无相关仓库`); continue; }
    plan.push({ coin, cands, eco: m.name, fuzzy: m.fuzzy });
  }
  console.log(`\n匹配结果：精确 ${hit} + 模糊 ${fuzzy} + 未命中 ${miss} = ${coins.length}`);
  if (missing.length) console.log('未命中清单：\n  ' + missing.slice(0, 30).join('\n  ') + (missing.length > 30 ? `\n  …共 ${missing.length} 个` : ''));

  if (!APPLY) {
    for (const p of plan.slice(0, 15)) {
      console.log(`#${p.coin.rank} ${p.coin.name} [${p.eco}${p.fuzzy ? ' 模糊' : ''}] 候选: ${p.cands.map(c => c.owner + '/' + c.repo).join(', ')}`);
    }
    console.log('（报告模式：未写库。加 --apply 执行映射）');
    return;
  }

  console.log('\n开始选主仓库并写库…');
  const total = Math.min(plan.length, limit === Infinity ? plan.length : limit);
  for (const p of plan.slice(0, total)) {
    process.stdout.write(`#${p.coin.rank} ${p.coin.name} … `);
    let best = null;
    for (const c of p.cands) {
      const meta = await ghRepo(`${c.owner}/${c.repo}`);
      if (meta && !meta.fork && (!best || (meta.stargazers_count || 0) > (best.stargazers_count || 0))) best = meta;
      await sleep(150);
    }
    if (best) {
      for (const o of db.prepare(`SELECT id FROM repos WHERE coin_id=? AND full_name != ?`).all(p.coin.id, best.full_name)) {
        db.prepare(`DELETE FROM commits WHERE repo_id=?`).run(o.id);
        db.prepare(`DELETE FROM events WHERE repo_id=?`).run(o.id);
        db.prepare(`DELETE FROM repos WHERE id=?`).run(o.id);
      }
      db.prepare(`INSERT OR REPLACE INTO repos (coin_id, owner, name, full_name, stars, pushed_at) VALUES (?,?,?,?,?,?)`)
        .run(p.coin.id, best.owner.login, best.name, best.full_name, best.stargazers_count || 0, best.pushed_at || null);
      db.prepare(`UPDATE coins SET mapped=1, updated_at=? WHERE id=?`).run(new Date().toISOString(), p.coin.id);
      console.log(`→ ${best.full_name} (★${best.stargazers_count})`);
    } else {
      console.log('→ 候选均不可访问');
    }
    await sleep(200);
  }
  const done = db.prepare(`SELECT COUNT(*) n FROM coins WHERE mapped=1`).get();
  console.log(`完成，累计已映射 ${done.n} 个币种`);
}
main().catch(e => { console.error(e); process.exit(1); });
