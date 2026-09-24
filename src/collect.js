'use strict';
/** 步骤3：逐仓库增量采集 commits/release/PR → 入库 → 聚合事件与预警
 *  用法：node src/collect.js [--limit 10]
 *  建议设置 GITHUB_TOKEN（提升限额 60/h → 5000/h）；stats 补抓上限可用 GITHUB_STATS_CAP 调整
 */
const dotenv = require('./lib/dotenv');
const { ghPaginate, ghRepo, ghCommitDetail, ghReadme, isDocOnly, ghHeaders } = require('./lib/gh');
const { getJSON, sleep } = require('./lib/http');
const logger = require('./lib/logger');
const db = require('./db');

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--limit') + 1]) || Infinity;
const STATS_CAP = Number(process.env.GITHUB_STATS_CAP) || (process.env.GITHUB_TOKEN ? 150 : 40);
const DAY = 86400e3;
const since60 = new Date(Date.now() - 60 * DAY).toISOString();
const now = () => new Date().toISOString();

const upCommit = db.prepare(`
  INSERT INTO commits (repo_id, sha, author_name, author_login, committed_at, message, stats_fetched)
  VALUES (?, ?, ?, ?, ?, ?, 0)
  ON CONFLICT(repo_id, sha) DO NOTHING
`);
const setStats = db.prepare(`UPDATE commits SET additions=?, deletions=?, doc_only=?, stats_fetched=1 WHERE id=?`);
const updRepo = db.prepare(`UPDATE repos SET stars=?, pushed_at=?, last_collect=?, last_commit_sha=?, prs_24h=?, prs_30d=?, releases_30d=? WHERE id=?`);
const insEvent = db.prepare(`INSERT INTO events (coin_id, repo_id, type, text, adds, dels, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const upAlert = db.prepare(`
  INSERT INTO alerts (coin_id, rule, severity, detail, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(coin_id, rule) DO UPDATE SET severity=excluded.severity, detail=excluded.detail, last_seen=excluded.last_seen
`);

/** 剔除 bot 贡献（启发式：login/name 含 bot 或 web-flow） */
const notBot = `AND (COALESCE(author_login,'') NOT LIKE '%bot%' AND COALESCE(author_name,'') NOT LIKE '%bot%' AND COALESCE(author_login,'') != 'web-flow')`;

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function raiseAlert(coinId, rule, severity, detail) {
  upAlert.run(coinId, rule, severity, detail, now(), now());
  logger.info('collect', `[预警] ${rule}: ${detail}`);
}

/** README 转纯文本取首段摘录（去徽章/图片/HTML，前 1000 字） */
function introFromReadme(md, maxLen = 1000) {
  if (!md) return null;
  const clean = md
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<div[^>]*>[\s\S]*?<\/div>/gi, '')
    .replace(/<p[^>]*>|<\/p>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
    .replace(/[\*_~`]{1,3}/g, '');
  const paras = clean.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(p => p.length > 40 && !/^http/.test(p));
  const out = [];
  let len = 0;
  for (const p of paras) {
    out.push(p);
    len += p.length;
    if (len >= maxLen) break;
  }
  return out.join('  ') || null;
}

