'use strict';
/** 极简 HTTP 客户端：超时、重试、429/403 退避。零依赖（node 内置 fetch）。 */

const sleep = ms => new Promise(r => setTimeout(r, ms));

const extractRate = res => ({
  remaining: res.headers.get('x-ratelimit-remaining'),
  reset: res.headers.get('x-ratelimit-reset'),
});

/**
 * GET JSON。失败自动重试（对 429/5xx 指数退避）。
 * opts.noRetryOnRateLimit：403/429 时不重试立即返回（供上层做 token 轮换）。
 * 返回 { status, data, rate: { remaining, reset } }。
 */
async function getJSON(url, { headers = {}, retries = 3, timeoutMs = 20000, noRetryOnRateLimit = false } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, {
        headers: { 'user-agent': 'ChainPulse/0.1 (+crypto code radar)', accept: 'application/json', ...headers },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const rate = extractRate(res);

      if (res.status === 200 || res.status === 304) {
        const remaining = rate.remaining;
        if (remaining !== null && Number(remaining) < 5) {
          console.warn(`  [rate] ${new URL(url).host} 剩余额度不足: ${remaining}`);
        }
        return { status: res.status, data: await res.json().catch(() => null), rate };
      }
      if (res.status === 404) return { status: 404, data: null, rate };
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        if (noRetryOnRateLimit && (res.status === 429 || res.status === 403)) {
          return { status: res.status, data: null, rate };
        }
        const reset = rate.reset;
        let wait = 2 ** attempt * 2000;
        if (reset) wait = Math.max(wait, Number(reset) * 1000 - Date.now() + 1000);
        if (attempt < retries) {
          console.warn(`  [retry] ${res.status} ${url.slice(0, 90)} → ${Math.round(wait / 1000)}s 后重试`);
          await sleep(wait);
          continue;
        }
      }
      return { status: res.status, data: null, rate };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(2 ** attempt * 1500);
    }
  }
  throw lastErr || new Error('request failed: ' + url);
}

module.exports = { getJSON, sleep };
