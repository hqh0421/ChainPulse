'use strict';
/** 从币种官网首页提取 GitHub 链接，补齐映射（CoinGecko links 缺失时的第二数据源）
 *
 *  用法：
 *    node src/discover-web.js --report           # 只发现不写库
 *    node src/discover-web.js [--limit 50]       # 发现并入库（默认无映射的币）
 *  CoinGecko 需代理：NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7892
 */
const dotenv = require('./lib/dotenv');
const { sleep } = require('./lib/http');
const { ghRepo, ghHeaders } = require('./lib/gh');
const db = require('./db');

const args = process.argv.slice(2);
const APPLY = !args.includes('--report');
const limit = Number(args[args.indexOf('--limit') + 1]) || Infinity;
const FETCH_TIMEOUT = 12000;

// 非项目路径：法务/招聘/营销页与文档类不算协议代码
const BAD_PATH = /(security|legal|careers|press|blog|terms|privacy|status|support|help|docs?|sdk|example|sample|whitepaper|brand|grant|audit)/i;
const GH_RE = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)(?:\/([A-Za-z0-9._-]+))?/g;

/** 抓官网首页 HTML */
async function fetchSite(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ChainPulse/0.1' },
    });
    return await res.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 从 HTML 提取 github org/repo 候选（去重、过滤垃圾路径） */
function extractGithub(html) {
  const found = new Set();
  for (const m of html.matchAll(GH_RE)) {
    const org = m[1], repo = m[2];
    if (BAD_PATH.test(org || '') || (repo && BAD_PATH.test(repo))) continue;
    found.add(repo ? `${org}/${repo}` : org);
  }
  return [...found];
}

async function main() {
  const coins = db.prepare(`
    SELECT co.* FROM coins co
    WHERE co.status='active' AND co.website IS NOT NULL AND co.website != ''
      AND co.id NOT IN (SELECT coin_id FROM repos)
    ORDER BY co.rank LIMIT ?`).all(limit === Infinity ? -1 : limit);
  console.log(`待发现币种：${coins.length}（官网爬取，每币间隔 2s）${APPLY ? '' : '【报告模式】'}`);

  let found = 0;
  for (const coin of coins) {
    process.stdout.write(`#${coin.rank} ${coin.name} → ${coin.website} … `);
    let html = await fetchSite(coin.website);
    if (!html || html.length < 200) {
      // 官网失败时试一次去掉路径的主域
      try {
        const u = new URL(coin.website);
        html = await fetchSite(`${u.protocol}//${u.host}`);
      } catch (e) {}
    }
    if (!html) { console.log('官网不可达'); await sleep(2000); continue; }

    const candidates = extractGithub(html);
    if (!candidates.length) { console.log('页面无 GitHub 链接'); await sleep(2000); continue; }

    // 候选解析：org 链接用 Search API 找最高 star 仓库；repo 链接直接 ghRepo
    let best = null;
    const orgs = new Set(), repos = [];
    for (const c of candidates) {
      if (c.includes('/')) repos.push(c);
      else orgs.add(c);
    }

    for (const full of repos.slice(0, 3)) {
      const meta = await ghRepo(full);
      if (meta && !meta.fork && (!best || (meta.stargazers_count || 0) > (best.stargazers_count || 0))) best = meta;
      await sleep(200);
    }
    if (!best) {
      for (const org of [...orgs].slice(0, 2)) {
        const { data } = await (async () => {
          try {
            const res = await fetch(`https://api.github.com/search/repositories?q=org:${org}&sort=stars&order=desc&per_page=1`, { headers: ghHeaders() });
            return { data: (await res.json()).items || [] };
          } catch (e) { return { data: [] }; }
        })();
        if (data[0] && !data[0].fork && (!best || (data[0].stargazers_count || 0) > (best.stargazers_count || 0))) best = data[0];
        await sleep(200);
      }
    }

    if (best) {
      // 质量闸门：低 star 的链接多为官网挂错/边缘仓库，不入库（发现日志仍可见，供人工复核）
      if ((best.stargazers_count || 0) < 50) {
        console.log(`→ 发现 ${best.full_name} (★${best.stargazers_count}) 但 star 过低，不入库`);
      } else {
        found++;
        console.log(`→ 发现 ${best.full_name} (★${best.stargazers_count})`);
        if (APPLY) {
          db.prepare(`INSERT OR REPLACE INTO repos (coin_id, owner, name, full_name, stars, pushed_at) VALUES (?,?,?,?,?,?)`)
            .run(coin.id, best.owner.login, best.name, best.full_name, best.stargazers_count || 0, best.pushed_at || null);
          db.prepare(`UPDATE coins SET mapped=1, updated_at=? WHERE id=?`).run(new Date().toISOString(), coin.id);
        }
      }
    } else {
      console.log(`有 ${candidates.length} 个链接但均无效`);
    }
    await sleep(2000);
  }
  console.log(`\n发现完成：${found}/${coins.length} 个币种找到 GitHub 仓库${APPLY ? '，已入库（首次采集请跑 npm run collect）' : ''}`);
}
main().catch(e => { console.error(e); process.exit(1); });
