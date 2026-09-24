'use strict';
/** 步骤2：币种 → GitHub 主仓库映射（CoinGecko detail 的 repos_url 自动映射，免人工白名单）
 *  用法：node src/map-repos.js [--limit 10 | --all] [--force]
 *  CoinGecko 免费限额约 10~30 次/分钟 → 逐币间隔 2.5s；--limit 防呆，全量加 --all
 */
const dotenv = require('./lib/dotenv');
const { getJSON, sleep } = require('./lib/http');
const { ghRepo } = require('./lib/gh');
const db = require('./db');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const limit = args.includes('--all') ? Infinity : Number(args[args.indexOf('--limit') + 1]) || 10;
const force = args.includes('--force');
// CoinGecko 免费无 key 约 5~15 次/分钟 → 默认 10s 间隔；有 Demo key（免费注册，30 次/分）可设 CG_INTERVAL=2100
const CG_INTERVAL = Number(process.env.CG_INTERVAL) || 10000;
const CG_KEY = process.env.X_CG_DEMO_API_KEY || '';
const cgHeaders = CG_KEY ? { 'x-cg-demo-api-key': CG_KEY } : {};

// CoinGecko categories → 我们展示用的链/赛道
// 注意：categories 是多标签并存（如 BNB 同时有 "BNB Chain Ecosystem" 和 "Ethereum Ecosystem"），
// 专属生态必须先于通用标签判定
function classify(categories = []) {
  const cats = categories.filter(Boolean).map(c => c.toLowerCase());
  // 词边界前缀匹配：避免 "inDEX" 命中 "dex" 这类子串误判
  const has = kw => cats.some(c => new RegExp('\\b' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(c));
  let chain = '多链';
  if (has('bitcoin')) chain = 'Bitcoin';
  else if (has('bnb chain') || has('bnb smart')) chain = 'BSC';
  else if (has('solana')) chain = 'Solana';
  else if (has('layer-2') || has('layer 2')) chain = 'Layer2';
  else if (has('tron')) chain = 'TRON';
  else if (has('cosmos')) chain = 'Cosmos';
  else if (has('cardano')) chain = 'Cardano';
  else if (has('dogecoin')) chain = 'Dogecoin';
  else if (has('sui')) chain = 'Sui';
  else if (has('aptos')) chain = 'Aptos';
  else if (has('ton')) chain = 'TON';
  else if (has('near')) chain = 'NEAR';
  else if (has('xrp') || has('ripple')) chain = 'XRP';
  else if (has('zcash')) chain = 'Zcash';
  else if (has('polkadot')) chain = '多链';
  else if (has('ethereum')) chain = 'Ethereum';
  let category = 'Infra';
  if (has('stablecoin')) category = 'Stablecoin';
  else if (has('wrapped')) category = 'Wrapped';
  else if (has('meme')) category = 'Meme';
  else if (has('dex') || has('defi') || has('lending') || has('liquid staking') || has('yield')) category = 'DeFi';
  else if (has('exchange')) category = 'CEX';
  else if (has('gaming') || has('nft') || has('metaverse')) category = 'Game/NFT';
  else if (has('oracle')) category = 'Oracle';
  else if (has('privacy')) category = 'Privacy';
  return { chain, category };
}

// 仓库候选的垃圾过滤：API 文档/SDK/示例/素材类不是主链或协议代码
const BAD_REPO = /docs|sdk|example|sample|whitepaper|assets|website|grant|brand/i;

// 人工纠错表：CoinGecko links 里没有正确主仓库时在此指定（PRD G1：人工校准一次后自动维护）
let OVERRIDES = {};
try { OVERRIDES = JSON.parse(fs.readFileSync(path.join(__dirname, 'repo-overrides.json'), 'utf-8')); } catch (e) {}
// 官网人工校准：优先于 CoinGecko homepage（CoinGecko 常给产品深链/带推广参数的链接）
let SITE_OVERRIDES = {};
try { SITE_OVERRIDES = JSON.parse(fs.readFileSync(path.join(__dirname, 'site-overrides.json'), 'utf-8')); } catch (e) {}

const upRepo = db.prepare(`INSERT OR IGNORE INTO repos (coin_id, owner, name, full_name, non_protocol) VALUES (?, ?, ?, ?, ?)`);
const updCoin = db.prepare(`UPDATE coins SET chain=?, category=?, website=?, mapped=1, updated_at=? WHERE id=?`);
// 写入仓库行并刷新元信息（nonProtocol=1 表示非协议代码，不计入活跃度指标）
function upRepoRow(coinId, meta, nonProtocol = 0) {
  upRepo.run(coinId, meta.owner.login, meta.name, meta.full_name, nonProtocol);
  db.prepare(`UPDATE repos SET stars=?, pushed_at=?, non_protocol=? WHERE full_name=?`)
    .run(meta.stargazers_count || 0, meta.pushed_at || null, nonProtocol, meta.full_name);
}

async function main() {
  // --apply-overrides：不调 CoinGecko，直接把纠错表应用到已映射币种
  if (args.includes('--apply-overrides')) {
    // LEFT JOIN：也覆盖尚无仓库行的币（首次通过纠错表补映射）
    const rows = db.prepare(`SELECT c.id, c.cg_id, c.name, r.id AS rid, r.full_name AS current FROM coins c LEFT JOIN repos r ON r.coin_id=c.id WHERE c.status='active'`).all();
    for (const row of rows) {
      const ov = OVERRIDES[row.cg_id];
      const target = typeof ov === 'string' ? ov : ov && ov.repo;
      const nonProto = ov && typeof ov === 'object' && ov.non_protocol ? 1 : 0;
      if (!target || target === row.current) continue;
      const meta = await ghRepo(target);
      if (!meta) { console.log(`${row.name}: override ${target} 不可访问，跳过`); continue; }
      // 仓库可能已被官方转移/改名（GitHub 自动重定向），比对重定向后的真实名
      if (meta.full_name === row.current) { console.log(`${row.name}: ${row.current}（重定向自 ${target}），无需变更`); continue; }
      if (row.rid != null) {
        db.prepare(`DELETE FROM commits WHERE repo_id=?`).run(row.rid);
        db.prepare(`DELETE FROM events WHERE repo_id=?`).run(row.rid);
        db.prepare(`DELETE FROM repos WHERE id=?`).run(row.rid);
      }
      upRepoRow(row.id, meta, nonProto);
      console.log(`${row.name}: ${row.current || '(无)'} → ${target} (★${meta.stargazers_count})${nonProto ? ' [非协议代码]' : ''}`);
      await sleep(300);
    }
    console.log('overrides 应用完成');
    return;
  }

  const coins = db.prepare(`SELECT * FROM coins WHERE status='active' ${force ? '' : 'AND mapped=0'} ORDER BY rank LIMIT ?`).all(limit === Infinity ? -1 : limit);
  console.log(`待映射币种：${coins.length}`);

  for (const coin of coins) {
    process.stdout.write(`#${coin.rank} ${coin.name} (${coin.cg_id}) … `);
    const { status, data } = await getJSON(
      `https://api.coingecko.com/api/v3/coins/${coin.cg_id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`,
      { headers: cgHeaders },
    );
    if (status !== 200 || !data) { console.log('detail 拉取失败，跳过'); continue; }

    const ghLinks = (data.links && data.links.repos_url && data.links.repos_url.github) || [];
    const { chain, category } = classify(data.categories);
    const homepage = (data.links && data.links.homepage && data.links.homepage.find(Boolean)) || null;

    // 选主仓库：人工纠错优先，否则在候选（过滤垃圾仓库）中取 star 最高（候选上限 5 个控制调用）
    let best = null, bestNonProto = 0;
    const ov = OVERRIDES[coin.cg_id];
    const overrideTarget = typeof ov === 'string' ? ov : ov && ov.repo;
    if (overrideTarget) {
      best = await ghRepo(overrideTarget);
      bestNonProto = ov && typeof ov === 'object' && ov.non_protocol ? 1 : 0;
      if (best) process.stdout.write(`[人工指定] `);
    }
    if (!best) {
      for (const url of ghLinks.slice(0, 5)) {
        const full = url.replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '');
        if (!/^[^/]+\/[^/]+$/.test(full) || BAD_REPO.test(full)) continue;
        const meta = await ghRepo(full);
        if (meta && !meta.fork && (!best || (meta.stargazers_count || 0) > (best.stargazers_count || 0))) {
          best = meta;
        }
        await sleep(200);
      }
    }
    if (best) {
      // 清理同币种的旧映射行（保留当前 best），连带其采集数据
      for (const o of db.prepare(`SELECT id FROM repos WHERE coin_id=? AND full_name != ?`).all(coin.id, best.full_name)) {
        db.prepare(`DELETE FROM commits WHERE repo_id=?`).run(o.id);
        db.prepare(`DELETE FROM events WHERE repo_id=?`).run(o.id);
        db.prepare(`DELETE FROM repos WHERE id=?`).run(o.id);
      }
      upRepoRow(coin.id, best, bestNonProto);
      console.log(`→ ${best.full_name} (★${best.stargazers_count})`);
    } else {
      console.log('→ 未找到有效 GitHub 仓库');
    }
    const website = SITE_OVERRIDES[coin.cg_id] || homepage;
    updCoin.run(chain, category, website, new Date().toISOString(), coin.id);
    await sleep(CG_INTERVAL); // CoinGecko 节流
  }
  const done = db.prepare(`SELECT COUNT(*) AS n FROM coins WHERE mapped=1`).get();
  console.log(`映射完成，累计已映射 ${done.n} 个币种`);
}
main().catch(e => { console.error(e); process.exit(1); });
