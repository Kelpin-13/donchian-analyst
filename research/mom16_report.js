/**
 * Builds the shareable Momentum 16:00 report (data/reports/mom16_report.html) from research/mom16_lab.js's output and,
 * for the "which strategy trades most" chapter, research/gold_export.js's per-strategy counts.
 *
 *   node research/gold_export.js 200 && node research/mom16_lab.js 200 && node research/mom16_report.js
 *
 * Research only: nothing here trades.
 */
const fs = require('fs'), path = require('path');
const { page } = require('./gap_report.js');
const D = path.join(__dirname, '..', 'data', 'reports');
const data = JSON.parse(fs.readFileSync(path.join(D, 'mom16.json'), 'utf8'));
const gold = JSON.parse(fs.readFileSync(path.join(D, 'gold.json'), 'utf8'));
const weeks = (Date.parse(gold.to) - Date.parse(gold.from)) / (7 * 86400000);
data.counts = gold.ids.map(id => ({ id, name: gold.names[id], n: gold.base.per[id].n, perWeek: gold.base.per[id].n / weeks })).sort((a, b) => b.n - a.n);
const out = page('mom16_report.html', data, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v);
fs.writeFileSync(path.join(D, 'mom16_report.html'), out);
console.log('wrote data/reports/mom16_report.html (' + Math.round(out.length / 1024) + ' KB); counts: ' + data.counts.map(c => c.id + ' ' + c.n).join(', '));