async function collectRepo(repo, coin) {
  const full = repo.full_name;
  const log = tag => logger.info('collect', `${full} ${tag}`);

  // 1) 仓库元信息
  const meta = await ghRepo(full);
  if (!meta) { log('→ 仓库不可访问，跳过'); return; }

  // 1b) 项目简介：README 首段摘录（详情页简介卡展示；仅首次或缺失时拉取）
  if (!repo.description || !repo.readme_intro) {
    try {
      const rm = await ghReadme(full);
      const updDesc = db.prepare(`UPDATE repos SET description=?, readme_intro=? WHERE id=?`);
      updDesc.run(meta.description ?? null, rm ? introFromReadme(rm) : null, repo.id);
    } catch (e) { /* README 拉取失败不阻塞采集 */ }
  }

  // 2) 近 60 天 commits（支持 30 天环比骤降判定）
  let inserted = 0;
  const list = await ghPaginate(`/repos/${full}/commits`, { since: since60, maxPages: 6 });
  for (const c of list) {
    const r = upCommit.run(repo.id, c.sha, c.commit.author.name ?? null, (c.author && c.author.login) ?? null, c.commit.author.date ?? null, (c.commit.message || '').split('\n')[0]?.slice(0, 120) ?? null);
    if (r.changes > 0) inserted++;
  }

  // 2b) 分支补扫（所有仓库适用）：默认分支之外的分支有推送活动（如版本 release 分支）时，
  //     默认分支的提交会低估活跃度。判定：仓库 pushed_at 比默认分支最新提交新 1 天以上 → 扫描
  let branchCommits = 0;
  try {
    const defBranch = meta.default_branch || 'main';
    const lastDefAt = list.length ? Math.max(...list.map(c => new Date(c.commit.author.date).getTime())) : 0;
    const pushedRecent = repo.pushed_at && new Date(repo.pushed_at).getTime() > lastDefAt + 86400e3;
    let scanBranches = [];
    if (pushedRecent) {
      let brs = [];
      for (let p = 1; p <= 5; p++) {
        const r = await getJSON(`https://api.github.com/repos/${full}/branches?per_page=100&page=${p}`, { headers: ghHeaders() });
        const arr = r.data || [];
        brs.push(...arr);
        if (arr.length < 100) break;
      }
      const named = brs.map(b => b.name).filter(n => n !== defBranch && !n.startsWith('patch-'));
      // 发版/版本分支优先（Release 驱动型项目的主战场），且按版本号降序——最高版本即当前维护分支
      const verKey = n => { const m = n.match(/v?(\d+)\.(\d+)(?:\.(\d+))?/); return m ? [+m[1], +m[2], +(m[3] || 0)] : [-1, -1, -1]; };
      const relBranches = named.filter(n => /release|v\d+\.\d+/i.test(n))
        .sort((a, b) => { const pa = verKey(a), pb = verKey(b); for (let i = 0; i < 3; i++) if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0); return 0; })
        .slice(0, 3);
      const others = named.filter(n => !relBranches.includes(n)).slice(0, 3);
      scanBranches = [...relBranches, ...others];
    } else if (list.length > 0) {
      const ev = (await getJSON(`https://api.github.com/repos/${full}/events?per_page=40`, { headers: ghHeaders() })).data || [];
      scanBranches = [...new Set(ev
        .filter(e => e.type === 'PushEvent' && e.payload && e.payload.ref && e.payload.ref.startsWith('refs/heads/'))
        .map(e => e.payload.ref.replace('refs/heads/', '')))
      ].filter(b => b !== defBranch).slice(0, 2);
    }
    for (const br of scanBranches) {
      const bl = await ghPaginate(`/repos/${full}/commits`, { since: since60, maxPages: 3, sha: br });
      for (const c of bl) {
        const r = upCommit.run(repo.id, c.sha, c.commit.author.name ?? null, (c.author && c.author.login) ?? null, c.commit.author.date ?? null, (c.commit.message || '').split('\n')[0]?.slice(0, 120) ?? null);
        if (r.changes > 0) { inserted++; branchCommits++; }
      }
      await sleep(150);
    }
    if (branchCommits > 0 && scanBranches.length) log(`活跃分支 ${scanBranches.join('/')} 新增 ${branchCommits} 条`);
  } catch (e) { /* 分支补扫失败不阻塞主流程 */ }
  for (const c of list) {
    const r = upCommit.run(repo.id, c.sha, c.commit.author.name ?? null, (c.author && c.author.login) ?? null, c.commit.author.date ?? null, (c.commit.message || '').split('\n')[0]?.slice(0, 120) ?? null);
    if (r.changes > 0) inserted++;
  }

  // 3) 补抓增删行数（最新的优先，上限 STATS_CAP）
  const pending = db.prepare(`SELECT id, sha FROM commits WHERE repo_id=? AND stats_fetched=0 ORDER BY committed_at DESC LIMIT ?`).all(repo.id, STATS_CAP);
  let adds = 0, dels = 0;
  for (const row of pending) {
    const detail = await ghCommitDetail(full, row.sha);
    if (detail && detail.stats) {
      const a = detail.stats.additions || 0, d = detail.stats.deletions || 0;
      setStats.run(a, d, isDocOnly(detail.files) ? 1 : 0, row.id);
      adds += a; dels += d;
    } else {
      setStats.run(null, null, 0, row.id);
    }
    await sleep(150);
  }

  // 4) Release：近 30 天发布数（Release 驱动型项目的活跃信号）+ 最新 7 天内生成事件
  const rels = await ghPaginate(`/repos/${full}/releases`, { maxPages: 1, perPage: 30 });
  const rel30 = (Array.isArray(rels) ? rels : []).filter(r => r.published_at && new Date(r.published_at) > new Date(Date.now() - 30 * 86400e3)).length;
  const latestRel = (Array.isArray(rels) ? rels : [])[0];
  if (latestRel && latestRel.published_at && new Date(latestRel.published_at) > new Date(Date.now() - 7 * DAY)) {
    insEvent.run(coin.id, repo.id, 'release', `发布 ${latestRel.tag_name} · ${(latestRel.name || '').slice(0, 60)}`, 0, 0, latestRel.published_at, now());
  }

  // 5) PR 计数（近 24h / 30d，最多 3 页，超出部分忽略并近似）
  const pulls = await ghPaginate(`/repos/${full}/pulls`, { maxPages: 3 });
  const prs24 = pulls.filter(p => new Date(p.created_at) > new Date(Date.now() - DAY)).length;
  const prs30 = pulls.filter(p => new Date(p.created_at) > new Date(Date.now() - 30 * DAY)).length;

  // 6) 新 commit 聚合为一条动态事件
  const latest = list[0];
  if (inserted > 0 && latest) {
    insEvent.run(coin.id, repo.id, 'commit',
      `推送 ${inserted} 个 commit 至 ${repo.name}${pending.length ? `（+${adds} / -${dels}）` : ''}`,
      adds, dels, latest.commit.author.date, now());
  }

  updRepo.run(meta.stargazers_count || 0, meta.pushed_at || null, now(), latest ? latest.sha : repo.last_commit_sha, prs24, prs30, rel30, repo.id);
  if (meta.description && !repo.description) {
    db.prepare(`UPDATE repos SET description=? WHERE id=?`).run(meta.description, repo.id);
  }
  log(`→ commits60d ${list.length}（新增 ${inserted}）· +${adds}/-${dels} · PR24h ${prs24}`);
  return { inserted };
}

