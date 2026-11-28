'use strict';
/** CSV 序列化（零依赖）：RFC4180 转义 + UTF-8 BOM（Excel 中文不乱码） */
const esc = v => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
/** rows: object[]，columns: [{ key, label }] */
function toCSV(rows, columns) {
  const head = columns.map(c => esc(c.label)).join(',');
  const body = rows.map(r => columns.map(c => esc(r[c.key])).join(',')).join('\r\n');
  return '\uFEFF' + head + '\r\n' + body + '\r\n';
}
module.exports = { toCSV };
