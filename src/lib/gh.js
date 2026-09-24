'use strict';
/** GitHub REST API 客户端：token 池轮换（多账号额度叠加）+ 分页 + 限速退避
 *  GITHUB_TOKENS 逗号分隔多 token（不同账号才叠加额度）；兼容旧 GITHUB_TOKEN 单 token
 */
const { getJSON, sleep } = require('./http');

const GH = 'https://api.github.com';
const TOKENS = (process.env.GITHUB_TOKENS || process.env.GITHUB_TOKEN || '')
  .split(',').map(t => t.trim()).filter(Boolean);

// 轮换指针：额度不足时切换到池中下一个 token
let tIdx = 0;
const advance = () => { if (TOKENS.length > 1) tIdx = (tIdx + 1) % TOKENS.length; };

function ghHeaders(extra = {}) {
  const h = { 'user-agent': 'ChainPulse/0.1 (+crypto code radar)' };
  if (TOKENS[tIdx]) h.authorization = `Bearer ${TOKENS[tIdx]}`;
  return { ...h, ...extra };
}

/**
 * GitHub 专用 GET：额度不足（403/429）时自动轮换池内下一个 token 重试；
 * 成功响应且当前 token 余量 < 200 时也预防性轮换（均摊消耗）。
 * 全部 token 轮换完仍被限 → 返回最后一次结果（上层退避逻辑兜底）。
 */
async function ghGet(url, opts = {}) {
  let last = { status: 429, data: null };
  const attempts = Math.max(TOKENS.length, 1);
  for (let i = 0; i < attempts; i++) {
    const res = await getJSON(url, { headers: ghHeaders(), ...opts });
    last = res;
    if (res.status === 200 || res.status === 304) {
      const rem = res.rate ? Number(res.rate.remaining) : null;
      if (rem !== null && rem < 200 && TOKENS.length > 1) advance();
      return res;
    }
    if (res.status !== 403 && res.status !== 429) return res;
    advance();
    if (i < attempts - 1) console.warn(`  [token] 限速(${res.status})，轮换到池中第 ${((tIdx % TOKENS.length) + 1)}/${TOKENS.length} 个 token 重试`);
  }
  return last;
}

/** 逐页拉取，直到 res 数量 < per_page 或页数达到 maxPages */
async function ghPaginate(pathname, { since, sha, maxPages = 6, perPage = 100 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const q = new URLSearchParams({ per_page: String(perPage), page: String(page) });
    if (since) q.set('since', since);
    if (sha) q.set('sha', sha);
    const { data } = await ghGet(`${GH}${pathname}?${q}`);
    if (!Array.isArray(data)) break;
    out.push(...data);
    if (data.length < perPage) break;
    await sleep(300);
  }
  return out;
}

async function ghRepo(fullName) {
  const { status, data } = await ghGet(`${GH}/repos/${fullName}`);
  return status === 200 ? data : null;
}

async function ghCommitDetail(fullName, sha) {
  const { data } = await ghGet(`${GH}/repos/${fullName}/commits/${sha}`);
  return data;
}

async function ghLatestRelease(fullName) {
  const { status, data } = await ghGet(`${GH}/repos/${fullName}/releases/latest`);
  return status === 200 ? data : null;
}

/** README 原文（raw markdown）；404/私有返回 null */
async function ghReadme(fullName) {
  const res = await fetch(`${GH}/repos/${fullName}/readme`, {
    headers: { ...ghHeaders(), accept: 'application/vnd.github.raw+json' },
  });
  if (res.status !== 200) return null;
  return await res.text();
}

/** 文档类提交判定：所有变更文件均命中文档路径（PRD F-003 降噪规则） */
function isDocOnly(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  const docRe = /(^|\/)(docs?\/|\.github\/|README|CHANGELOG|LICENSE|CONTRIBUTING)/i;
  return files.every(f => docRe.test(f.filename || ''));
}

module.exports = { ghGet, ghPaginate, ghRepo, ghCommitDetail, ghReadme, ghLatestRelease, isDocOnly, ghHeaders, GH, TOKEN_COUNT: TOKENS.length };
