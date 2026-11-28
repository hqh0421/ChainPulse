'use strict';
/** 内置调度引擎：定时自动执行 榜单同步 → 官网映射发现 → CoinGecko 兜底 → 增量采集 → 市场快照 → 语义分类 → 预警推送 → 数据清理
 *  由 api.js 启动；状态通过 /api/scheduler 暴露；支持手动触发（runCycle）。
 */
const dotenv = require('./lib/dotenv');
const { execFile } = require('node:child_process');
const path = require('node:path');
const db = require('./db');
const logger = require('./lib/logger');

// 调度间隔（小时），可用 SCHEDULE_INTERVAL_H 覆盖；默认 12 小时（一天 2 轮，满足"一天内全量更新"）
const INTERVAL_H = Number(process.env.SCHEDULE_INTERVAL_H) || 12;
// 单步超时（毫秒）
const STEP_TIMEOUT = Number(process.env.SCHEDULE_STEP_TIMEOUT_MIN || 60) * 60 * 1000;

const state = {
  running: false,
  runningStep: null,
  lastRun: null,   // { startedAt, finishedAt, steps, trigger, ok }
  nextRunAt: null,
  history: [],     // 最近 200 条调度日志
};

function log(line) {
  logger.info('scheduler', line);
  state.history.unshift({ ts: new Date().toISOString(), line });
  if (state.history.length > 200) state.history.length = 200;
}

/** 以子进程运行采集脚本（环境变量/代理/token 池自动继承），返回 { ok, output } */
function runStep(script, args, timeoutMs) {
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, script), ...args], {
      timeout: timeoutMs,
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
      cwd: path.join(__dirname, '..'),
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: (stdout || '') + (stderr || ''), err: err && err.message });
    });
  });
}

/** 清理滚动窗口外的旧数据（commits 保留 60 天供环比预警；events 保留 90 天；transfers 保留 90 天） */
function cleanup() {
  const c = db.prepare(`DELETE FROM commits WHERE committed_at < datetime('now','-60 days')`).run();
  const e = db.prepare(`DELETE FROM events WHERE occurred_at < datetime('now','-90 days')`).run();
  const t = db.prepare(`DELETE FROM transfers WHERE block_time < datetime('now','-90 days')`).run();
  log(`清理完成：60 天前 commits ${c.changes} 条、90 天前 events ${e.changes} 条、90 天前 transfers ${t.changes} 条`);
}

/** 执行一轮完整周期：榜单同步 → 仓库映射 → 增量采集 → 数据清理 */
async function runCycle(trigger = '定时') {
  if (state.running) { log('上一轮仍在运行，跳过本次触发'); return { ok: false, reason: 'running' }; }
  state.running = true;
  const startedAt = new Date().toISOString();
  log(`==== 调度周期开始（触发：${trigger}）====`);
  const steps = [];
  const stepDefs = [
    ['sync-coins.js', [], 10 * 60 * 1000, '榜单同步（CoinGecko）'],
    // V2 合约映射：默认增量（只补缺失币种），首轮全量约 11 分钟（demo key 30 次/分限速）
    ['sync-contracts.js', [], 45 * 60 * 1000, '合约映射（5 链三元组）'],
    // 映射优先级（用户定调）：官网爬取为主（项目方自指、不耗 CoinGecko 额度），CoinGecko links 兜底
    ['discover-web.js', ['--limit', '300'], 45 * 60 * 1000, '官网映射发现（主链路）'],
    ['map-repos.js', ['--all'], 45 * 60 * 1000, 'CoinGecko 映射兜底'],
    ['collect.js', ['--limit', '300'], 60 * 60 * 1000, '增量采集（GitHub）'],
    // V2 链上大额：脚本内自判开关与 key（未配置 ETHERSCAN_API_KEYS 时记日志跳过，不报错）
    ['collect-whales.js', ['--limit', '300'], 60 * 60 * 1000, '大额转账采集（Etherscan）'],
    // V2.3 市场脉搏：DefiLlama TVL + 现价快照（当日去重，失败不阻塞）
    ['sync-market.js', [], 5 * 60 * 1000, '市场快照同步（DefiLlama）'],
    // V2.3 语义分类：规则优先，可选 LLM（失败静默降级，不阻塞）
    ['classify-commits.js', ['--limit', '3000'], 20 * 60 * 1000, 'Commit 语义分类'],
    // V2.3 预警推送：Telegram / Discord（未配置渠道自动跳过）
    ['push-alerts.js', [], 5 * 60 * 1000, '预警推送（Telegram/Discord）'],
  ];
  try {
    for (const [script, args, timeout, label] of stepDefs) {
      state.runningStep = label;
      log(`开始：${label} …`);
      const r = await runStep(script, args, timeout);
      steps.push({ step: label, ok: r.ok, output: r.output.slice(-2000) });
      log(`${label} ${r.ok ? '完成' : '失败'}${r.ok ? '' : '：' + (r.err || '见输出')}`);
      if (!r.ok) log(`${label} 输出（尾部）：\n` + r.output.slice(-800));
    }
    state.runningStep = '数据清理';
    cleanup();
    steps.push({ step: '数据清理', ok: true });
  } catch (e) {
    log('周期异常: ' + e.message);
  }
  state.running = false;
  state.runningStep = null;
  state.lastRun = { startedAt, finishedAt: new Date().toISOString(), steps, trigger, ok: steps.every(s => s.ok) };
  state.nextRunAt = new Date(Date.now() + INTERVAL_H * 3600e3).toISOString();
  state.history.unshift({ ts: state.lastRun.finishedAt, line: `周期完成（${state.lastRun.steps.filter(s => s.ok).length}/${steps.length} 步成功）` });
  if (state.history.length > 200) state.history.length = 200;
  log(`==== 周期结束，下次触发：${state.nextRunAt} ====`);
  return state.lastRun;
}

/** 启动调度引擎：先做启动补跑判定（数据过期则立即跑一轮），再挂定时器 */
function start() {
  state.nextRunAt = new Date(Date.now() + INTERVAL_H * 3600e3).toISOString();
  const last = db.prepare(`SELECT MAX(last_collect) t FROM repos`).get()?.t;
  const stale = !last || Date.now() - new Date(last).getTime() > INTERVAL_H * 3600e3;
  if (stale) {
    log('检测到数据过期（超调度间隔），启动后立即补跑一轮');
    setTimeout(() => runCycle('启动补跑'), 5000);
  }
  state.timer = setInterval(() => runCycle(`定时（${INTERVAL_H}h）`), INTERVAL_H * 3600e3);
  // 不阻止进程退出
  if (state.timer.unref) state.timer.unref();
  log(`调度引擎启动：每 ${INTERVAL_H} 小时一轮（SCHEDULE_INTERVAL_H=${INTERVAL_H}）`);
}

module.exports = { start, runCycle, state, INTERVAL_H };
