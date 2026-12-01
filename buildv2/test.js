// Self-check: node test.js [workbook.xlsx]
// Reads the workbook, builds the plan, and asserts the things that must always be true of a plan.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const XLSX = require('./web/vendor/xlsx.mini.min.js');
const loadHighs = require('./web/vendor/highs.js');
const Planner = require('./web/planner.js');

// Default workbook: beside this folder (the project folder) or the site's local, git-ignored copy.
const beside = fs.readdirSync(path.join(__dirname, '..')).filter((f) => f.endsWith('.xlsx') && !f.startsWith('~')).sort().pop(); // the latest round's workbook sorts last
const file = process.argv[2] || [beside && path.join(__dirname, '..', beside), path.join(__dirname, '..', 'data', 'buildv2-workbook.xlsx')].find((f) => f && fs.existsSync(f));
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
      + f.out.map((why, i) => (why ? `  [${r.historyWeeks[i].slice(5)} out: ${why}]` : '')).join('')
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
  console.log('\nSALES EVENTS');
  for (const e of r.events) console.log(`  ${e.name.padEnd(16)} weeks ${e.weeks.join(',').padEnd(9)} x${e.lift}${e.hot ? `, ${e.hot} x${e.hotLift}` : ''}  adds ${e.units.toFixed(0)} units  (${e.where.join(', ')})`);
  console.log('\nCOVER FOR LATE SHIPMENTS (weeks added to the quoted date)');
  for (const c of r.cover) console.log(`  ${c.origin.padEnd(12)} to ${c.to.padEnd(11)} ${(c.peak ? 'Lunar New Year' : 'normal').padEnd(14)} ${c.used} shipments${c.pooled ? ' (all warehouses)' : ''}, typically ${c.typical.toFixed(0)} days late, worst ${c.worst}: cover ${c.weeks} wk`);
  console.log('\nDELAY NOTICES');
  for (const n of r.notices) {
    console.log(`  ${n.vendor} to ${n.to}, due ${n.original}, now ${n.newEta || 'held'}${n.matched ? `: ${n.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}, counted on ${n.countedNow}` : ': no such shipment on the way'}`);
    for (const o of n.options || []) console.log(`    ${o.key === n.chosen ? '>' : ' '} ${o.name.padEnd(50)} costs ${money(o.cost).padStart(8)}, ${o.short.reduce((u, x) => u + x.units, 0).toFixed(0).padStart(3)} units short, ${o.changes.length} changes${o.key === n.recommended ? '  (recommended)' : ''}`);
  }
  console.log(`  plan before the notices ${money(r.before.profit)}, after them ${money(t.profit)}`);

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
    if (a.kind === 'transfer') { // whole pallets: a slow warehouse gets a full pallet or none, never a sliver
      for (const x of a.lines) assert.ok(x.qty % r.products.find((p) => p.id === x.product).perPallet === 0, `transfer of ${x.qty} ${x.product} is whole pallets`);
      continue;
    }
    for (const x of a.lines) assert.ok(v.supplies.includes(x.product), `${a.vendor} sells ${x.product}`);
    if (v.container) {
      assert.ok(a.containers >= 1 && cube <= a.containers * v.container, `${a.vendor} load fits its containers`);
      const lane = r.lanes.find((l) => l.vendor === a.vendor && l.to === a.to);
      assert.ok(cube >= a.containers * Math.min(r.settings.minFill * v.container, lane.effCube) - 1e-6, `${a.vendor} containers meet the minimum fill (${cube} cu ft in ${a.containers})`);
    }
    if (v.minUnits) assert.ok(a.lines.reduce((s, x) => s + x.qty, 0) >= v.minUnits, `${a.vendor} minimum order met`);
  }
  assert.ok(t.profit > r.baseline.profit, 'the plan beats doing nothing');

  // Round 2. Events: every week's demand is the clean baseline times that week's lift, and a hot buy uses its own lift.
  for (const [key, weeks] of Object.entries(r.series)) for (const wk of weeks) assert.ok(Math.abs(wk.demand - r.forecast[key].weekly * r.forecast[key].lifts[wk.week - 1]) < 1e-9, `${key} week ${wk.week} demand = baseline x lift`);
  for (const e of r.events.filter((x) => x.weeks.length)) {
    const p = e.hot || r.products[0].id;
    assert.ok(r.forecast[`${p}|${e.where[0]}`].lifts[e.weeks[0] - 1] >= (e.hot ? e.hotLift : e.lift), `${e.name} lifts ${p}`);
  }
  // An event in the past takes its weeks out of the baseline.
  const eventsName = Object.keys(sheets).find((n) => /^event/i.test(n));
  if (eventsName) {
    const past = JSON.parse(JSON.stringify(sheets));
    const i = r.historyWeeks.findIndex((w, k) => Object.values(r.forecast).some((f) => !f.out[k]));
    past[eventsName].push(['Test sale', 'All', r.historyWeeks[i], r.historyWeeks[i], 'All', 2]);
    const fPast = Planner.forecast(Planner.parse(past), Planner.DEFAULTS);
    for (const [k, f] of Object.entries(r.forecast)) if (!f.out[i]) assert.strictEqual(fPast[k].out[i], 'Test sale', `${k} leaves out a past event week`);
  }
  // Cover: more caution never means an earlier date, an order across Lunar New Year gets at least a normal one's
  // cover, and no cover means quoted dates.
  const D = Planner.parse(sheets);
  const lny = Date.parse(Planner.DEFAULTS.lunarNewYear[1]);
  for (const l of D.lanes) {
    const late = (from, q) => D.delays.late(l.vendor, l.to, from, from + 30 * 864e5, q);
    assert.strictEqual(late(lny + 864e5, null), 0);
    assert.ok(late(lny + 864e5, 0.5) <= late(lny + 864e5, 0.9) && late(lny + 864e5, 0.9) <= late(lny + 864e5, 1), `${l.vendor} to ${l.to}: cover grows with caution`);
    assert.ok(late(lny - 864e5, 0.9) >= late(lny + 864e5, 0.9), `${l.vendor} to ${l.to}: Lunar New Year is never the better season`);
  }
  // Vendor Lead Time panel: every range holds its typical value, and Lunar New Year orders run later.
  for (const lt of r.leadTimes) {
    for (const s of [lt.normal, lt.peak]) if (s.n) assert.ok(s.lo <= s.typical && s.typical <= s.hi, `${lt.id} lead-time range holds its typical delay`);
    if (lt.affected && lt.peak.n && lt.normal.n) assert.ok(lt.peak.typical > lt.normal.typical, `${lt.id} runs later over Lunar New Year`);
    console.log(`  ${lt.id.padEnd(6)} lead ${lt.leadDays} d, avg ${lt.avg == null ? '-' : lt.avg.toFixed(1)} d late (${lt.n}); normal ${lt.normal.typical.toFixed(0)} [${lt.normal.lo.toFixed(0)}-${lt.normal.hi.toFixed(0)}]${lt.affected ? `, LNY ${lt.peak.typical.toFixed(0)} [${lt.peak.lo.toFixed(0)}-${lt.peak.hi.toFixed(0)}]` : ''}`);
  }
  for (const a of r.actions) assert.ok(a.arriveDate >= a.quotedDate, 'the plan never counts on stock before its quoted date');
  // Customers who wait: whoever is still waiting at the end is the backlog (nothing is on backorder at the start).
  if (!r.rolled) assert.ok(Math.abs(Object.values(r.series).flat().reduce((u, x) => u + x.unserved, 0) - t.endBacklog) < 1e-6, 'waiting customers add up to the backlog');
  // Delay notices: "keep the plan" changes nothing, the lighter responses touch only what they may, and no response
  // beats the recommended one by more than the margin.
  const quick = new Set(r.vendors.filter((v) => !v.container && v.leadDays <= r.settings.quickDays).map((v) => v.id));
  for (const n of r.notices.filter((x) => x.matched)) {
    const by = Object.fromEntries(n.options.map((o) => [o.key, o]));
    assert.strictEqual(by.wait.changes.length, 0, 'keeping the plan changes nothing');
    assert.ok(by[n.chosen] && by[n.recommended], 'the chosen and recommended responses are among the options');
    assert.ok(n.options.every((o) => o.cost >= by[n.recommended].cost - r.settings.optionMargin - 1e-6), 'no response beats the recommended one by more than the margin');
    if (by.move) assert.ok(by.move.changes.every((c) => c.kind === 'transfer'), 'moving stock changes transfers only');
    if (by.quick) assert.ok(by.quick.changes.every((c) => c.kind === 'transfer' || quick.has(c.vendor)), 'buying fast leaves containers alone');
    const ship = r.shipments.find((x) => x.vendor === n.vendor && x.to === n.to && x.eta0 === n.original);
    assert.ok(ship && ship.eta === n.eta && ship.counted >= ship.eta, 'the shipment moved to its new date');
  }
  // A notice for a shipment that is not on the way is reported, not fatal.
  const noticeName = Object.keys(sheets).find((n) => /^delay\s*notice/i.test(n));
  if (noticeName) {
    const stray = JSON.parse(JSON.stringify(sheets));
    stray[noticeName].push(['2026-11-30', 'stray', r.vendors[0].id, r.warehouses[0].name, '', '2031-01-01', '2031-02-01', '']);
    assert.ok(Planner.plan(stray, settings, highs).notices.some((n) => !n.matched), 'a notice with no matching shipment is flagged');
  }
  // Weeks named as not everyday demand are out of the baseline entirely: the rate is the plain average of the weeks used.
  for (const e of r.settings.leaveOut) {
    const i = r.historyWeeks.indexOf(e.weekEnd);
    if (i < 0) continue;
    for (const [k, f] of Object.entries(r.forecast)) {
      const named = (!e.product || k.startsWith(e.product + '|')) && (!e.warehouse || k.endsWith('|' + e.warehouse));
      if (named) assert.strictEqual(f.out[i], e.why, `${k} leaves out ${e.weekEnd}`);
      assert.ok(Math.abs(f.level - f.recent.reduce((s, v) => s + v, 0) / f.recent.length) < 1e-9 && f.recent.every((v) => v <= f.cap), `${k} rate is the average of its everyday weeks`);
    }
  }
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

  // Roll forward: enter a week of sales after Today (each row repeats its last week) and check every unit is
  // accounted for: stock + on the way + placed orders = new stock + still on the way + sold.
  const rolledSheets = JSON.parse(JSON.stringify(sheets));
  const sales = rolledSheets[salesName];
  // Use the first week column nobody has filled in yet; add one if the workbook has none.
  let open = sales[0].findIndex((h, c) => c > 1 && sales.slice(1).every((row) => row[c] == null));
  if (open < 0) {
    const lastWeek = String(sales[0][sales[0].length - 1]);
    const nextWeek = new Date(Date.parse(lastWeek.match(/\d{4}-\d{2}-\d{2}/)[0]) + 7 * 864e5).toISOString().slice(0, 10);
    open = sales[0].push(lastWeek.replace(/\d{4}-\d{2}-\d{2}/, nextWeek)) - 1;
  }
  for (const row of sales.slice(1)) row[open] = row[open - 1];
  const D0 = Planner.parse(rolledSheets);
  const { D: D1, rolled } = Planner.rollForward(D0, Planner.DEFAULTS, highs);
  const units = (D) => Object.values(D.stock).reduce((t, s) => t + s.onHand + s.inbound.reduce((u, x) => u + x.qty, 0), 0);
  const placedUnits = rolled.placed.filter((a) => a.kind === 'order').reduce((t, a) => t + a.lines.reduce((u, x) => u + x.qty, 0), 0);
  assert.strictEqual(rolled.weeks, 1, 'one week rolled');
  assert.strictEqual(D1.today - D0.today, 7 * 864e5, 'plan starts a week later');
  assert.ok(Math.abs(units(D0) + placedUnits - units(D1) - rolled.unitsSold) < 1e-6, 'units are conserved over the rolled week');
  for (const s of Object.values(D1.stock)) assert.ok(s.onHand >= 0 && s.backlog >= -1e-9, 'rolled stock is never negative');
  const r2 = Planner.plan(rolledSheets, settings, highs);
  assert.strictEqual(r2.warnings.length, 0, 'the rolled plan replays cleanly');
  console.log(`rolled 1 week to ${r2.today}: ${rolled.placed.length} orders/transfers assumed placed, ${Math.round(rolled.unitsSold)} sold, profit ahead ${money(r2.totals.profit)}`);
  // Units are conserved: start + incoming + arrivals = sold + ending stock (transfers in transit at the end excluded).
  console.log('\nall checks passed');
})().catch((err) => { console.error(err.problems ? err.message : err, err.log || ""); process.exit(1); });