/** 预警规则（PRD F-007：骤降 ≥50%、停更 ≥30 天、单日激增 ≥5×中位数、Top1 集中度 ≥70%） */
function computeAlerts(coin) {
  // 只对已采集过的仓库判定（last_collect 非空）——未采集 ≠ 停更
  const repoRows = db.prepare(`SELECT id, full_name, pushed_at, last_collect FROM repos WHERE coin_id=? AND last_collect IS NOT NULL`).all(coin.id);
  for (const repo of repoRows) {
    const rid = repo.id;
    const core30 = db.prepare(`SELECT COUNT(*) n FROM commits WHERE repo_id=${rid} AND doc_only=0 ${notBot} AND committed_at >= datetime('now','-30 days')`).get().n;
    const corePrev30 = db.prepare(`SELECT COUNT(*) n FROM commits WHERE repo_id=${rid} AND doc_only=0 ${notBot} AND committed_at < datetime('now','-30 days') AND committed_at >= datetime('now','-60 days')`).get().n;
    const lastAt = db.prepare(`SELECT MAX(committed_at) t FROM commits WHERE repo_id=${rid} AND doc_only=0 ${notBot}`).get().t;
    const label = `${coin.name}(${repo.full_name})`;

    if (!lastAt || new Date(lastAt) < new Date(Date.now() - 30 * DAY)) {
      // Release 驱动型项目（主分支静默但持续发版）降级提示，不误报高优停更
      const rel30 = db.prepare('SELECT releases_30d v FROM repos WHERE id=?').get(rid)?.v || 0;
      if (rel30 > 0) {
        raiseAlert(coin.id, '长期停更', 'low', `${label} 主分支静默，但 30 天内发布 ${rel30} 个 Release（Release 驱动型）`);
      } else {
        raiseAlert(coin.id, '长期停更', 'high', `${label} 主分支已 30 天以上无有效 commit`);
      }
      continue;
    }
    if (corePrev30 >= 10 && core30 <= corePrev30 * 0.5) {
      // Release 驱动型项目：commit 骤降但 release 持续 → 降级提示而非骤降误报
      const rel30 = db.prepare('SELECT releases_30d v FROM repos WHERE id=?').get(rid)?.v || 0;
      if (rel30 > 0) {
        raiseAlert(coin.id, '活跃度骤降', 'low', `${label} commits 环比下降，但 30 天内发布 ${rel30} 个 Release（Release 驱动型）`);
      } else {
        const pct = Math.round((1 - core30 / corePrev30) * 100);
        raiseAlert(coin.id, '活跃度骤降', pct >= 80 ? 'high' : 'mid', `${label} 30D commits 环比 -${pct}%（${corePrev30} → ${core30}）`);
      }
    }
    // 单日激增：近 30 天某日 ≥ 5 × 活跃日中位数
    const days = dailyCountsSql(rid, 30, 0);
    const active = days.filter(d => d.n > 0).map(d => d.n);
    const m = median(active);
    const spike = active.length ? Math.max(...active) : 0;
    if (m >= 2 && spike >= 5 * m && spike >= 10) {
      raiseAlert(coin.id, '异常激增', 'mid', `${label} 单日 commits 达 ${spike}，为活跃日中位数（${m}）的 ${Math.round(spike / m)} 倍`);
    }
    // 贡献者集中度
    if (core30 >= 20) {
      const top = db.prepare(`SELECT COALESCE(author_login, author_name) a, COUNT(*) n FROM commits WHERE repo_id=${rid} AND doc_only=0 ${notBot} AND committed_at >= datetime('now','-30 days') GROUP BY a ORDER BY n DESC LIMIT 1`).get();
      if (top && top.n / core30 >= 0.7) {
        raiseAlert(coin.id, '贡献者集中', 'low', `${label} Top1 贡献者 ${top.a} 占 30D commits 的 ${Math.round(top.n / core30 * 100)}%`);
      }
    }
  }
}
function dailyCountsSql(rid, from, to) {
  return db.prepare(`SELECT date(committed_at) d, COUNT(*) n FROM commits WHERE repo_id=${rid} AND doc_only=0 ${notBot} AND committed_at <= datetime('now','-${to} days') AND committed_at >= datetime('now','-${from} days') GROUP BY d`).all();
}

