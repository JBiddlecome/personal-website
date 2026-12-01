// Buying planner engine. Runs unchanged in the browser (inside worker.js) and in Node (test.js).
//
//   workbook sheets -> parse() -> forecast() -> buildLp() -> HiGHS solver -> decode() -> simulate()
//
// The solver picks the plan. simulate() then replays that plan week by week with plain arithmetic, and every
// number shown on the page comes from that replay, so the result can be checked without trusting the solver.
//
// Round 2 adds three things, each read from its own sheet:
//   Events         -> forecast(): demand in an event week = clean baseline x the event's lift.
//   Delay history  -> delayModel(): how many weeks late each lane runs; the plan counts on stock that much later.
//   Delay notices  -> plan(): each notice moves a shipment, then the responses are costed and one is applied.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Planner = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DAY = 864e5;
  const DEFAULTS = {
    serviceZ: 1.65,        // safety buffer = z x weekly demand std dev x sqrt(weeks to the fastest resupply + 1)
    demandMult: 1,         // scales every forecast, for "what if demand is 20% higher" tests
    pbReadyDays: 0,        // days after the deposit before a pre-built container can be called off
    minFill: 0.98,         // "full container only": each container is loaded to at least this share of its cube
    transitDays: 0,        // ocean transit used for "70% when it ships"; 0 = use the pre-built lead time (45)
    forecastWeeks: 8,      // forecast = average of this many most recent clean weeks
    bufferPenalty: 0.10,   // cost of sitting one unit under the buffer for a week, as a share of unit margin
    tailWeeks: 26,         // weeks planned beyond the horizon so late orders still have demand to serve
    solverSeconds: 8,      // time limit for any single solver call
    skipWeeks: 6,          // when a container or minimum order is not worth committing to, rest that lane this long (see solve)
    // History weeks that were not everyday demand, so they are left out of the baseline. No product or warehouse = all.
    leaveOut: [
      { weekEnd: '2026-10-31', product: 'P1', warehouse: 'Mississauga', why: 'one-off bulk order' },
      { weekEnd: '2026-11-28', why: 'Black Friday' },
    ],
    // Cover for late shipments: the plan counts on each lane running as late as this share of its past shipments
    // did. null = as quoted, 0.5 = typical, 0.9 = nine in ten, 1 = the worst seen.
    coverQ: 0.9,
    minDelayRows: 3,       // a lane with fewer past shipments than this in a season borrows its origin's shipments to every warehouse
    lunarNewYear: ['2026-02-17', '2027-02-06', '2028-01-26', '2029-02-13'],
    quickDays: 30,         // "fast suppliers" in a delay response: no container, and a lead time of at most this
    optionMargin: 1500,    // a delay response that changes less of the plan wins unless a bigger one earns this much more ($); smaller gaps are inside the planner's precision
    draws: 200,            // random replays behind the "average" column of the cover table
  };
  const COVERS = [null, 0.5, 0.9, 1];

  const num = (v) => (typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/[,$\s]/g, '')));
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const mean = (a) => (a.length ? sum(a) / a.length : 0);
  function median(a) {
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
  }
  // Value at share u (0 to 1) of a sorted list, interpolating between neighbours.
  function quantile(sorted, u) {
    if (!sorted.length) return 0;
    const pos = Math.max(0, Math.min(1, u)) * (sorted.length - 1);
    const lo = Math.floor(pos);
    return sorted[lo] + (pos - lo) * (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]);
  }
  // A repeatable number from 0 to 1 for a piece of text (string hash), so random replays are the same every run.
  function unit(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    h ^= h >>> 16; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  function toDate(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return Date.UTC(v.getFullYear(), v.getMonth(), v.getDate());
    if (typeof v === 'number') return Date.UTC(1899, 11, 30) + Math.round(v) * DAY; // Excel date serial
    const m = String(v).match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return Date.UTC(+m[1], m[2] - 1, +m[3]);
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.floor(t / DAY) * DAY;
  }

  // ── Workbook -> { sheetName: rows[][] } ─────────────────────────────────────
  function readSheets(XLSX, bytes) {
    const wb = XLSX.read(bytes, { type: 'array' });
    const sheets = {};
    for (const name of wb.SheetNames) sheets[name] = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null });
    return sheets;
  }

  // ── Parse and validate the workbook ─────────────────────────────────────────
  function parse(sheets, S = DEFAULTS) {
    const problems = [];
    // optional: the three round 2 sheets, so a workbook without them still plans.
    const rows = (re, label, optional) => {
      const name = Object.keys(sheets).find((n) => re.test(n.trim()));
      if (!name) { if (!optional) problems.push(`The workbook has no "${label}" sheet.`); return []; }
      const filled = sheets[name].map((r, i) => ({ r, i })).filter(({ r }) => r && r.some((c) => c != null && c !== ''));
      if (!filled.length) return [];
      const keys = filled[0].r.map((h) => String(h == null ? '' : h).trim().toLowerCase());
      return filled.slice(1).map(({ r, i }) => {
        const o = { _at: `${name} row ${i + 1}`, _row: i };
        keys.forEach((k, j) => { if (k) o[k] = r[j] == null ? null : r[j]; });
        return o;
      });
    };
    const col = (row, re) => { const k = Object.keys(row).find((key) => key[0] !== '_' && re.test(key)); return k ? row[k] : null; };
    const text = (v) => String(v == null ? '' : v).trim();
    const need = (v, what, row) => {
      const n = num(v);
      if (!Number.isFinite(n) || n < 0) { problems.push(`${row._at}: ${what} must be a number of zero or more, but is "${v == null ? '' : v}".`); return 0; }
      return n;
    };

    const products = rows(/^product/i, 'Products').map((r) => ({
      id: text(col(r, /^product/)), desc: text(col(r, /desc/)),
      cost: need(col(r, /cost/), 'unit cost', r), cube: need(col(r, /cube/), 'cube', r),
      perPallet: Math.max(1, need(col(r, /pallet/), 'units per pallet', r)),
      priceCad: need(col(r, /price.*cad/), 'CAD price', r), priceUsd: need(col(r, /price.*usd/), 'USD price', r),
    })).filter((p) => p.id);
    const warehouses = rows(/^warehouse/i, 'Warehouses').map((r) => ({
      name: text(col(r, /^warehouse/)), currency: text(col(r, /currency/)).toUpperCase() || 'USD',
      cap: need(col(r, /space|cuft|capacity/), 'usable space', r),
    })).filter((w) => w.name);
    const findWh = (s) => warehouses.find((w) => text(s).toLowerCase().includes(w.name.toLowerCase()));
    const hasProduct = (id) => products.some((p) => p.id === id);

    // Assumptions: a label column and a value column; the value can be a number or a sentence with the number in it.
    const A = rows(/^assum/i, 'Assumptions');
    const a = (re) => { const r = A.find((x) => re.test(text(col(x, /assum/)).toLowerCase())); return r ? col(r, /value/) : null; };
    const pct = (v, fallback, re) => {
      if (typeof v === 'number') return v <= 1 ? v : v / 100;
      const m = text(v).match(re || /([\d.]+)\s*%/);
      return m ? m[1] / 100 : fallback;
    };
    const today = toDate(a(/today/));
    if (today == null) problems.push('Assumptions: "Today" must be a date like 2026-11-30.');
    const fxRaw = a(/exchange/);
    const fx = typeof fxRaw === 'number' ? fxRaw : num((text(fxRaw).match(/=\s*([\d.]+)/) || [])[1]);
    if (!(fx > 0)) problems.push('Assumptions: "Exchange rate" must read like "1 USD = 1.38 CAD".');
    const weeks = Math.round(num((text(a(/horizon/)).match(/\d+/) || [26])[0])) || 26;
    if (weeks < 4 || weeks > 52) problems.push('Assumptions: "Planning horizon" must be between 4 and 52 weeks.');

    const vendors = rows(/^vendor/i, 'Vendors').map((r) => {
      const min = text(col(r, /minimum/));
      const rule = text(col(r, /cost/));
      const origin = text(col(r, /origin/));
      const notes = text(col(r, /notes/));
      const cube = /container/i.test(min) ? num((min.match(/([\d,]+)\s*cu/i) || [])[1]) : 0;
      if (/container/i.test(min) && !(cube > 0)) problems.push(`${r._at}: a container minimum needs its size, like "2300 cu ft".`);
      const units = cube ? 0 : num((min.match(/([\d,]+)\s*units?/i) || [])[1]) || 0;
      const supplies = text(col(r, /supplies/)).split(/[;,]/).map((s) => s.trim()).filter(Boolean);
      for (const id of supplies) if (!hasProduct(id)) problems.push(`${r._at}: supplies "${id}", which is not on the Products sheet.`);
      return {
        id: text(col(r, /^vendor/)), origin, notes, rule, supplies,
        leadDays: need(col(r, /lead/), 'lead time', r), container: cube || 0, minUnits: units,
        mult: num((rule.match(/([\d.]+)\s*x/i) || [])[1]) || 1,
        prebuilt: /pre-?built/i.test(origin + ' ' + notes),
      };
    }).filter((v) => v.id);
    // "1.1x V4 price" means 1.1 times what V4 charges.
    for (const v of vendors) {
      const ref = vendors.find((o) => o !== v && new RegExp(`\\b${o.id}\\b`).test(v.rule));
      if (ref) v.mult *= ref.mult;
    }

    // Freight sheet -> supplier lanes (vendor -> warehouse) and transfer lanes (warehouse -> warehouse).
    const lanes = [];
    const transfers = [];
    const byLongestId = [...vendors].sort((x, y) => y.id.length - x.id.length);
    for (const r of rows(/^freight/i, 'Freight')) {
      const route = text(col(r, /route/));
      const [fromText, toText] = route.split(/\s+to\s+/i);
      if (!toText) { problems.push(`${r._at}: route "${route}" should read "origin to destination".`); continue; }
      const mode = text(col(r, /mode/));
      const cost = need(col(r, /cost/), 'freight cost', r);
      const per = /container/i.test(text(col(r, /^per/))) ? 'container' : /pallet/i.test(text(col(r, /^per/))) ? 'pallet' : /cu/i.test(text(col(r, /^per/))) ? 'cuft' : null;
      if (!per) { problems.push(`${r._at}: "per" must be container, pallet or cu ft.`); continue; }
      const days = Number.isFinite(num(col(r, /transit/))) ? num(col(r, /transit/)) : 0; // text such as "included in lead time" = 0 extra days
      const dests = /any warehouse/i.test(toText) ? warehouses : [findWh(toText)].filter(Boolean);
      if (!dests.length) { problems.push(`${r._at}: no warehouse named in "${toText}".`); continue; }
      const fromWh = warehouses.find((w) => fromText.toLowerCase().startsWith(w.name.toLowerCase()));
      if (fromWh) {
        if (per !== 'pallet') { problems.push(`${r._at}: transfers must be priced per pallet.`); continue; }
        for (const d of dests) transfers.push({ from: fromWh.name, to: d.name, days, perPallet: cost });
        continue;
      }
      const named = byLongestId.find((v) => new RegExp(`(^|[^\\w-])${v.id}([^\\w-]|$)`).test(`${fromText} | ${mode}`));
      const wantsContainer = per === 'container';
      const matched = named ? [named] : vendors.filter((v) => v.origin.toLowerCase().startsWith(fromText.toLowerCase()) && Boolean(v.container) === wantsContainer);
      if (!matched.length) { problems.push(`${r._at}: no vendor matches the origin "${fromText}".`); continue; }
      for (const v of matched) for (const d of dests) lanes.push({ vendor: v.id, to: d.name, extraDays: days, per, cost });
    }
    // "Free delivery to Mississauga" in a vendor's notes is a lane with no freight.
    for (const v of vendors) {
      const m = v.notes.match(/free delivery to ([^;.]+)/i);
      const d = m && findWh(m[1]);
      if (d && !lanes.some((l) => l.vendor === v.id && l.to === d.name)) lanes.push({ vendor: v.id, to: d.name, extraDays: 0, per: 'free', cost: 0 });
    }

    const stock = {};
    for (const r of rows(/^inventory/i, 'Inventory')) {
      const p = text(col(r, /^product/));
      const w = findWh(col(r, /^warehouse/));
      if (!hasProduct(p) || !w) { problems.push(`${r._at}: unknown product or warehouse ("${p}", "${text(col(r, /^warehouse/))}").`); continue; }
      const incoming = need(col(r, /incoming_qty|incoming qty/) || 0, 'incoming quantity', r);
      const eta = toDate(col(r, /eta/));
      if (incoming > 0 && eta == null) problems.push(`${r._at}: ${incoming} units incoming but no arrival date.`);
      // eta is the date quoted now and eta0 the date first quoted (a delay notice moves eta). The order date is
      // worked back from the vendor's lead time; it only decides which season's lateness applies.
      const from = text(col(r, /incoming_from|incoming from/));
      const v = byLongestId.find((x) => from.includes(x.id));
      stock[`${p}|${w.name}`] = { onHand: need(col(r, /on_hand|on hand/), 'on hand', r), backlog: 0, inbound: incoming > 0 ? [{ qty: incoming, eta, eta0: eta, from, vendor: v ? v.id : null, ordered: v ? eta - v.leadDays * DAY : eta }] : [] };
    }
    const history = {};
    const salesRows = [];
    for (const r of rows(/^sales/i, 'Sales history')) {
      const p = text(col(r, /^product/));
      const w = findWh(col(r, /^warehouse/));
      if (!hasProduct(p) || !w) { problems.push(`${r._at}: unknown product or warehouse ("${p}", "${text(col(r, /^warehouse/))}").`); continue; }
      const weeks = Object.keys(r).filter((k) => k[0] !== '_' && toDate(k) != null && /\d{4}-\d/.test(k))
        .map((k) => ({ weekEnd: toDate(k), raw: r[k] === '' ? null : r[k] }))
        .sort((x, y) => x.weekEnd - y.weekEnd);
      salesRows.push({ key: `${p}|${w.name}`, r, weeks });
    }
    // A week counts once any row has a number in it, and its blanks are 0. Blank weeks after that are not reported yet.
    const reported = Math.max(0, ...salesRows.map(({ weeks }) => { let n = weeks.length; while (n && weeks[n - 1].raw == null) n--; return n; }));
    for (const { key, r, weeks } of salesRows) history[key] = weeks.slice(0, reported).map((x) => ({ weekEnd: x.weekEnd, qty: need(x.raw == null ? 0 : x.raw, 'weekly sales', r) }));
    for (const p of products) for (const w of warehouses) {
      const key = `${p.id}|${w.name}`;
      if (!stock[key]) stock[key] = { onHand: 0, backlog: 0, inbound: [] };
      if (!history[key]) history[key] = [];
    }
    if (!products.length || !warehouses.length || !vendors.length) problems.push('The workbook needs at least one product, warehouse and vendor.');

    // Round 2 sheets. A row with no dates at all is a note under the table and is skipped.
    const date = (r, re) => toDate(col(r, re));
    const delays = [];
    for (const r of rows(/^delay\s*hist/i, 'Delay history', true)) {
      const ordered = date(r, /ordered|called/);
      const actual = date(r, /actual/);
      if (ordered == null && actual == null) continue;
      const lead = num(col(r, /lead/));
      const w = findWh(col(r, /^warehouse/));
      if (ordered == null || actual == null || !Number.isFinite(lead) || !w) { problems.push(`${r._at}: needs a warehouse, an order date, a quoted lead time and an actual arrival date.`); continue; }
      const vendor = text(col(r, /^vendor/));
      // The lane is the route's origin ("Vietnam", "China") and the warehouse, so vendors that ship the same way share a history.
      delays.push({ vendor, origin: text(col(r, /route/)).split(/\s+to\s+/i)[0] || vendor, warehouse: w.name, ordered, quoted: ordered + lead * DAY, late: (actual - ordered) / DAY - lead, note: text(col(r, /cause|note/)) });
    }
    const events = [];
    for (const r of rows(/^event/i, 'Events', true)) {
      const start = date(r, /^start/);
      const end = date(r, /^end/);
      if (start == null && end == null) continue;
      const lift = num(col(r, /^demand|^lift/));
      if (start == null || end == null || end < start || !(lift > 0)) { problems.push(`${r._at}: an event needs a start date, an end date on or after it, and a demand lift above 0.`); continue; }
      const where = text(col(r, /^warehouse/)).toLowerCase();
      const what = text(col(r, /^product/));
      const hotLift = num(col(r, /hot.*lift/));
      events.push({
        name: text(col(r, /^event/)), start, end, lift,
        warehouses: !where || where === 'all' ? null : warehouses.filter((w) => where.includes(w.name.toLowerCase())).map((w) => w.name),
        products: !what || /^all$/i.test(what) ? null : what.split(/[;,]/).map((s) => s.trim()).filter(Boolean),
        hot: hotLift > 0 ? text(col(r, /hot.*product/)) : '', hotLift: hotLift > 0 ? hotLift : 0,
      });
    }
    const notices = [];
    for (const r of rows(/^delay\s*notice/i, 'Delay notices', true)) {
      const original = date(r, /original/);
      const w = findWh(col(r, /^to$/));
      if (original == null && !w) continue;
      const v = vendors.find((x) => x.id === text(col(r, /^vendor/)));
      if (original == null || !w || !v) { problems.push(`${r._at}: a delay notice needs a vendor, a warehouse and the original arrival date.`); continue; }
      // newEta null = held with no date. response = the option a person picked on the page (blank = the recommended one).
      notices.push({ at: r._at, row: r._row, vendor: v.id, to: w.name, original, newEta: date(r, /^new/), note: text(col(r, /^note/)), response: text(col(r, /response/)).toLowerCase() });
    }

    if (problems.length) { const err = new Error(problems.join('\n')); err.problems = problems; throw err; }
    return {
      today, weeks, fx, products, warehouses, vendors, lanes, transfers, stock, history, events, notices,
      coverQ: S.coverQ, delays: delayModel(delays, S),
      waitPct: pct(a(/stockout/), 0.6, /([\d.]+)\s*%[^%]*?wait/i),
      holdPctMonth: pct(a(/holding/), 0.02), cashPctMonth: pct(a(/cost of cash/), 0.01), depositPct: pct(a(/deposit/), 0.3),
    };
  }

  // ── How late shipments run (Delay history sheet) ────────────────────────────
  // Lateness = actual arrival - (order date + quoted lead time), per lane (origin and warehouse) and season.
  // Two seasons. Every past shipment whose order-to-quoted-arrival window contained Lunar New Year ran weeks late,
  // from every origin with a row that blames it; those are the "peak" sample. Everything else is "normal".
  // A lane with too few shipments in a season borrows its origin's shipments to every warehouse.
  // The plan works in whole weeks, so lateness is rounded to the nearest week: up to 3 days late counts as on time.
  function delayModel(rows, S) {
    const lny = S.lunarNewYear.map(toDate);
    const affected = new Set(rows.filter((r) => /lunar new year/i.test(r.note)).map((r) => r.origin));
    const origin = (vendor) => (rows.find((r) => r.vendor === vendor) || {}).origin;
    const peak = (vendor, from, to) => affected.has(origin(vendor)) && lny.some((d) => d >= from && d <= to);
    const sample = (vendor, warehouse, isPeak) => {
      const all = rows.filter((r) => r.origin === origin(vendor) && peak(r.vendor, r.ordered, r.quoted) === isPeak);
      const own = all.filter((r) => r.warehouse === warehouse);
      const use = warehouse && own.length >= S.minDelayRows ? own : all; // no warehouse = the whole origin
      return { own: own.length, pooled: use !== own, days: use.map((r) => r.late).sort((a, b) => a - b) };
    };
    // Weeks late for a shipment at share q of its lane's history. q null = as quoted. q can be a function of the
    // lane (random replays: every shipment on a lane in one season runs equally late).
    const late = (vendor, warehouse, ordered, quoted, q) => {
      if (q == null || !origin(vendor)) return 0;
      const isPeak = peak(vendor, ordered, quoted);
      const u = typeof q === 'function' ? q(`${origin(vendor)}|${warehouse}|${isPeak}`) : q;
      return Math.max(0, Math.round(quantile(sample(vendor, warehouse, isPeak).days, u) / 7));
    };
    return { late, sample, origin, rows, affected: (vendor) => affected.has(origin(vendor)) };
  }
  // When stock on the way is counted on: the date quoted now, or the first quoted date plus its lane's cover if
  // that is later. (A delay notice's new date already includes the lateness, so cover is not added on top.)
  // fixed: a date being tested as given (a held shipment clearing sooner or later).
  const landed = (D, warehouse, x, q = D.coverQ) => (x.fixed ? x.eta : Math.max(x.eta, x.eta0 + 7 * DAY * D.delays.late(x.vendor, warehouse, x.ordered, x.eta0, q)));

  // ── Sales events (Events sheet) ─────────────────────────────────────────────
  // The lift on the clean baseline for one product at one warehouse over a span of days. A hot-buy product uses
  // its own lift instead of the event's. Events that overlap do not stack: the bigger lift applies.
  function liftAt(D, product, warehouse, from, to) {
    let best = null;
    for (const e of D.events) {
      if (e.start > to || e.end < from || (e.warehouses && !e.warehouses.includes(warehouse))) continue;
      if (e.hot !== product && e.products && !e.products.includes(product)) continue;
      const lift = e.hot === product ? e.hotLift : e.lift;
      if (!best || lift > best.lift) best = { lift, name: e.name };
    }
    return best || { lift: 1, name: '' };
  }
  // Forecast demand for one week: the baseline times that week's event lift.
  const need = (F, key, week) => F[key].weekly * (F[key].lifts[week - 1] || 1);

  // ── Forecast ────────────────────────────────────────────────────────────────
  // Deliberately simple: a few months of history cannot support seasonality, so the baseline is a flat weekly rate.
  // Every week that is not everyday demand comes out of the baseline entirely (it is not capped):
  //   1. Weeks someone has named as a one-off (S.leaveOut) and weeks an event on the Events sheet touched
  //      (`known`: one reason per week, or null).
  //   2. Zero-sales weeks at the end of the history while nothing is on hand: a stockout, not zero demand.
  //   3. Spike weeks nobody named: above median + 3 robust deviations of the weeks left.
  // Rate = average of the most recent weeks that remain. Spread = their standard deviation (never below sqrt(rate)).
  function forecastOne(values, onHand, recentWeeks, known = []) {
    const out = values.map((_, i) => known[i] || null); // why each week is left out; null = used
    const kept = () => values.filter((_, i) => !out[i]);
    let censored = 0;
    if (onHand <= 0) while (censored < values.length && values[values.length - 1 - censored] === 0) censored++;
    if (median(values.filter((_, i) => !out[i] && i < values.length - censored)) < 2) censored = 0; // slow sellers have honest zero weeks
    for (let i = values.length - censored; i < values.length; i++) out[i] = out[i] || 'no stock';
    const med = median(kept());
    const cap = med + 3 * Math.max(1.4826 * median(kept().map((v) => Math.abs(v - med))), Math.sqrt(med), 1);
    let spikes = 0;
    values.forEach((v, i) => { if (!out[i] && v > cap) { out[i] = 'unexplained spike'; spikes++; } });
    const clean = kept();
    const recent = clean.slice(-recentWeeks);
    const level = mean(recent);
    const sd = recent.length > 1 ? Math.sqrt(sum(recent.map((v) => (v - level) ** 2)) / (recent.length - 1)) : 0;
    // Straight-line slope over the clean weeks, reported as a flag only; the forecast itself stays flat.
    const n = clean.length;
    const xbar = (n - 1) / 2;
    const slope = n > 2 ? sum(clean.map((v, i) => (i - xbar) * (v - mean(clean)))) / sum(clean.map((_, i) => (i - xbar) ** 2)) : 0;
    return {
      level, sigma: Math.max(sd, Math.sqrt(level)), cap, out, recent,
      censoredWeeks: censored, spikeWeeks: spikes,
      trendPctPerWeek: level > 0 ? slope / level : 0,
    };
  }

  function forecast(D, S) {
    const out = {};
    for (const key of Object.keys(D.history)) {
      const [p, w] = key.split('|');
      // Sales weeks end on Saturday, so a history week is the seven days up to its date.
      const known = D.history[key].map((h) => ((S.leaveOut || []).find((e) => e.weekEnd === iso(h.weekEnd) && (!e.product || e.product === p) && (!e.warehouse || e.warehouse === w)) || {}).why
        || liftAt(D, p, w, h.weekEnd - 6 * DAY, h.weekEnd).name);
      const f = forecastOne(D.history[key].map((h) => h.qty), D.stock[key].onHand, S.forecastWeeks, known);
      f.weekly = f.level * S.demandMult;
      f.sigma *= S.demandMult;
      // Upcoming events sit on top of the baseline: one lift per planning week (Monday to Sunday), for every week an event touches.
      const upcoming = Array.from({ length: D.weeks + S.tailWeeks }, (_, i) => liftAt(D, p, w, weekStart(D, i + 1), weekStart(D, i + 1) + 6 * DAY));
      f.lifts = upcoming.map((e) => e.lift);
      f.liftWhy = upcoming.map((e) => e.name);
      out[key] = f;
    }
    return out;
  }

  // ── Shared timing and cost rules (used by the solver model and by the replay) ──
  // Goods that land on day d can be sold from the first week that starts on or after d.
  const availWeek = (days) => Math.max(1, Math.floor(days / 7) + (days % 7 === 0 ? 1 : 2));
  const weekStart = (D, week) => D.today + (week - 1) * 7 * DAY;

  function supplyLanes(D, S) {
    const pb = D.vendors.find((v) => v.prebuilt);
    const transit = S.transitDays || (pb ? pb.leadDays : 45);
    return D.lanes.map((l, index) => {
      const v = D.vendors.find((x) => x.id === l.vendor);
      const leadDays = v.leadDays + l.extraDays + (v.prebuilt ? S.pbReadyDays : 0);
      const products = D.products.filter((p) => v.supplies.includes(p.id));
      // Whole units only: a 2,300 cu ft container holds 191 twelve-foot units = 2,292 cu ft.
      // shortcut: exact when every cube is a multiple of the smallest one (true here); otherwise slightly generous.
      const minCube = Math.min(...products.map((p) => p.cube));
      const effCube = v.container ? Math.floor(v.container / minCube) * minCube : 0;
      // Cover: weeks the plan counts on an order placed in week s landing after its quoted date (index 0 unused).
      const late = [0];
      for (let s = 1; s <= D.weeks + S.tailWeeks; s++) late.push(D.delays.late(v.id, l.to, weekStart(D, s), weekStart(D, s) + leadDays * DAY, D.coverQ));
      const quotedWeeks = Math.ceil(leadDays / 7);
      // Cost of cash: the deposit is out from order to arrival, the balance from shipping to arrival. Late weeks add to both.
      const cash = (extraDays) => (v.container ? (D.cashPctMonth / 30) * (D.depositPct * (leadDays + extraDays) + (1 - D.depositPct) * (Math.min(transit, leadDays) + extraDays)) : 0);
      return {
        index, vendor: v, to: l.to, per: l.per, cost: l.cost, leadDays, leadWeeks: quotedWeeks, quotedWeeks, late, products,
        weeksAt: (s) => quotedWeeks + late[s], cashAt: (s) => cash(7 * late[s]),
        container: v.container, effCube, minLoad: v.container ? Math.min(S.minFill * v.container, effCube) : 0, minUnits: v.minUnits, cashShare: cash(0), shipLagDays: v.container ? Math.max(0, leadDays - transit) : 0,
        unitCost: (p) => p.cost * v.mult,
        unitFreight: (p) => (l.per === 'pallet' ? l.cost / p.perPallet : l.per === 'cuft' ? l.cost * p.cube : 0),
      };
    }).filter((l) => l.products.length);
  }
  const priceUsd = (D, p, w) => (w.currency === 'CAD' ? p.priceCad / D.fx : p.priceUsd);

  // Safety buffer per product and warehouse.
  function buffers(D, F, S, lanes) {
    const out = {};
    for (const p of D.products) for (const w of D.warehouses) {
      const leads = lanes.filter((l) => l.to === w.name && l.products.includes(p)).map((l) => l.weeksAt(1));
      const fastest = leads.length ? Math.min(...leads) : 4;
      out[`${p.id}|${w.name}`] = { units: S.serviceZ * F[`${p.id}|${w.name}`].sigma * Math.sqrt(fastest + 1), fastestWeeks: fastest };
    }
    return out;
  }

  // ── The optimisation model (mixed-integer linear program, CPLEX LP text) ────
  // Decisions per week: units ordered on each supplier lane, containers per lane (whole numbers), units transferred,
  // units sold from stock, backorders shipped. Objective: revenue minus goods, freight, holding, cost of cash and
  // a charge for sitting under the safety buffer. Stock left at the very end is valued at cost, so the model
  // neither dumps nor hoards it.
  // lock = { actions, products, lanes(lane), until }: used to cost a delay response that changes only part of the
  // plan in lock.actions. Only the late shipment's products may change, only in orders placed up to week `until`
  // (nothing ordered after the late stock lands can make up for it), and only on supplier lanes that lock.lanes
  // allows. Every other order line stays exactly as it was. Transfers of those products are free up to `until`;
  // every other transfer can shrink but not grow (a kept transfer could ask for stock the response has used).
  function buildLp(D, F, S, lock) {
    const R = D.weeks;
    const H = R + S.tailWeeks;
    const lanes = supplyLanes(D, S);
    const buf = buffers(D, F, S, lanes);
    const open = (p, s) => !lock || (s <= lock.until && lock.products.includes(p.id)); // may this product's flows in week s change?
    const frozen = (l, s) => Boolean(lock) && !(lock.lanes(l) && l.products.some((p) => open(p, s))); // nothing on this lane may change in week s
    const kept = lock ? lock.actions.filter((a) => a.kind === 'order' && frozen(a.lane, a.week)) : [];
    const was = {}; // what the plan before ordered or moved: lane or transfer | product | week -> units
    for (const a of lock ? lock.actions : []) for (const x of a.lines) was[`${a.kind === 'order' ? a.lane.index : `${a.from}>${a.to}`}|${x.product}|${a.week}`] = x.qty;
    const cubeOf = Object.fromEntries(D.products.map((p) => [p.id, p.cube]));
    // Stock may land on its quoted date, before the plan counts on it. Space is kept for it from then on.
    const early = {};
    const hold = (w, t) => (early[`${w}|${t}`] = early[`${w}|${t}`] || { terms: [], cube: 0 });
    const fixedIn = {}; // product|warehouse|week -> units landing from kept orders
    for (const a of kept) for (const x of a.lines) {
      fixedIn[`${x.product}|${a.to}|${a.money.availWeek}`] = (fixedIn[`${x.product}|${a.to}|${a.money.availWeek}`] || 0) + x.qty;
      for (let t = a.week + a.lane.quotedWeeks; t < a.money.availWeek; t++) hold(a.to, t).cube += x.qty * cubeOf[x.product];
    }
    const inWeek = (date) => availWeek((date - D.today) / DAY);
    for (const [key, st] of Object.entries(D.stock)) for (const x of st.inbound) {
      const [p, w] = key.split('|');
      for (let t = inWeek(x.eta); t < inWeek(landed(D, w, x)); t++) hold(w, t).cube += x.qty * cubeOf[p];
    }
    const holdWeek = D.holdPctMonth * 12 / 52;
    const obj = [];
    const cons = [];
    const bounds = [];
    const ints = []; // whole-number decisions inside the horizon: { name, week }
    // Whole loads: LTL is priced per pallet so it ships in full pallets; everything else ships in whole units.
    // A transfer (lane, max pallets) is a lump like a container: solve picks a whole pallet now or rests the lane.
    const wholeLoads = (q, size, s, tag, roundUp, transfer) => {
      if (s > R) return;
      ints.push(transfer ? { name: `P${tag}`, week: s, kind: 'transfer', ...transfer } : { name: `P${tag}`, week: s, kind: 'pallet', roundUp });
      con([[1, q], [-size, `P${tag}`]], '=', 0);
    };
    const fmt = (n) => String(+n.toFixed(6));
    const line = (terms) => {
      let s = '';
      let k = 0;
      for (const [c, v] of terms) {
        if (Math.abs(c) < 1e-9) continue;
        s += `${c < 0 ? ' -' : ' +'} ${fmt(Math.abs(c))} ${v}`;
        if (++k % 6 === 0) s += '\n';
      }
      return s;
    };
    const con = (terms, op, rhs) => cons.push(`${line(terms)} ${op} ${fmt(rhs)}`);

    // Flows in and out of each product/warehouse/week, filled in as the order and transfer variables are created.
    const flow = {};
    const flowAt = (p, w, t) => (flow[`${p}|${w}|${t}`] = flow[`${p}|${w}|${t}`] || []);
    const pi = (p) => D.products.indexOf(p);

    const horizonDemand = (key) => sum(F[key].lifts.map((x) => x * F[key].weekly));
    for (const l of lanes) {
      for (let s = 1; s <= H; s++) {
        const lands = s + l.weeksAt(s);
        if (lands > H || (s <= R && frozen(l, s))) continue;
        const q = l.products.map((p) => [p, `Q_${l.index}_${pi(p)}_${s}`]);
        for (const [p, name] of q) {
          if (s <= R && !open(p, s)) bounds.push(` ${name} = ${was[`${l.index}|${p.id}|${s}`] || 0}`); // a line the response may not touch
          flowAt(p.id, l.to, lands).push([-1, name]);
          for (let t = s + l.quotedWeeks; t < lands; t++) hold(l.to, t).terms.push([p.cube, name]);
          obj.push([-(l.unitCost(p) * (1 + l.cashAt(s)) + l.unitFreight(p)), name]);
          if (!l.container) wholeLoads(name, l.per === 'pallet' ? p.perPallet : 1, s, name.slice(1), true);
        }
        if (l.container) {
          const n = `N_${l.index}_${s}`;
          if (s <= R) ints.push({ name: n, week: s, kind: 'container', lane: l.index }); // whole containers inside the horizon; beyond it the count may be fractional
          obj.push([-l.cost, n]);
          con([...q.map(([p, name]) => [p.cube, name]), [-l.effCube, n]], '<=', 0);
          con([...q.map(([p, name]) => [p.cube, name]), [-l.minLoad, n]], '>=', 0);
          for (const [p, name] of q) con([[1, name], [-Math.floor(l.container / p.cube), n]], '<=', 0);
        } else if (l.minUnits && s <= R) {
          const y = `Y_${l.index}_${s}`; // 1 if an order is placed this week
          ints.push({ name: y, week: s, kind: 'flag', lane: l.index, min: l.minUnits, units: q.map(([, name]) => name) });
          bounds.push(` ${y} <= 1`);
          const most = sum(l.products.map((p) => sum(D.warehouses.map((w) => horizonDemand(`${p.id}|${w.name}`))))) + l.minUnits;
          con([...q.map(([, name]) => [1, name]), [-l.minUnits, y]], '>=', 0);
          con([...q.map(([, name]) => [1, name]), [-most, y]], '<=', 0);
        }
      }
    }
    D.transfers.forEach((k, ki) => {
      const weeks = Math.max(1, Math.ceil(k.days / 7));
      for (const p of D.products) for (let s = 1; s + weeks <= H; s++) {
        const x = `X_${ki}_${pi(p)}_${s}`;
        flowAt(p.id, k.from, s).push([1, x]);
        flowAt(p.id, k.to, s + weeks).push([-1, x]);
        obj.push([-k.perPallet / p.perPallet, x]);
        const max = s <= R && !open(p, s) ? Math.ceil((was[`${k.from}>${k.to}|${p.id}|${s}`] || 0) / p.perPallet) : Infinity;
        wholeLoads(x, p.perPallet, s, x, false, { lane: `T${ki}_${pi(p)}`, max });
        if (max < Infinity) bounds.push(` P${x} <= ${max}`);
      }
    });

    D.warehouses.forEach((w, wi) => {
      const price = (p) => priceUsd(D, p, w);
      for (let t = 1; t <= H; t++) {
        const used = [];
        for (const p of D.products) {
          const key = `${p.id}|${w.name}`;
          const id = `${pi(p)}_${wi}`;
          const st = D.stock[key];
          const demand = need(F, key, t);
          const arriving = sum(st.inbound.filter((x) => inWeek(landed(D, w.name, x)) === t).map((x) => x.qty)) + (fixedIn[`${key}|${t}`] || 0);
          const I = `I_${id}_${t}`, Fv = `F_${id}_${t}`, G = `G_${id}_${t}`, B = `B_${id}_${t}`, Sv = `S_${id}_${t}`;
          // stock: end = start + arrivals - transfers out - sold from stock - backorders shipped
          con([[1, I], ...(t > 1 ? [[-1, `I_${id}_${t - 1}`]] : []), ...flowAt(p.id, w.name, t), [1, Fv], [1, G]], '=', arriving + (t === 1 ? st.onHand : 0));
          // backorders: the share of unmet demand that waits, less what has been shipped
          con([[1, B], ...(t > 1 ? [[-1, `B_${id}_${t - 1}`]] : []), [D.waitPct, Fv], [1, G]], '=', D.waitPct * demand + (t === 1 ? st.backlog : 0));
          con([[1, Sv], [1, I]], '>=', buf[key].units * (F[key].lifts[t] || 1)); // stock at a week's end protects the next week, so it scales with that week's lift
          bounds.push(` ${Fv} <= ${fmt(demand)}`);
          obj.push([price(p), Fv], [price(p), G], [-holdWeek * p.cost, I], [-S.bufferPenalty * Math.max(price(p) - p.cost, 0), Sv]);
          if (t === H) obj.push([p.cost, I]);
          used.push([p.cube, I], [p.cube, Fv], [p.cube, G]); // stock just after arrivals, before the week's sales
        }
        // Space is a soft limit at $100 per cu ft-week so a bad starting position still gets a plan (and a warning).
        con([...used, ...hold(w.name, t).terms, [-1, `O_${wi}_${t}`]], '<=', w.cap - hold(w.name, t).cube);
        obj.push([-100, `O_${wi}_${t}`]);
      }
    });

    const lp = `Maximize\n obj:${line(obj)}\nSubject To\n${cons.join('\n')}\nBounds\n${bounds.join('\n')}\nEnd\n`;
    return { lp, ints, lanes, buf, R, H, frozen, kept };
  }

  // ── Solve ───────────────────────────────────────────────────────────────────
  // Whole containers, order minimums and whole pallets make this a mixed-integer problem. An exact search takes a
  // single-threaded browser solver over 20 seconds, because moving a container a week either way barely changes
  // profit and the search has to rule every such variant out. The fractional version of the model, though, solves
  // in a few milliseconds. So the plan is built the way a buyer would build it, one week at a time:
  //   1. Solve with everything fractional. This is also an upper bound on profit that no real plan can beat.
  //   2. In the current week, find each lane that wants part of a container, part of a transfer pallet, or less
  //      than its order minimum. Solve twice: once committed to one more whole lump now, once with that lane left
  //      alone for the next few weeks. Keep whichever earns more over the whole horizon. (Rounding a transfer to
  //      the nearest pallet instead let a slow warehouse go empty for months: it only ever wanted a sliver a week.)
  //   3. Round the week's supplier LTL loads up to whole pallets, lock the week, move on.
  // test.js prints how far the finished plan sits under the bound from step 1.
  function solve(highs, M, S, use) {
    const model = highs.createModel({ format: 'lp', data: M.lp });
    try {
      model.options.set({ output_flag: false, time_limit: S.solverSeconds });
      let solves = 0;
      const run = () => {
        model.run();
        solves++;
        if (model.info.get('primal_solution_status') !== 2) return null;
        return { values: model.getSolution().colValue, objective: model.getObjectiveValue() };
      };
      const cols = {};
      const col = (name) => (name in cols ? cols[name] : (cols[name] = model.getColByName(name)));
      const fix = (name, lo, hi) => model.changeColBounds(col(name), lo, hi === undefined ? lo : hi);
      let now = run();
      if (!now) throw new Error('The solver could not produce a plan from these inputs.');
      const bound = now.objective;
      const val = (name) => now.values[col(name)];
      const lumps = M.ints.filter((v) => v.kind !== 'pallet');
      const sameLane = (v, from, to) => lumps.filter((x) => x.kind === v.kind && x.lane === v.lane && x.week >= from && x.week < to);
      // How much of a whole lump the current solution wants: a fraction of a container, or of a minimum order.
      const want = (v) => (v.kind !== 'flag' ? val(v.name) : v.units.reduce((t, q) => t + val(q), 0) / v.min);

      for (let week = 1; week <= M.R; week++) {
        const here = M.ints.filter((v) => v.week === week);
        for (;;) {
          const open = here.filter((v) => v.kind !== 'pallet' && !v.done && want(v) % 1 > 0.01 && want(v) % 1 < 0.999 && (v.kind !== 'flag' || want(v) < 1));
          if (!open.length) break;
          const pick = open.reduce((m, v) => (want(v) % 1 > want(m) % 1 ? v : m));
          pick.done = true;
          const down = pick.kind !== 'flag' ? Math.floor(want(pick)) : 0;
          fix(pick.name, down + 1);
          const committed = run();
          // The alternative: no (extra) lump now. With none at all, the lane also rests for the next few weeks,
          // otherwise "skip" would always look free: the later weeks are still fractional and pay for no lumps.
          const rest = down ? [pick] : sameLane(pick, week, week + S.skipWeeks);
          for (const v of rest) fix(v.name, down);
          const skipped = run();
          if (skipped && (!committed || skipped.objective > committed.objective)) {
            for (const v of rest) v.done = true;
            now = skipped;
          } else {
            for (const v of rest) if (v !== pick) fix(v.name, 0, v.kind === 'flag' ? 1 : v.kind === 'transfer' ? v.max : Infinity);
            fix(pick.name, down + 1);
            now = committed;
          }
        }
        for (const v of here) {
          if (v.kind === 'container') fix(v.name, Math.round(val(v.name)));
          if (v.kind === 'flag') fix(v.name, want(v) > 0.5 ? 1 : 0);
        }
        now = run() || now;
        // Pallets from a supplier round up: the spare units are simply used a week later, while rounding down loses
        // sales. Transfers round to the nearest pallet, so a small top-up does not pay for a mostly empty one.
        const pallets = here.filter((v) => v.kind === 'pallet' || v.kind === 'transfer'); // transfers are whole by now, bar float noise
        for (const v of pallets) fix(v.name, v.roundUp ? Math.ceil(val(v.name) - 0.01) : Math.round(val(v.name)));
        let next = run();
        if (!next) { // a rounded-up transfer asked for stock that is not there: round transfers down instead
          for (const v of pallets) if (!v.roundUp) fix(v.name, Math.floor(val(v.name) + 1e-6));
          next = run();
        }
        if (!next) throw new Error('The solver could not produce a plan from these inputs.');
        now = next;
      }
      return use((name) => now.values[col(name)] || 0, { solves, objective: now.objective, bound }); // read before the model is released
    } finally {
      model.dispose();
    }
  }

  // ── Solver output -> list of actions inside the planning horizon ────────────
  function decode(D, M, value) {
    const actions = [];
    const pi = (p) => D.products.indexOf(p);
    for (const l of M.lanes) {
      for (let s = 1; s <= M.R; s++) {
        if (s + l.weeksAt(s) > M.H || M.frozen(l, s)) continue; // kept orders are in M.kept
        const raw = l.products.map((p) => value(`Q_${l.index}_${pi(p)}_${s}`));
        let qty;
        let containers = 0;
        if (l.container) {
          containers = Math.round(value(`N_${l.index}_${s}`));
          if (!containers) continue;
          // The solver works in fractions of a unit: round down, then top up to the load it planned (never past it,
          // so the warehouse space it checked still holds).
          qty = raw.map(Math.floor);
          const planned = Math.min(containers * l.effCube, sum(raw.map((r, i) => r * l.products[i].cube)) + 1e-6);
          const room = () => planned - sum(qty.map((q, i) => q * l.products[i].cube));
          const order = raw.map((r, i) => i).sort((x, y) => (raw[y] % 1) - (raw[x] % 1));
          for (let more = true; more;) {
            more = false;
            for (const i of order) if (l.products[i].cube <= room() && qty[i] < Math.floor(l.container / l.products[i].cube) * containers) { qty[i]++; more = true; break; }
          }
          // Rounding down can leave the load a unit under the minimum fill: add one more unit until it is met.
          for (let more = true; more && planned - room() < containers * l.minLoad - 1e-6;) {
            more = false;
            for (const i of order) if (planned - room() + l.products[i].cube <= containers * l.effCube && qty[i] < Math.floor(l.container / l.products[i].cube) * containers) { qty[i]++; more = true; break; }
          }
        } else {
          qty = raw.map(Math.round); // already whole: the solver fixed these as whole pallets or units
        }
        if (sum(qty) <= 0) continue;
        actions.push({
          kind: 'order', vendor: l.vendor.id, origin: l.vendor.origin, from: l.vendor.id, to: l.to, week: s,
          lane: l, containers, lines: l.products.map((p, i) => ({ product: p.id, qty: qty[i] })).filter((x) => x.qty > 0),
        });
      }
    }
    D.transfers.forEach((k, ki) => {
      const weeks = Math.max(1, Math.ceil(k.days / 7));
      for (let s = 1; s <= M.R && s + weeks <= M.H; s++) {
        const lines = D.products.map((p) => ({ product: p.id, qty: Math.round(value(`X_${ki}_${pi(p)}_${s}`)) })).filter((x) => x.qty > 0);
        if (lines.length) actions.push({ kind: 'transfer', vendor: 'Transfer', origin: k.from, from: k.from, to: k.to, week: s, transfer: k, containers: 0, lines });
      }
    });
    return actions.sort((x, y) => x.week - y.week || x.to.localeCompare(y.to));
  }

  // Dates and money for one action, by the workbook's rules.
  function price(D, a) {
    const prod = (id) => D.products.find((p) => p.id === id);
    const orderDate = weekStart(D, a.week);
    if (a.kind === 'transfer') {
      const pallets = sum(a.lines.map((x) => Math.ceil(x.qty / prod(x.product).perPallet)));
      return {
        orderDate, shipDate: orderDate, quotedDate: orderDate + a.transfer.days * DAY, arriveDate: orderDate + a.transfer.days * DAY, availWeek: a.week + Math.max(1, Math.ceil(a.transfer.days / 7)),
        goods: 0, premium: 0, freight: pallets * a.transfer.perPallet, cashCost: 0, deposit: 0, pallets,
        cube: sum(a.lines.map((x) => x.qty * prod(x.product).cube)),
      };
    }
    const l = a.lane;
    const goods = sum(a.lines.map((x) => x.qty * l.unitCost(prod(x.product))));
    const base = sum(a.lines.map((x) => x.qty * prod(x.product).cost));
    const cube = sum(a.lines.map((x) => x.qty * prod(x.product).cube));
    const pallets = l.per === 'pallet' ? sum(a.lines.map((x) => Math.ceil(x.qty / prod(x.product).perPallet))) : 0;
    const freight = l.per === 'container' ? a.containers * l.cost : l.per === 'pallet' ? pallets * l.cost : l.per === 'cuft' ? cube * l.cost : 0;
    // quotedDate is what the supplier promises; arriveDate and availWeek are what the plan counts on (quoted + cover).
    const quotedDate = orderDate + l.leadDays * DAY;
    return {
      orderDate, shipDate: orderDate + l.shipLagDays * DAY, quotedDate, arriveDate: quotedDate + 7 * l.late[a.week] * DAY, availWeek: a.week + l.weeksAt(a.week),
      goods, premium: goods - base, freight, cashCost: goods * l.cashAt(a.week), deposit: l.container ? goods * D.depositPct : 0, pallets, cube,
    };
  }

  // ── Replay: run the plan forward one week at a time with plain arithmetic ───
  // opts.weeks: replay only this many weeks. opts.demand(key, week): sales to use instead of the forecast.
  // opts.q: how late shipments run in this replay (see delayModel). Left out = as late as the plan counts on.
  function simulate(D, F, actions, opts = {}) {
    const R = opts.weeks || D.weeks;
    const demandAt = opts.demand || ((key, t) => need(F, key, t));
    const q = 'q' in opts ? opts.q : D.coverQ;
    const holdWeek = D.holdPctMonth * 12 / 52;
    const keys = [];
    for (const p of D.products) for (const w of D.warehouses) keys.push({ key: `${p.id}|${w.name}`, p, w });
    const state = {};
    const series = {};
    for (const { key } of keys) {
      const b = D.stock[key].backlog;
      // queue: backorders, oldest first, so the replay can say how long each week's waiting customers waited.
      state[key] = { stock: D.stock[key].onHand, backlog: b, queue: b > 0 ? [{ week: 0, qty: b }] : [] };
      series[key] = [];
    }
    const space = Object.fromEntries(D.warehouses.map((w) => [w.name, []]));
    const arrivals = {}; // week -> [{key, qty}]
    const pending = []; // every shipment as stock on the way, so a short replay can hand on what has not landed yet
    const land = (week, key, x) => { (arrivals[week] = arrivals[week] || []).push({ key, qty: x.qty }); pending.push({ ...x, week, key }); };
    for (const { key, w } of keys) for (const x of D.stock[key].inbound) land(availWeek((landed(D, w.name, x, q) - D.today) / DAY), key, x);
    // The week each order lands in this replay: its quoted week plus its lane's lateness.
    const lands = new Map(actions.map((a) => [a, a.kind === 'transfer' || !('q' in opts) ? a.money.availWeek
      : a.week + a.lane.quotedWeeks + D.delays.late(a.vendor, a.to, a.money.orderDate, a.money.quotedDate, q)]));
    for (const a of actions) {
      if (a.kind !== 'order') continue;
      for (const x of a.lines) land(lands.get(a), `${x.product}|${a.to}`, { qty: x.qty, eta: a.money.quotedDate, eta0: a.money.quotedDate, from: a.vendor, vendor: a.vendor, ordered: a.money.orderDate });
    }

    const T = { revenue: 0, cogs: 0, freight: 0, premium: 0, holding: 0, cashCost: 0, unitsSold: 0, unitsLost: 0, lostMargin: 0, unitsWaited: 0, demand: 0 };
    const warnings = [];
    for (let t = 1; t <= R; t++) {
      const arrived = {};
      for (const x of arrivals[t] || []) { state[x.key].stock += x.qty; arrived[x.key] = (arrived[x.key] || 0) + x.qty; }
      for (const a of actions) {
        if (a.kind !== 'transfer' || a.week !== t) continue;
        for (const x of a.lines) {
          const from = state[`${x.product}|${a.from}`];
          if (x.qty > from.stock + 1e-6) warnings.push(`Week ${t}: transfer of ${x.qty} ${x.product} from ${a.from} is short; only ${Math.floor(from.stock)} on hand.`);
          const moved = Math.min(x.qty, Math.floor(from.stock));
          from.stock -= moved;
          land(a.money.availWeek, `${x.product}|${a.to}`, { qty: moved, eta: a.money.arriveDate, eta0: a.money.arriveDate, from: `Transfer from ${a.from}`, vendor: null, ordered: a.money.orderDate });
        }
      }
      // shortcut: cost of cash is booked as planned even when a replay lands an order later; add the extra days if replays ever drive a decision on their own.
      for (const a of actions) if (lands.get(a) === t) { T.freight += a.money.freight; T.premium += a.money.premium; T.cashCost += a.money.cashCost; }
      for (const w of D.warehouses) {
        const used = sum(D.products.map((p) => state[`${p.id}|${w.name}`].stock * p.cube));
        space[w.name].push(used);
        if (used > w.cap + 1e-6) warnings.push(`Week ${t}: ${w.name} needs ${Math.round(used)} cu ft but has ${w.cap}.`);
      }
      for (const { key, p, w } of keys) {
        const s = state[key];
        const demand = demandAt(key, t);
        const start = s.stock;
        const backShipped = Math.min(s.stock, s.backlog);
        const filled = Math.min(s.stock - backShipped, demand);
        const unmet = demand - filled;
        const lost = unmet * (1 - D.waitPct);
        const waited = unmet * D.waitPct;
        s.stock -= backShipped + filled;
        s.backlog += waited - backShipped;
        const usd = priceUsd(D, p, w);
        T.revenue += usd * (backShipped + filled);
        T.cogs += p.cost * (backShipped + filled);
        T.holding += holdWeek * p.cost * s.stock;
        T.unitsSold += backShipped + filled;
        T.unitsLost += lost;
        T.lostMargin += lost * (usd - p.cost);
        T.unitsWaited += waited;
        T.demand += demand;
        // waitWeeks, waitMax and unserved describe the customers who started waiting in this week; filled in as they are served.
        series[key].push({ week: t, start, arrived: arrived[key] || 0, demand, sold: backShipped + filled, unmet, lost, waited, waitWeeks: 0, waitMax: 0, unserved: 0, backlog: s.backlog, end: s.stock });
        for (let left = backShipped; left > 1e-9 && s.queue.length;) {
          const o = s.queue[0];
          const take = Math.min(o.qty, left);
          o.qty -= take;
          left -= take;
          if (o.week) { const placed = series[key][o.week - 1]; placed.waitWeeks += take * (t - o.week); placed.waitMax = Math.max(placed.waitMax, t - o.week); }
          if (o.qty <= 1e-9) s.queue.shift();
        }
        if (waited > 1e-9) s.queue.push({ week: t, qty: waited });
      }
    }
    // Customers still waiting when the replay ends.
    for (const { key } of keys) for (const o of state[key].queue) {
      if (!o.week) continue;
      const placed = series[key][o.week - 1];
      placed.unserved += o.qty;
      placed.waitWeeks += o.qty * (R - o.week);
      placed.waitMax = Math.max(placed.waitMax, R - o.week);
    }
    T.profit = T.revenue - T.cogs - T.freight - T.premium - T.holding - T.cashCost;
    T.endBacklog = sum(keys.map(({ key }) => state[key].backlog));
    return { totals: T, series, space, warnings, state, pending };
  }

  // ── Build one plan: model, solve, decode, price ─────────────────────────────
  // The same model always gives the same plan, so solved plans are remembered by their model text. Changing one
  // delay notice or picking another response then re-solves only what it touches.
  const memo = new Map();
  function build(D, F, S, highs, lock) {
    const M = buildLp(D, F, S, lock);
    const id = `${S.skipWeeks}|${S.solverSeconds}|${M.lp}`;
    let hit = memo.get(id);
    if (!hit) {
      let stats;
      const free = solve(highs, M, S, (value, st) => { stats = st; return decode(D, M, value); });
      hit = { free, stats };
      memo.set(id, hit);
      if (memo.size > 12) memo.delete(memo.keys().next().value);
    }
    // Orders kept from the plan before are not part of the model text, so they are added back here.
    const actions = [...hit.free.map((a) => ({ ...a, lane: a.lane && M.lanes.find((l) => l.index === a.lane.index) })), ...M.kept.map((a) => ({ ...a }))]
      .sort((x, y) => x.week - y.week || x.to.localeCompare(y.to));
    for (const a of actions) a.money = price(D, a);
    return { actions, stats: hit.stats, M };
  }

  // ── Roll forward past weeks with sales entered ──────────────────────────────
  // The Inventory sheet is a stock count taken on "Today". When sales are entered for weeks after that, the stock
  // is moved forward to the Monday after the last of them:
  //   1. Rebuild the plan as it stood on Today, from the sales known then.
  //   2. Assume the orders and transfers it called for in those weeks were placed exactly as planned.
  //   3. Replay those weeks with the sales actually entered (stockouts lose or backorder sales as usual).
  // What is on the shelf, on backorder and still on its way at the end is where the new 26-week plan starts.
  function rollForward(D, S, highs) {
    const after = (h) => h.filter((x) => x.weekEnd >= D.today);
    const K = Math.min(D.weeks, Math.max(0, ...Object.values(D.history).map((h) => after(h).length)));
    if (!K) return { D, rolled: null };
    const D0 = { ...D, history: Object.fromEntries(Object.entries(D.history).map(([k, h]) => [k, h.filter((x) => x.weekEnd < D.today)])) };
    const F0 = forecast(D0, S);
    const placed = build(D0, F0, S, highs).actions.filter((a) => a.week <= K);
    const sold = (key, t) => (after(D.history[key])[t - 1] || { qty: 0 }).qty;
    const sim = simulate(D0, F0, placed, { weeks: K, demand: sold });
    const stock = {};
    for (const key of Object.keys(D.stock)) stock[key] = { onHand: Math.max(0, sim.state[key].stock), backlog: sim.state[key].backlog, inbound: [] };
    for (const { week, key, ...x } of sim.pending) if (week > K && x.qty > 0) stock[key].inbound.push(x);
    return {
      D: { ...D, today: D.today + 7 * K * DAY, stock },
      rolled: {
        weeks: K, countDate: iso(D.today), unitsSold: sim.totals.unitsSold, unitsLost: sim.totals.unitsLost,
        backlog: sum(Object.values(stock).map((x) => x.backlog)),
        placed: placed.map((a) => ({ kind: a.kind, vendor: a.vendor, from: a.from, to: a.to, week: a.week, lines: a.lines, containers: a.containers, orderDate: iso(a.money.orderDate), arriveDate: iso(a.money.arriveDate) })),
      },
    };
  }

  // ── Delay notices ───────────────────────────────────────────────────────────
  // A notice moves every line of one shipment on the way (same vendor, warehouse and arrival date). With no new
  // date the shipment is held: the plan assumes the worst lateness seen on that lane until someone enters a date.
  // `date` overrides the arrival date, to test a held shipment clearing sooner or later.
  function applyNotice(D, n, date) {
    const stock = { ...D.stock };
    const out = { lines: [] };
    for (const key of Object.keys(stock)) {
      const [product, warehouse] = key.split('|');
      const hit = (x) => warehouse === n.to && x.vendor === n.vendor && (x.eta0 === n.original || x.eta === n.original);
      if (!stock[key].inbound.some(hit)) continue;
      stock[key] = { ...stock[key], inbound: stock[key].inbound.map((x) => {
        if (!hit(x)) return x;
        const eta = date != null ? date : n.newEta != null ? n.newEta : x.eta0 + 7 * DAY * D.delays.late(x.vendor, warehouse, x.ordered, x.eta0, 1);
        const moved = { ...x, eta, held: n.newEta == null, fixed: date != null };
        out.lines.push({ product, qty: x.qty });
        Object.assign(out, { eta, quoted: x.eta0, was: landed(D, warehouse, x), now: landed(D, warehouse, moved) });
        return moved;
      }) };
    }
    return out.lines.length ? { ...out, D: { ...D, stock } } : null;
  }

  // The responses to a notice, from changing nothing to changing the most. Each may change what the one before
  // it could, plus one more thing; `lanes` says which supplier lanes it may re-plan (see buildLp's lock).
  const OPTIONS = [
    { key: 'wait', name: 'Keep the plan as it is' },
    { key: 'move', name: 'Move stock between warehouses', lanes: () => false },
    { key: 'quick', name: 'Move stock and buy from fast suppliers', lanes: (l, S) => !l.container && l.leadDays <= S.quickDays },
    { key: 'all', name: 'Move stock, buy fast and change container orders', lanes: () => true },
  ];

  // What a delay does: demand that goes unmet in `sim` beyond what `ref` already had, per product and warehouse,
  // and how the customers who order in those weeks fare (the workbook has no order list, so these are counts).
  function shortfall(D, ref, sim) {
    const rows = [];
    for (const key of Object.keys(sim.series)) {
      const weeks = sim.series[key].filter((x, i) => x.unmet - ref.series[key][i].unmet > 0.05);
      const units = sum(weeks.map((x) => x.unmet - ref.series[key][x.week - 1].unmet));
      if (units < 0.5) continue;
      const [product, warehouse] = key.split('|');
      const waited = sum(weeks.map((x) => x.waited));
      rows.push({
        product, warehouse, from: weeks[0].week, to: weeks[weeks.length - 1].week, units, lost: units * (1 - D.waitPct), wait: units * D.waitPct,
        waitWeeks: waited > 0 ? sum(weeks.map((x) => x.waitWeeks)) / waited : 0, waitMax: Math.max(...weeks.map((x) => x.waitMax)), unserved: sum(weeks.map((x) => x.unserved)),
      });
    }
    return rows.sort((a, b) => b.units - a.units);
  }

  // What a response changes: orders and transfers added, dropped or resized against the plan before it.
  function changes(before, after, show) {
    const sig = (a) => `${a.kind}|${a.vendor}|${a.from}|${a.to}|${a.week}`;
    const text = (a) => a.lines.map((x) => `${x.qty} ${x.product}`).join(' + ');
    const was = new Map(before.map((a) => [sig(a), a]));
    const now = new Map(after.map((a) => [sig(a), a]));
    const out = [];
    for (const [k, a] of now) {
      const b = was.get(k);
      if (!b) out.push({ type: 'add', ...show(a) });
      else if (text(a) !== text(b)) out.push({ type: 'change', was: text(b), ...show(a) });
    }
    for (const [k, b] of was) if (!now.has(k)) out.push({ type: 'drop', ...show(b) });
    return out.sort((x, y) => x.week - y.week);
  }

  // ── Everything, start to finish ─────────────────────────────────────────────
  function plan(sheets, settings, highs) {
    const S = { ...DEFAULTS, ...(settings || {}) };
    const t0 = Date.now();
    const start = rollForward(parse(sheets, S), S, highs);
    const rolled = start.rolled;
    let D = start.D;
    const F = forecast(D, S);
    let { actions, stats, M } = build(D, F, S, highs);
    const before = simulate(D, F, actions).totals; // the plan before any delay notice
    const show = (a) => ({
      kind: a.kind, vendor: a.vendor, origin: a.origin, from: a.from, to: a.to, week: a.week, containers: a.containers, lines: a.lines,
      orderDate: iso(a.money.orderDate), shipDate: iso(a.money.shipDate), quotedDate: iso(a.money.quotedDate), arriveDate: iso(a.money.arriveDate), availWeek: a.money.availWeek,
      goods: a.money.goods, freight: a.money.freight, premium: a.money.premium, deposit: a.money.deposit, pallets: a.money.pallets, cube: a.money.cube,
    });

    // Delay notices, in sheet order. Each starts from the plan accepted for the one before it.
    const notices = [];
    for (const n of D.notices) {
      const head = { row: n.row, at: n.at, vendor: n.vendor, to: n.to, original: iso(n.original), newEta: n.newEta == null ? null : iso(n.newEta), note: n.note };
      const moved = applyNotice(D, n);
      if (!moved) { notices.push({ ...head, matched: false }); continue; }
      const ref = simulate(D, F, actions);
      const until = availWeek((moved.now - D.today) / DAY); // the week the late stock is counted on now
      const options = [{ key: 'wait', actions, sim: simulate(moved.D, F, actions) }];
      // Responses are only worth working out when the delay costs something.
      if (shortfall(D, ref, options[0].sim).length || ref.totals.profit - options[0].sim.totals.profit > 100) {
        for (const o of OPTIONS.slice(1)) {
          try {
            const b = build(moved.D, F, S, highs, { actions, products: moved.lines.map((x) => x.product), lanes: (l) => o.lanes(l, S), until });
            options.push({ key: o.key, actions: b.actions, stats: b.stats, sim: simulate(moved.D, F, b.actions) });
          } catch (_) { /* no workable plan for this response; the others still stand */ }
        }
      }
      const best = Math.max(...options.map((o) => o.sim.totals.profit));
      const recommended = options.find((o) => o.sim.totals.profit >= best - S.optionMargin); // the smallest change that is close to the best
      const chosen = options.find((o) => o.key === n.response) || recommended;
      // A held shipment has no date, so show what the chosen response is worth if it clears sooner or later.
      const cases = n.newEta != null ? null : [['as first quoted', moved.quoted], ['as assumed', moved.eta], ['4 weeks after that', moved.eta + 28 * DAY]].map(([label, date]) => {
        const Dx = applyNotice(D, n, date).D;
        return { label, date: iso(date), wait: simulate(Dx, F, actions).totals.profit, chosen: simulate(Dx, F, chosen.actions).totals.profit };
      });
      notices.push({
        ...head, matched: true, lines: moved.lines, held: n.newEta == null, eta: iso(moved.eta), countedBefore: iso(moved.was), countedNow: iso(moved.now),
        options: options.map((o) => {
          const t = o.sim.totals;
          const r = ref.totals;
          return {
            key: o.key, name: OPTIONS.find((x) => x.key === o.key).name, profit: t.profit, cost: r.profit - t.profit,
            parts: { margin: (r.revenue - r.cogs) - (t.revenue - t.cogs), freight: t.freight - r.freight, premium: t.premium - r.premium, holding: t.holding - r.holding, cash: t.cashCost - r.cashCost },
            short: shortfall(D, ref, o.sim), changes: changes(actions, o.actions, show), warnings: o.sim.warnings,
          };
        }),
        recommended: recommended.key, chosen: chosen.key, cases,
        // What the plan in use already sends there before the late stock lands (the cover at work when nothing runs short).
        covering: chosen.actions.filter((a) => a.to === n.to && a.money.availWeek <= until).map((a) => ({ ...show(a), lines: a.lines.filter((x) => moved.lines.some((y) => y.product === x.product)) })).filter((a) => a.lines.length),
      });
      actions = chosen.actions;
      D = moved.D;
    }
    const sim = simulate(D, F, actions);
    const baseline = simulate(D, F, []);

    // Why each action exists: what the destination would have had on hand when it lands.
    const prod = (id) => D.products.find((p) => p.id === id);
    const rows = [];
    actions.forEach((a, i) => {
      a.id = i + 1;
      for (const x of a.lines) {
        const key = `${x.product}|${a.to}`;
        const wk = sim.series[key][a.money.availWeek - 1];
        const cover = wk && F[key].weekly > 0 ? wk.start - wk.arrived : null;
        const p = prod(x.product);
        rows.push({
          action: a.id, kind: a.kind, week: a.week, orderDate: iso(a.money.orderDate), vendor: a.vendor, from: a.kind === 'transfer' ? a.from : a.origin, to: a.to,
          product: x.product, description: p.desc, qty: x.qty,
          load: a.containers ? `${a.containers} container${a.containers > 1 ? 's' : ''}` : (a.kind === 'transfer' || a.lane.per === 'pallet') ? `${Math.ceil(x.qty / p.perPallet)} pallet${Math.ceil(x.qty / p.perPallet) > 1 ? 's' : ''}` : '',
          shipDate: iso(a.money.shipDate), quotedDate: iso(a.money.quotedDate), arriveDate: iso(a.money.arriveDate),
          unitCost: a.kind === 'transfer' ? 0 : a.lane.unitCost(p), goods: a.kind === 'transfer' ? 0 : x.qty * a.lane.unitCost(p),
          actionFreight: a.money.freight, actionGoods: a.money.goods, deposit: a.money.deposit,
          afterHorizon: a.money.availWeek > D.weeks,
          stockBefore: cover == null ? null : Math.max(0, Math.round(cover)), weeksBefore: cover == null ? null : Math.max(0, cover) / need(F, key, a.money.availWeek),
        });
      }
    });

    // Stock on the way, one row per shipment (the lines that share a vendor, warehouse and first quoted date).
    const shipments = {};
    for (const [key, st] of Object.entries(D.stock)) for (const x of st.inbound) {
      const [product, to] = key.split('|');
      const id = `${x.vendor || x.from}|${to}|${iso(x.eta0)}`;
      (shipments[id] = shipments[id] || { id, vendor: x.vendor, from: x.from, to, eta0: iso(x.eta0), eta: iso(x.eta), counted: iso(landed(D, to, x)), held: Boolean(x.held), lines: [] }).lines.push({ product, qty: x.qty });
    }
    // How late each lane runs and the cover the plan carries for it, per season.
    const cover = {};
    for (const l of M.lanes) {
      const origin = D.delays.origin(l.vendor.id);
      const id = `${origin || l.vendor.id}|${l.to}`;
      if (cover[id]) { cover[id].forEach((r) => r.vendors.push(l.vendor.id)); continue; }
      cover[id] = (D.delays.affected(l.vendor.id) ? [false, true] : [false]).map((peak) => {
        const s = origin ? D.delays.sample(l.vendor.id, l.to, peak) : { own: 0, pooled: false, days: [] };
        const days = S.coverQ == null ? 0 : quantile(s.days, S.coverQ);
        return { origin: origin || l.vendor.origin, to: l.to, vendors: [l.vendor.id], peak, shipments: s.own, used: s.days.length, pooled: s.pooled, typical: quantile(s.days, 0.5), worst: s.days.length ? s.days[s.days.length - 1] : 0, days, weeks: Math.max(0, Math.round(days / 7)) };
      });
    }

    return {
      solveMs: Date.now() - t0, solver: stats, settings: S, rolled,
      today: iso(D.today), weeks: D.weeks, weekStarts: Array.from({ length: D.weeks }, (_, i) => iso(weekStart(D, i + 1))),
      read: { fx: D.fx, waitPct: D.waitPct, holdPctMonth: D.holdPctMonth, cashPctMonth: D.cashPctMonth, depositPct: D.depositPct },
      products: D.products, warehouses: D.warehouses,
      vendors: D.vendors.map((v) => ({ id: v.id, origin: v.origin, leadDays: v.leadDays, container: v.container, minUnits: v.minUnits, mult: v.mult, prebuilt: v.prebuilt, supplies: v.supplies })),
      forecast: Object.fromEntries(Object.keys(F).map((k) => [k, { ...F[k], buffer: M.buf[k].units, fastestWeeks: M.buf[k].fastestWeeks, history: D.history[k].map((h) => h.qty), onHand: D.stock[k].onHand, backlog: D.stock[k].backlog, incoming: sum(D.stock[k].inbound.map((x) => x.qty)), inboundCount: D.stock[k].inbound.length, eta: D.stock[k].inbound.length ? iso(Math.min(...D.stock[k].inbound.map((x) => landed(D, k.split('|')[1], x)))) : null }])),
      historyWeeks: Object.values(D.history).reduce((m, h) => (h.length > m.length ? h : m), []).map((h) => iso(h.weekEnd)),
      actions: actions.map((a) => ({ id: a.id, ...show(a) })),
      inbound: Object.keys(D.stock).flatMap((k) => D.stock[k].inbound.map((x) => ({ product: k.split('|')[0], to: k.split('|')[1], qty: x.qty, eta: iso(landed(D, k.split('|')[1], x)), quoted: iso(x.eta0), delayed: x.eta !== x.eta0, from: x.from }))),
      lanes: M.lanes.map((l) => ({ vendor: l.vendor.id, to: l.to, per: l.per, cost: l.cost, leadDays: l.leadDays, leadWeeks: l.leadWeeks, cashShare: l.cashShare, effCube: l.effCube, products: l.products.map((p) => p.id), late: l.late.slice(1, D.weeks + 1) })),
      transfers: D.transfers,
      rows, totals: sim.totals, series: sim.series, space: sim.space, warnings: sim.warnings, baseline: baseline.totals,
      committed: { goods: sum(actions.map((a) => a.money.goods)), freight: sum(actions.map((a) => a.money.freight)) },
      before, notices, shipments: Object.values(shipments), cover: Object.values(cover).flat(),
      // Per vendor: its own average lateness, and the spread of its origin's past shipments in each season (map panel).
      leadTimes: D.vendors.map((v) => {
        const own = D.delays.rows.filter((x) => x.vendor === v.id).map((x) => x.late);
        const season = (peak) => { const s = D.delays.sample(v.id, null, peak).days; return { n: s.length, lo: quantile(s, 0.1), typical: quantile(s, 0.5), hi: quantile(s, 0.9) }; };
        return { id: v.id, leadDays: v.leadDays, n: own.length, avg: own.length ? mean(own) : null, affected: D.delays.affected(v.id), normal: season(false), peak: season(true) };
      }),
      events: D.events.map((e) => {
        const weeks = new Set();
        let units = 0;
        for (const f of Object.values(F)) f.liftWhy.slice(0, D.weeks).forEach((name, i) => { if (name === e.name) { weeks.add(i + 1); units += f.weekly * (f.lifts[i] - 1); } });
        return { name: e.name, start: iso(e.start), end: iso(e.end), where: e.warehouses || D.warehouses.map((w) => w.name), lift: e.lift, hot: e.hot, hotLift: e.hotLift, weeks: [...weeks].sort((a, b) => a - b), units };
      }),
    };
  }

  // ── What cover costs ────────────────────────────────────────────────────────
  // The plan is rebuilt at each cover level, delay notices left out. Each plan is then replayed, unchanged, with
  // shipments landing as quoted, typically late and badly late, and in S.draws random worlds where each lane runs
  // as late as a random point in its own history. Nobody reacts inside a replay, so lateness looks dearer than it
  // would be with someone re-planning; that is the same for every row.
  function coverTable(sheets, settings, highs) {
    const S = { ...DEFAULTS, ...(settings || {}) };
    return COVERS.map((q) => {
      const Sq = { ...S, coverQ: q };
      const { D } = rollForward(parse(sheets, Sq), Sq, highs);
      const F = forecast(D, Sq);
      const { actions } = build(D, F, Sq, highs);
      const run = (world) => simulate(D, F, actions, { q: world }).totals;
      const worlds = [run(null), run(0.5), run(0.9)];
      const draws = Array.from({ length: S.draws }, (_, k) => run((lane) => unit(`${k}|${lane}`)).profit);
      return { q, quoted: worlds[0].profit, typical: worlds[1].profit, bad: worlds[2].profit, lostBad: worlds[2].unitsLost, average: mean(draws), premium: worlds[0].premium, holding: worlds[0].holding + worlds[0].cashCost };
    });
  }

  return { DEFAULTS, COVERS, readSheets, parse, forecast, forecastOne, buildLp, solve, decode, simulate, rollForward, plan, coverTable, availWeek };
});
