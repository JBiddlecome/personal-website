// Buying planner engine. Runs unchanged in the browser (inside worker.js) and in Node (test.js).
//
//   workbook sheets -> parse() -> forecast() -> buildLp() -> HiGHS solver -> decode() -> simulate()
//
// The solver picks the plan. simulate() then replays that plan week by week with plain arithmetic, and every
// number shown on the page comes from that replay, so the result can be checked without trusting the solver.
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
  };

  const num = (v) => (typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/[,$\s]/g, '')));
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const mean = (a) => (a.length ? sum(a) / a.length : 0);
  function median(a) {
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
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
  function parse(sheets) {
    const problems = [];
    const rows = (re, label) => {
      const name = Object.keys(sheets).find((n) => re.test(n.trim()));
      if (!name) { problems.push(`The workbook has no "${label}" sheet.`); return []; }
      const filled = sheets[name].filter((r) => r && r.some((c) => c != null && c !== ''));
      if (!filled.length) return [];
      const keys = filled[0].map((h) => String(h == null ? '' : h).trim().toLowerCase());
      return filled.slice(1).map((r, i) => {
        const o = { _at: `${name} row ${i + 2}` };
        keys.forEach((k, j) => { if (k) o[k] = r[j] == null ? null : r[j]; });
        return o;
      });
    };
    const col = (row, re) => { const k = Object.keys(row).find((key) => key !== '_at' && re.test(key)); return k ? row[k] : null; };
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
      stock[`${p}|${w.name}`] = { onHand: need(col(r, /on_hand|on hand/), 'on hand', r), backlog: 0, inbound: incoming > 0 ? [{ qty: incoming, eta, from: text(col(r, /incoming_from|incoming from/)) }] : [] };
    }
    const history = {};
    const salesRows = [];
    for (const r of rows(/^sales/i, 'Sales history')) {
      const p = text(col(r, /^product/));
      const w = findWh(col(r, /^warehouse/));
      if (!hasProduct(p) || !w) { problems.push(`${r._at}: unknown product or warehouse ("${p}", "${text(col(r, /^warehouse/))}").`); continue; }
      const weeks = Object.keys(r).filter((k) => k !== '_at' && toDate(k) != null && /\d{4}-\d/.test(k))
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

    if (problems.length) { const err = new Error(problems.join('\n')); err.problems = problems; throw err; }
    return {
      today, weeks, fx, products, warehouses, vendors, lanes, transfers, stock, history,
      waitPct: pct(a(/stockout/), 0.6, /([\d.]+)\s*%[^%]*?wait/i),
      holdPctMonth: pct(a(/holding/), 0.02), cashPctMonth: pct(a(/cost of cash/), 0.01), depositPct: pct(a(/deposit/), 0.3),
    };
  }

  // ── Forecast ────────────────────────────────────────────────────────────────
  // Deliberately simple: a few months of history cannot support seasonality, so the forecast is a flat weekly rate.
  //   1. Zero-sales weeks at the end of the history while nothing is on hand are a stockout, not zero demand: dropped.
  //   2. Spike weeks (promotions) are capped at median + 3 robust deviations so one big week does not set the rate.
  //   3. Rate = average of the most recent clean weeks. Spread = their standard deviation (never below sqrt(rate)).
  function forecastOne(values, onHand, recentWeeks) {
    let censored = 0;
    if (onHand <= 0) while (censored < values.length && values[values.length - 1 - censored] === 0) censored++;
    if (median(values.slice(0, values.length - censored)) < 2) censored = 0; // slow sellers have honest zero weeks
    const clean = values.slice(0, values.length - censored);
    const med = median(clean);
    const cap = med + 3 * Math.max(1.4826 * median(clean.map((v) => Math.abs(v - med))), Math.sqrt(med), 1);
    const capped = clean.map((v) => Math.min(v, cap));
    const recent = capped.slice(-recentWeeks);
    const level = mean(recent);
    const sd = recent.length > 1 ? Math.sqrt(sum(recent.map((v) => (v - level) ** 2)) / (recent.length - 1)) : 0;
    // Straight-line slope over the clean weeks, reported as a flag only; the forecast itself stays flat.
    const n = capped.length;
    const xbar = (n - 1) / 2;
    const slope = n > 2 ? sum(capped.map((v, i) => (i - xbar) * (v - mean(capped)))) / sum(capped.map((_, i) => (i - xbar) ** 2)) : 0;
    return {
      level, sigma: Math.max(sd, Math.sqrt(level)), cap,
      censoredWeeks: censored, spikeWeeks: clean.filter((v) => v > cap).length,
      trendPctPerWeek: level > 0 ? slope / level : 0,
    };
  }

  function forecast(D, S) {
    const out = {};
    for (const key of Object.keys(D.history)) {
      const f = forecastOne(D.history[key].map((h) => h.qty), D.stock[key].onHand, S.forecastWeeks);
      f.weekly = f.level * S.demandMult;
      f.sigma *= S.demandMult;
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
      // Cost of cash: the deposit is out from order to arrival, the balance from shipping to arrival.
      const cashShare = v.container ? (D.cashPctMonth / 30) * (D.depositPct * leadDays + (1 - D.depositPct) * Math.min(transit, leadDays)) : 0;
      return {
        index, vendor: v, to: l.to, per: l.per, cost: l.cost, leadDays, leadWeeks: Math.ceil(leadDays / 7), products,
        container: v.container, effCube, minUnits: v.minUnits, cashShare, shipLagDays: v.container ? Math.max(0, leadDays - transit) : 0,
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
      const leads = lanes.filter((l) => l.to === w.name && l.products.includes(p)).map((l) => l.leadWeeks);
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
  function buildLp(D, F, S) {
    const R = D.weeks;
    const H = R + S.tailWeeks;
    const lanes = supplyLanes(D, S);
    const buf = buffers(D, F, S, lanes);
    const holdWeek = D.holdPctMonth * 12 / 52;
    const obj = [];
    const cons = [];
    const bounds = [];
    const ints = []; // whole-number decisions inside the horizon: { name, week }
    // Whole loads: LTL is priced per pallet so it ships in full pallets; everything else ships in whole units.
    const wholeLoads = (q, size, s, tag, roundUp) => {
      if (s > R) return;
      ints.push({ name: `P${tag}`, week: s, kind: 'pallet', roundUp });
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

    for (const l of lanes) {
      for (let s = 1; s + l.leadWeeks <= H; s++) {
        const q = l.products.map((p) => [p, `Q_${l.index}_${pi(p)}_${s}`]);
        for (const [p, name] of q) {
          flowAt(p.id, l.to, s + l.leadWeeks).push([-1, name]);
          obj.push([-(l.unitCost(p) * (1 + l.cashShare) + l.unitFreight(p)), name]);
          if (!l.container) wholeLoads(name, l.per === 'pallet' ? p.perPallet : 1, s, name.slice(1), true);
        }
        if (l.container) {
          const n = `N_${l.index}_${s}`;
          if (s <= R) ints.push({ name: n, week: s, kind: 'container', lane: l.index }); // whole containers inside the horizon; beyond it the count may be fractional
          obj.push([-l.cost, n]);
          con([...q.map(([p, name]) => [p.cube, name]), [-l.effCube, n]], '<=', 0);
          con([...q.map(([p, name]) => [p.cube, name]), [-Math.min(S.minFill * l.container, l.effCube), n]], '>=', 0);
          for (const [p, name] of q) con([[1, name], [-Math.floor(l.container / p.cube), n]], '<=', 0);
        } else if (l.minUnits && s <= R) {
          const y = `Y_${l.index}_${s}`; // 1 if an order is placed this week
          ints.push({ name: y, week: s, kind: 'flag', lane: l.index, min: l.minUnits, units: q.map(([, name]) => name) });
          bounds.push(` ${y} <= 1`);
          const most = sum(l.products.map((p) => sum(D.warehouses.map((w) => F[`${p.id}|${w.name}`].weekly)))) * H + l.minUnits;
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
        wholeLoads(x, p.perPallet, s, x, false);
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
          const demand = F[key].weekly;
          const arriving = sum(st.inbound.filter((x) => availWeek((x.eta - D.today) / DAY) === t).map((x) => x.qty));
          const I = `I_${id}_${t}`, Fv = `F_${id}_${t}`, G = `G_${id}_${t}`, B = `B_${id}_${t}`, Sv = `S_${id}_${t}`;
          // stock: end = start + arrivals - transfers out - sold from stock - backorders shipped
          con([[1, I], ...(t > 1 ? [[-1, `I_${id}_${t - 1}`]] : []), ...flowAt(p.id, w.name, t), [1, Fv], [1, G]], '=', arriving + (t === 1 ? st.onHand : 0));
          // backorders: the share of unmet demand that waits, less what has been shipped
          con([[1, B], ...(t > 1 ? [[-1, `B_${id}_${t - 1}`]] : []), [D.waitPct, Fv], [1, G]], '=', D.waitPct * demand + (t === 1 ? st.backlog : 0));
          con([[1, Sv], [1, I]], '>=', buf[key].units);
          bounds.push(` ${Fv} <= ${fmt(demand)}`);
          obj.push([price(p), Fv], [price(p), G], [-holdWeek * p.cost, I], [-S.bufferPenalty * Math.max(price(p) - p.cost, 0), Sv]);
          if (t === H) obj.push([p.cost, I]);
          used.push([p.cube, I], [p.cube, Fv], [p.cube, G]); // stock just after arrivals, before the week's sales
        }
        // Space is a soft limit at $100 per cu ft-week so a bad starting position still gets a plan (and a warning).
        con([...used, [-1, `O_${wi}_${t}`]], '<=', w.cap);
        obj.push([-100, `O_${wi}_${t}`]);
      }
    });

    const lp = `Maximize\n obj:${line(obj)}\nSubject To\n${cons.join('\n')}\nBounds\n${bounds.join('\n')}\nEnd\n`;
    return { lp, ints, lanes, buf, R, H };
  }

  // ── Solve ───────────────────────────────────────────────────────────────────
  // Whole containers, order minimums and whole pallets make this a mixed-integer problem. An exact search takes a
  // single-threaded browser solver over 20 seconds, because moving a container a week either way barely changes
  // profit and the search has to rule every such variant out. The fractional version of the model, though, solves
  // in a few milliseconds. So the plan is built the way a buyer would build it, one week at a time:
  //   1. Solve with everything fractional. This is also an upper bound on profit that no real plan can beat.
  //   2. In the current week, find each lane that wants part of a container (or less than its order minimum).
  //      Solve twice: once committed to a whole container now (which must be filled), once with that lane left
  //      alone for the next few weeks. Keep whichever earns more over the whole horizon.
  //   3. Round the week's LTL loads to whole pallets, lock the week, move on.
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
      const want = (v) => (v.kind === 'container' ? val(v.name) : v.units.reduce((t, q) => t + val(q), 0) / v.min);

      for (let week = 1; week <= M.R; week++) {
        const here = M.ints.filter((v) => v.week === week);
        for (;;) {
          const open = here.filter((v) => v.kind !== 'pallet' && !v.done && want(v) % 1 > 0.01 && want(v) % 1 < 0.999 && (v.kind === 'container' || want(v) < 1));
          if (!open.length) break;
          const pick = open.reduce((m, v) => (want(v) % 1 > want(m) % 1 ? v : m));
          pick.done = true;
          const down = pick.kind === 'container' ? Math.floor(want(pick)) : 0;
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
            for (const v of rest) if (v !== pick) fix(v.name, 0, v.kind === 'container' ? Infinity : 1);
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
        const pallets = here.filter((v) => v.kind === 'pallet');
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
      for (let s = 1; s <= M.R && s + l.leadWeeks <= M.H; s++) {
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
        orderDate, shipDate: orderDate, arriveDate: orderDate + a.transfer.days * DAY, availWeek: a.week + Math.max(1, Math.ceil(a.transfer.days / 7)),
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
    return {
      orderDate, shipDate: orderDate + l.shipLagDays * DAY, arriveDate: orderDate + l.leadDays * DAY, availWeek: a.week + l.leadWeeks,
      goods, premium: goods - base, freight, cashCost: goods * l.cashShare, deposit: l.container ? goods * D.depositPct : 0, pallets, cube,
    };
  }

  // ── Replay: run the plan forward one week at a time with plain arithmetic ───
  // opts.weeks: replay only this many weeks. opts.demand(key, week): sales to use instead of the forecast.
  function simulate(D, F, actions, opts = {}) {
    const R = opts.weeks || D.weeks;
    const demandAt = opts.demand || ((key) => F[key].weekly);
    const holdWeek = D.holdPctMonth * 12 / 52;
    const keys = [];
    for (const p of D.products) for (const w of D.warehouses) keys.push({ key: `${p.id}|${w.name}`, p, w });
    const state = {};
    const series = {};
    for (const { key } of keys) { state[key] = { stock: D.stock[key].onHand, backlog: D.stock[key].backlog }; series[key] = []; }
    const space = Object.fromEntries(D.warehouses.map((w) => [w.name, []]));
    const arrivals = {}; // week -> [{key, qty}]
    const pending = []; // every shipment with its real arrival date, so a short replay can hand on what is still on the way
    const land = (week, key, qty, eta, from) => { (arrivals[week] = arrivals[week] || []).push({ key, qty }); pending.push({ week, key, qty, eta, from }); };
    for (const { key } of keys) for (const x of D.stock[key].inbound) land(availWeek((x.eta - D.today) / DAY), key, x.qty, x.eta, x.from);
    for (const a of actions) if (a.kind === 'order') for (const x of a.lines) land(a.money.availWeek, `${x.product}|${a.to}`, x.qty, a.money.arriveDate, a.vendor);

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
          land(a.money.availWeek, `${x.product}|${a.to}`, moved, a.money.arriveDate, `Transfer from ${a.from}`);
        }
      }
      for (const a of actions) if (a.money.availWeek === t) { T.freight += a.money.freight; T.premium += a.money.premium; T.cashCost += a.money.cashCost; }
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
        s.stock -= backShipped + filled;
        s.backlog += unmet * D.waitPct - backShipped;
        const usd = priceUsd(D, p, w);
        T.revenue += usd * (backShipped + filled);
        T.cogs += p.cost * (backShipped + filled);
        T.holding += holdWeek * p.cost * s.stock;
        T.unitsSold += backShipped + filled;
        T.unitsLost += lost;
        T.lostMargin += lost * (usd - p.cost);
        T.unitsWaited += unmet * D.waitPct;
        T.demand += demand;
        series[key].push({ week: t, start, arrived: arrived[key] || 0, demand, sold: backShipped + filled, lost, backlog: s.backlog, end: s.stock });
      }
    }
    T.profit = T.revenue - T.cogs - T.freight - T.premium - T.holding - T.cashCost;
    T.endBacklog = sum(keys.map(({ key }) => state[key].backlog));
    return { totals: T, series, space, warnings, state, pending };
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
    const M0 = buildLp(D0, F0, S);
    const placed = solve(highs, M0, S, (value) => decode(D0, M0, value)).filter((a) => a.week <= K);
    for (const a of placed) a.money = price(D0, a);
    const sold = (key, t) => (after(D.history[key])[t - 1] || { qty: 0 }).qty;
    const sim = simulate(D0, F0, placed, { weeks: K, demand: sold });
    const stock = {};
    for (const key of Object.keys(D.stock)) stock[key] = { onHand: Math.max(0, sim.state[key].stock), backlog: sim.state[key].backlog, inbound: [] };
    for (const x of sim.pending) if (x.week > K && x.qty > 0) stock[x.key].inbound.push({ qty: x.qty, eta: x.eta, from: x.from });
    return {
      D: { ...D, today: D.today + 7 * K * DAY, stock },
      rolled: {
        weeks: K, countDate: iso(D.today), unitsSold: sim.totals.unitsSold, unitsLost: sim.totals.unitsLost,
        backlog: sum(Object.values(stock).map((x) => x.backlog)),
        placed: placed.map((a) => ({ kind: a.kind, vendor: a.vendor, from: a.from, to: a.to, week: a.week, lines: a.lines, containers: a.containers, orderDate: iso(a.money.orderDate), arriveDate: iso(a.money.arriveDate) })),
      },
    };
  }

  // ── Everything, start to finish ─────────────────────────────────────────────
  function plan(sheets, settings, highs) {
    const S = { ...DEFAULTS, ...(settings || {}) };
    const t0 = Date.now();
    const { D, rolled } = rollForward(parse(sheets), S, highs);
    const F = forecast(D, S);
    const M = buildLp(D, F, S);
    let stats;
    const actions = solve(highs, M, S, (value, st) => { stats = st; return decode(D, M, value); });
    for (const a of actions) a.money = price(D, a);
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
          shipDate: iso(a.money.shipDate), arriveDate: iso(a.money.arriveDate),
          unitCost: a.kind === 'transfer' ? 0 : a.lane.unitCost(p), goods: a.kind === 'transfer' ? 0 : x.qty * a.lane.unitCost(p),
          actionFreight: a.money.freight, actionGoods: a.money.goods, deposit: a.money.deposit,
          afterHorizon: a.money.availWeek > D.weeks,
          stockBefore: cover == null ? null : Math.max(0, Math.round(cover)), weeksBefore: cover == null ? null : Math.max(0, cover) / F[key].weekly,
        });
      }
    });

    return {
      solveMs: Date.now() - t0, solver: stats, settings: S, rolled,
      today: iso(D.today), weeks: D.weeks, weekStarts: Array.from({ length: D.weeks }, (_, i) => iso(weekStart(D, i + 1))),
      read: { fx: D.fx, waitPct: D.waitPct, holdPctMonth: D.holdPctMonth, cashPctMonth: D.cashPctMonth, depositPct: D.depositPct },
      products: D.products, warehouses: D.warehouses,
      vendors: D.vendors.map((v) => ({ id: v.id, origin: v.origin, leadDays: v.leadDays, container: v.container, minUnits: v.minUnits, mult: v.mult, prebuilt: v.prebuilt, supplies: v.supplies })),
      forecast: Object.fromEntries(Object.keys(F).map((k) => [k, { ...F[k], buffer: M.buf[k].units, fastestWeeks: M.buf[k].fastestWeeks, history: D.history[k].map((h) => h.qty), onHand: D.stock[k].onHand, backlog: D.stock[k].backlog, incoming: sum(D.stock[k].inbound.map((x) => x.qty)), inboundCount: D.stock[k].inbound.length, eta: D.stock[k].inbound.length ? iso(Math.min(...D.stock[k].inbound.map((x) => x.eta))) : null }])),
      historyWeeks: Object.values(D.history).reduce((m, h) => (h.length > m.length ? h : m), []).map((h) => iso(h.weekEnd)),
      actions: actions.map((a) => ({
        id: a.id, kind: a.kind, vendor: a.vendor, origin: a.origin, from: a.from, to: a.to, week: a.week, containers: a.containers, lines: a.lines,
        orderDate: iso(a.money.orderDate), shipDate: iso(a.money.shipDate), arriveDate: iso(a.money.arriveDate), availWeek: a.money.availWeek,
        goods: a.money.goods, freight: a.money.freight, premium: a.money.premium, deposit: a.money.deposit, pallets: a.money.pallets, cube: a.money.cube,
      })),
      inbound: Object.keys(D.stock).flatMap((k) => D.stock[k].inbound.map((x) => ({ product: k.split('|')[0], to: k.split('|')[1], qty: x.qty, eta: iso(x.eta), from: x.from }))),
      lanes: M.lanes.map((l) => ({ vendor: l.vendor.id, to: l.to, per: l.per, cost: l.cost, leadDays: l.leadDays, leadWeeks: l.leadWeeks, cashShare: l.cashShare, effCube: l.effCube, products: l.products.map((p) => p.id) })),
      transfers: D.transfers,
      rows, totals: sim.totals, series: sim.series, space: sim.space, warnings: sim.warnings, baseline: baseline.totals,
      committed: { goods: sum(actions.map((a) => a.money.goods)), freight: sum(actions.map((a) => a.money.freight)) },
    };
  }

  return { DEFAULTS, readSheets, parse, forecast, forecastOne, buildLp, solve, decode, simulate, rollForward, plan, availWeek };
});
