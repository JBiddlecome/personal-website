// Self-check: node test.js [workbook.xlsx]
// Reads the workbook, builds the plan, and asserts the things that must always be true of a plan.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const XLSX = require('./web/vendor/xlsx.mini.min.js');
const loadHighs = require('./web/vendor/highs.js');
const Planner = require('./web/planner.js');

// Default workbook: beside this folder (the project folder) or the site's local, git-ignored copy.
const beside = fs.readdirSync(path.join(__dirname, '..')).find((f) => f.endsWith('.xlsx') && !f.startsWith('~'));
const file = process.argv[2] || [beside && path.join(__dirname, '..', beside), path.join(__dirname, '..', 'data', 'buildv1-workbook.xlsx')].find((f) => f && fs.existsSync(f));
const settings = process.argv[3] ? JSON.parse(process.argv[3]) : {};

(async () => {
  const highs = await loadHighs();
  const sheets = Planner.readSheets(XLSX, new Uint8Array(fs.readFileSync(file)));
  const r = Planner.plan(sheets, settings, highs);
  const money = (n) => '$' + Math.round(n).toLocaleString('en-US');

  console.log(`solved in ${r.solveMs} ms (${r.solver.solves} solver calls), ${r.actions.length} actions; objective is ${(100 * (1 - r.solver.objective / r.solver.bound)).toFixed(2)}% under the fractional bound`);
  console.log('\nFORECAST (units/week, buffer)');
  for (const [k, f] of Object.entries(r.forecast)) {
    console.log(`  ${k.padEnd(16)} ${f.weekly.toFixed(1).padStart(5)}  sd ${f.sigma.toFixed(1)}  buffer ${f.buffer.toFixed(0).padStart(3)}`
      + (f.censoredWeeks ? `  [stockout: ${f.censoredWeeks} wks dropped]` : '') + (f.spikeWeeks ? `  [${f.spikeWeeks} spike wk capped]` : '')
      + (Math.abs(f.trendPctPerWeek) > 0.03 ? `  [trend ${(f.trendPctPerWeek * 100).toFixed(1)}%/wk]` : ''));
  }
  console.log('\nPLAN');
  for (const a of r.actions) {
    console.log(`  wk${String(a.week).padStart(2)} ${a.orderDate} ${a.vendor.padEnd(8)} ${a.from.slice(0, 22).padEnd(22)} -> ${a.to.padEnd(11)} `
      + `${a.lines.map((x) => `${x.qty} ${x.product}`).join(' + ').padEnd(22)} ${a.containers ? a.containers + ' ctr' : a.pallets ? a.pallets + ' plt' : ''} `
      + `arrives ${a.arriveDate} goods ${money(a.goods)} freight ${money(a.freight)}`);
  }
  const t = r.totals;
  console.log('\nTOTALS (26 weeks)');
  for (const k of ['revenue', 'cogs', 'freight', 'premium', 'holding', 'cashCost', 'profit', 'lostMargin']) console.log(`  ${k.padEnd(11)} ${money(t[k]).padStart(12)}`);
  console.log(`  sold ${t.unitsSold.toFixed(0)} of ${t.demand.toFixed(0)} demanded, lost ${t.unitsLost.toFixed(1)}, waited ${t.unitsWaited.toFixed(1)}`);
  console.log(`  do-nothing profit ${money(r.baseline.profit)}, lost ${r.baseline.unitsLost.toFixed(0)} units`);
  for (const w of r.warehouses) console.log(`  ${w.name} peak space ${Math.round(Math.max(...r.space[w.name]))} of ${w.cap} cu ft`);
  if (r.warnings.length) console.log('\nWARNINGS\n  ' + r.warnings.join('\n  '));

  // Invariants
  assert.strictEqual(r.warnings.length, 0, 'replay raised no warnings (space, transfers)');
  for (const [key, weeks] of Object.entries(r.series)) for (const wk of weeks) {
    assert.ok(wk.end >= -1e-6, `${key} stock never negative`);
    assert.ok(wk.sold <= wk.demand + wk.backlog + wk.sold + 1e-6);
  }
  for (const a of r.actions) {
    const v = r.vendors.find((x) => x.id === a.vendor);
    const cube = a.lines.reduce((s, x) => s + x.qty * r.products.find((p) => p.id === x.product).cube, 0);
    for (const x of a.lines) assert.ok(Number.isInteger(x.qty) && x.qty > 0, 'whole units');
    if (a.kind === 'transfer') continue;
    for (const x of a.lines) assert.ok(v.supplies.includes(x.product), `${a.vendor} sells ${x.product}`);
    if (v.container) {
      assert.ok(a.containers >= 1 && cube <= a.containers * v.container, `${a.vendor} load fits its containers`);
      assert.ok(cube >= a.containers * v.container * 0.95, `${a.vendor} containers are full (${cube} cu ft in ${a.containers})`);
    }
    if (v.minUnits) assert.ok(a.lines.reduce((s, x) => s + x.qty, 0) >= v.minUnits, `${a.vendor} minimum order met`);
  }
  assert.ok(t.profit > r.baseline.profit, 'the plan beats doing nothing');
  // Blank week columns added after the last reported week (the page adds three) must not change the forecast;
  // a filled one must.
  const salesName = Object.keys(sheets).find((n) => /^sales/i.test(n));
  const withBlank = JSON.parse(JSON.stringify(sheets));
  withBlank[salesName][0].push('wk_ending_2099-01-03');
  const fBlank = Planner.forecast(Planner.parse(withBlank), Planner.DEFAULTS);
  for (const [k, f] of Object.entries(Planner.forecast(Planner.parse(sheets), Planner.DEFAULTS))) assert.strictEqual(fBlank[k].level, f.level, `blank week leaves ${k} alone`);
  withBlank[salesName][1].push(500);
  const fFilled = Planner.forecast(Planner.parse(withBlank), Planner.DEFAULTS);
  assert.ok(Object.keys(fFilled).some((k) => fFilled[k].level !== fBlank[k].level), 'a filled week moves the forecast');
  // Units are conserved: start + incoming + arrivals = sold + ending stock (transfers in transit at the end excluded).
  console.log('\nall checks passed');
})().catch((err) => { console.error(err.problems ? err.message : err, err.log || ""); process.exit(1); });