async function main() {
  // 每日增量：20 小时内已采集的仓库跳过（PRD 口径每日一采；新仓库 last_collect 为空必采）
  const repos = db.prepare(`
    SELECT r.*, c.name AS coin_name, c.cg_id FROM repos r JOIN coins c ON c.id=r.coin_id
    WHERE c.status='active' AND (r.last_collect IS NULL OR r.last_collect < datetime('now','-20 hours'))
    ORDER BY c.rank LIMIT ?
  `).all(limit === Infinity ? -1 : limit);
  const skipped = db.prepare(`
    SELECT COUNT(*) n FROM repos r JOIN coins c ON c.id=r.coin_id
    WHERE c.status='active' AND r.last_collect >= datetime('now','-20 hours')`).get().n;
  logger.info('collect', `待采集仓库：${repos.length}（20 小时内已采 ${skipped} 个跳过）${process.env.GITHUB_TOKEN ? '' : '（无 GITHUB_TOKEN，限额 60/h，建议先 --limit 5）'}`);

  for (const repo of repos) {
    try {
      await collectRepo(repo, { id: repo.coin_id, name: repo.coin_name });
    } catch (e) {
      logger.error('collect', `${repo.full_name} 采集失败：${e.message}`);
    }
    await sleep(400);
  }

  logger.info('collect', '计算预警…');
  const coins = db.prepare(`SELECT DISTINCT coin_id FROM repos WHERE coin_id IN (SELECT id FROM coins WHERE status='active')`).all();
  for (const { coin_id } of coins) {
    const coin = db.prepare(`SELECT * FROM coins WHERE id=?`).get(coin_id);
    computeAlerts(coin);
  }
  const ev = db.prepare(`SELECT COUNT(*) n FROM events`).get().n;
  const al = db.prepare(`SELECT COUNT(*) n FROM alerts`).get().n;
  logger.info('collect', `采集完成：commits=${db.prepare('SELECT COUNT(*) n FROM commits').get().n} events=${ev} alerts=${al}`);
}
main().catch(e => { logger.error('collect', String(e && e.stack || e)); process.exit(1); });
