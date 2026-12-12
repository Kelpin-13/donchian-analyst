/**
 * Builds the shareable five-strategy gold report (data/reports/five_report.html) from research/five_lab.js's output,
 * in the chaptered layout of the other reports (research/report_base.html).
 *
 *   node research/five_lab.js 200 && node research/five_report.js
 *
 * Research only: nothing here trades.
 */
const fs = require('fs'), path = require('path');
const { page } = require('./gap_report.js');
const D = path.join(__dirname, '..', 'data', 'reports');
const data = JSON.parse(fs.readFileSync(path.join(D, 'five.json'), 'utf8'));
Object.values(data.strategies).forEach(s => { delete s.luck.flips; });   // not drawn; keeps the page small
const out = page('five_report.html', data, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v);
fs.writeFileSync(path.join(D, 'five_report.html'), out);
console.log('wrote data/reports/five_report.html (' + Math.round(out.length / 1024) + ' KB)');
