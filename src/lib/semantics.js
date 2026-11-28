'use strict';
/** Commit 语义分类器：规则优先（零依赖零成本）+ 可选 LLM 兜底（OpenAI 兼容接口）
 *  设计原则：① 规则先判，高置信直接落地，不为明确 commit 花钱；② LLM 仅处理规则低置信的样本；
 *           ③ 任何 LLM 失败静默降级为规则结果，绝不阻塞采集主链路；④ 全局唯一分类口径（前端/API/统计共用本文件的标签枚举）。
 */
const { getJSON } = require('./http');

// 语义标签枚举（唯一事实源；键与分类输出的 tag id 一致，前端颜色/文案按此映射）
const TAGS = {
  feature:  { id: 'feature',  label: '功能',   color: '#1D9E75', core: true },
  bugfix:   { id: 'bugfix',   label: '修复',   color: '#A32D2D', core: true },
  security: { id: 'security', label: '安全',   color: '#993C1D', core: true },
  refactor: { id: 'refactor', label: '重构',   color: '#534AB7', core: true },
  perf:     { id: 'perf',     label: '性能',   color: '#BA7517', core: true },
  test:     { id: 'test',     label: '测试',   color: '#5F5E5A', core: false },
  chore:    { id: 'chore',    label: '杂务',   color: '#888780', core: false },
  docs:     { id: 'docs',     label: '文档',   color: '#888780', core: false },
  other:    { id: 'other',    label: '其他',   color: '#888780', core: false },
};
const CORE_TAGS = Object.values(TAGS).filter(t => t.core).map(t => t.id);

/** Conventional Commit 前缀 → 标签（最高置信） */
const PREFIX = [
  [/^feat(\(.+\))?!/i, 'feature'], [/^feat(\(.+\))?:/i, 'feature'],
  [/^fix(\(.+\))?!/i, 'bugfix'],  [/^fix(\(.+\))?:/i, 'bugfix'],
  [/^(security|sec)(\(.+\))?:/i, 'security'],
  [/^refactor(\(.+\))?:/i, 'refactor'], [/^perf(\(.+\))?:/i, 'perf'],
  [/^test(\(.+\))?:/i, 'test'], [/^tests?(\(.+\))?:/i, 'test'],
  [/^docs?(\(.+\))?:/i, 'docs'], [/^chore(\(.+\))?:/i, 'chore'],
  [/^ci(\(.+\))?:/i, 'chore'], [/^build(\(.+\))?:/i, 'chore'],
  [/^style(\(.+\))?:/i, 'chore'], [/^deps?(\(.+\))?:/i, 'chore'],
];

/** 关键词兜底（按优先级排列，先命中先定） */
const KEYWORDS = [
  ['security', /\b(cve|vulnerab|exploit|injection|xss|csrf|reentrancy|overflow|underflow|patch\s+secur|saniti[sz]e|auth\s+bypass|private\s+key|signature\s+verif|access\s+control|unsafe)\b/i],
  ['bugfix',   /\b(fix(e[sd])?|bug|crash|regression|incorrect|broken|error|issue\s*#|resolve[sd]?|patch(ed)?|hotfix|revert(ed)?)\b/i],
  ['feature',  /\b(add(ed|s)?|implement(ed|s)?|introduce[sd]?|new\s+(feature|endpoint|contract|method|module|support)|support\s+for|feat(ure)?)\b/i],
  ['perf',     /\b(optimi[sz](e|ed|ation)|performance|faster|speed\s*up|gas\s*(saving|optim)|reduc(e|ed)\s+(cost|gas|latency)|cache)\b/i],
  ['refactor', /\b(refactor(ed|ing)?|restructur(e|ed|ing)|rename[sd]?|clean\s*up|simplif(y|ied)|moving?\s+(code|logic)|extract(ed)?)\b/i],
  ['test',     /\b(test(s|ed|ing)?|spec(s)?|coverage|fixture|assert(ion)?s?|fuzz(ing)?|mock(s|ed)?|e2e|unit\s+test)\b/i],
  ['docs',     /\b(doc(s|umentation)?|readme|changelog|comment(s)?|typo|spelling|translate|translation)\b/i],
  ['chore',    /\b(bump|upgrade|version|release|lint|format(ting|ted)?|dependency|dependencies|merge|bors|dependabot|renovate|workflow|config)\b/i],
];

/** 规则分类：返回 { tag, confidence, source }；低置信留给 LLM */
function classifyByRule(message) {
  const s = String(message || '').trim();
  if (!s) return { tag: 'other', confidence: 0.2, source: 'rule' };
  for (const [re, tag] of PREFIX) if (re.test(s)) return { tag, confidence: 0.95, source: 'rule' };
  for (const [tag, re] of KEYWORDS) if (re.test(s)) return { tag, confidence: 0.7, source: 'rule' };
  return { tag: 'other', confidence: 0.3, source: 'rule' };
}

const LLM_PROMPT = `You classify crypto protocol GitHub commit messages into exactly one tag. Reply with ONLY the tag id, nothing else.
Tags: feature (new functionality) | bugfix (bug correction) | security (vulnerability/auth) | refactor (code restructuring, no behavior change) | perf (performance/gas optimization) | test (tests only) | chore (deps, CI, formatting, release) | docs (documentation only) | other (cannot tell).
Commit message: `;

/** LLM 分类（OpenAI 兼容 /chat/completions，零依赖 fetch）；失败返回 null */
async function classifyByLLM(message, cfg) {
  if (!cfg || !cfg.url || !cfg.key) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs || 20000);
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({
        model: cfg.model || 'gpt-4o-mini', temperature: 0, max_tokens: 8,
        messages: [{ role: 'user', content: LLM_PROMPT + String(message || '').slice(0, 300) }],
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    const text = String(j?.choices?.[0]?.message?.content || '').trim().toLowerCase();
    const m = text.match(/feature|bugfix|security|refactor|perf|test|chore|docs|other/);
    return m ? { tag: m[0], confidence: 0.9, source: 'llm' } : null;
  } catch (e) {
    return null;
  }
}

/** 批量分类：规则先判，低置信（< threshold）走 LLM（若配置）。返回 [{ tag, confidence, source }] */
async function classifyAll(messages, opts = {}) {
  const { llm = null, llmThreshold = 0.5, llmMax = 200 } = opts;
  const results = messages.map(m => classifyByRule(m));
  const pending = results.map((r, i) => ({ r, i })).filter(x => x.r.confidence < llmThreshold).slice(0, llmMax);
  if (llm && pending.length) {
    // 串行小并发，避免打爆免费额度
    for (const p of pending) {
      const got = await classifyByLLM(messages[p.i], llm);
      if (got) results[p.i] = got;
      if (llm.delayMs) await new Promise(r => setTimeout(r, llm.delayMs));
    }
  }
  return results;
}

/** 从环境变量构造 LLM 配置（未配置返回 null） */
function llmConfigFromEnv(env = process.env) {
  if (!env.SEMANTIC_LLM_URL || !env.SEMANTIC_LLM_KEY) return null;
  return {
    url: env.SEMANTIC_LLM_URL,
    key: env.SEMANTIC_LLM_KEY,
    model: env.SEMANTIC_LLM_MODEL || 'gpt-4o-mini',
    timeoutMs: Number(env.SEMANTIC_LLM_TIMEOUT_MS) || 20000,
    delayMs: Number(env.SEMANTIC_LLM_DELAY_MS) || 0,
  };
}

module.exports = { TAGS, CORE_TAGS, classifyByRule, classifyByLLM, classifyAll, llmConfigFromEnv };
