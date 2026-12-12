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
const round = (k, v) => typeof v === 'number' ? +v.toFixed(5) : v;
const out = page('five_report.html', data, round);
fs.writeFileSync(path.join(D, 'five_report.html'), out);
console.log('wrote data/reports/five_report.html (' + Math.round(out.length / 1024) + ' KB)');
// one page per strategy (owner, 13 Dec 2026: "in five separated artifact")
data.order.forEach((id, i) => {
  const one = Object.assign({}, data, { order: [id], rank: i + 1, strategies: { [id]: data.strategies[id] } });
  const name = data.strategies[id].name, file = 'strategy_' + id.toLowerCase() + '.html';
  const html = page('five_report.html', one, round).replace('<title>Five Gold Strategies Backtest</title>', '<title>' + name + ' Backtest</title>')
    .replace(/<meta name="claude:search" content="[^"]*">/, '<meta name="claude:search" content="A step-by-step backtest report of one gold trading strategy, ' + name +
             ', written for a beginner. A glossary explains every trading term, then its rule, results with ideal and realistic prices, a coin-flip luck test and a 15-year history test. Also known as a strategy tear sheet.">');
  fs.writeFileSync(path.join(D, file), html);
  console.log('wrote data/reports/' + file);
});
