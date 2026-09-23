'use strict';
/** GitHub REST API 客户端（直连；可选 GITHUB_TOKEN 提升限额 60/h → 5000/h） */
const { getJSON, sleep } = require('./http');

const GH = 'https://api.github.com';
const TOKEN = process.env.GITHUB_TOKEN || '';

function ghHeaders(extra = {}) {
  return TOKEN
    ? { authorization: `Bearer ${TOKEN}`, ...extra }
    : { ...extra };
}

/** 逐页拉取，直到 res 数量 < per_page 或页数达到 maxPages */
async function ghPaginate(pathname, { since, sha, maxPages = 6, perPage = 100 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const q = new URLSearchParams({ per_page: String(perPage), page: String(page) });
    if (since) q.set('since', since);
    if (sha) q.set('sha', sha);
    const { data } = await getJSON(`${GH}${pathname}?${q}`, { headers: ghHeaders() });
    if (!Array.isArray(data)) break;
    out.push(...data);
    if (data.length < perPage) break;
    await sleep(300);
  }
  return out;
}

async function ghRepo(fullName) {
  const { status, data } = await getJSON(`${GH}/repos/${fullName}`, { headers: ghHeaders() });
  return status === 200 ? data : null;
}

async function ghCommitDetail(fullName, sha) {
  const { data } = await getJSON(`${GH}/repos/${fullName}/commits/${sha}`, { headers: ghHeaders() });
  return data;
}

async function ghLatestRelease(fullName) {
  const { status, data } = await getJSON(`${GH}/repos/${fullName}/releases/latest`, { headers: ghHeaders() });
  return status === 200 ? data : null;
}

/** 文档类提交判定：所有变更文件均命中文档路径（PRD F-003 降噪规则） */
function isDocOnly(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  const docRe = /(^|\/)(docs?\/|\.github\/|README|CHANGELOG|LICENSE|CONTRIBUTING)/i;
  return files.every(f => docRe.test(f.filename || ''));
}

module.exports = { ghPaginate, ghRepo, ghCommitDetail, ghLatestRelease, isDocOnly, ghHeaders, GH };
