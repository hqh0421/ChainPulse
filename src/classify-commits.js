'use strict';
/** V2.3：commit 语义分类回填（规则 + 可选 LLM）
 *  用法：node src/classify-commits.js [--limit N] [--dry]
 *  只处理 semantic_tag IS NULL 的 commit；规则高置信直接落，低置信走 LLM（若配置）。
 *  零依赖；LLM 失败静默降级为规则标签，绝不阻塞。
 */
require('./lib/dotenv');
const db = require('./db');
const logger = require('./lib/logger');
const { classifyAll, llmConfigFromEnv } = require('./lib/semantics');

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--limit') + 1]) || 2000;
const dry = args.includes('--dry');
const llm = llmConfigFromEnv();

async function main() {
  const rows = db.prepare(`
    SELECT cm.id, cm.message FROM commits cm
    WHERE cm.semantic_tag IS NULL AND cm.message IS NOT NULL
    ORDER BY cm.committed_at DESC LIMIT ?`).all(limit);
  if (!rows.length) { logger.info('semantic', '无待分类 commit，跳过'); return; }
  logger.info('semantic', `开始分类：${rows.length} 条 · LLM ${llm ? '已配置(' + llm.model + ')' : '未配置（纯规则）'}${dry ? ' · dry-run' : ''}`);

  const tags = await classifyAll(rows.map(r => r.message), { llm, llmThreshold: 0.5, llmMax: llm ? 200 : 0 });
  const dist = {};
  tags.forEach((t, i) => { dist[t.tag] = (dist[t.tag] || 0) + 1; });

  if (!dry) {
    const up = db.prepare(`UPDATE commits SET semantic_tag=?, semantic_source=? WHERE id=?`);
    const tx = db.prepare('BEGIN'); const cm = db.prepare('COMMIT');
    tx.run();
    try { tags.forEach((t, i) => up.run(t.tag, t.source, rows[i].id)); cm.run(); }
    catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  }
  const core = tags.filter(t => ['feature','bugfix','security','refactor','perf'].includes(t.tag)).length;
  logger.info('semantic', `分类完成${dry ? '(dry)' : ''}：核心开发 ${core}/${tags.length} (${Math.round(core / tags.length * 100)}%) · 分布 ${JSON.stringify(dist)}`);
}

main().catch(e => { logger.error('semantic', `分类失败：${e.message}`); process.exitCode = 1; });
