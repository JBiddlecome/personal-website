// Page logic: load a workbook, send it to the planner worker, draw the result.
// All planning maths lives in planner.js; nothing here changes a number.
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DAY = 864e5;
const int = (n) => Math.round(n).toLocaleString('en-US');
const money = (n) => (n < -0.5 ? '-' : '') + '$' + int(Math.abs(n));
const moneyShort = (n) => (Math.abs(n) >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e4 ? '$' + Math.round(n / 1e3) + 'K' : money(n));
const day = (iso, weekday) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(weekday ? { weekday: 'short' } : {}) });
const sum = (a) => a.reduce((x, y) => x + y, 0);
// Categorical order from a palette checked for color-blind separation; assigned by vendor position, never re-used.
const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];

const state = { sheets: null, name: '', edited: false, settings: {}, result: null, hidden: new Set(), salesHidden: new Set(), salesWh: '', openWeeks: new Set(), tab: null, day: 0, playing: false, runId: 0, watch: null, timer: null, cover: null, coverId: 0, ship: null, jump: null };
const worker = new Worker('/buildv2/worker.js');

// ── Loading and running ───────────────────────────────────────────────────────
function setStatus(text, busy) {
  $('status').textContent = text;
  $('status').classList.toggle('busy', Boolean(busy));
}
function showProblem(message) {
  setStatus('');
  $('problem').hidden = false;
  $('problem-list').innerHTML = String(message).split('\n').map((m) => `<li>${esc(m)}</li>`).join('');
  $('problem').scrollIntoView({ block: 'nearest' });
}
function run() {
  if (!state.sheets) return;
  setStatus('Planning', true);
  state.cover = null; // the cover comparison belongs to the inputs it was run on
  state.coverId++;
  worker.postMessage({ id: ++state.runId, sheets: state.sheets, settings: state.settings });
}
worker.onmessage = (e) => {
  if (e.data.type === 'cover') {
    if (e.data.id !== state.coverId) return;
    $('cover-btn').disabled = false;
    if (e.data.error) { $('cover-compare-note').textContent = `The comparison stopped: ${e.data.error}`; return; }
    state.cover = e.data.result;
    renderCoverCompare();
    return;
  }
  if (e.data.id !== state.runId) return; // a newer run is already on its way
  if (e.data.error) { showProblem(e.data.error); return; }
  state.result = e.data.result;
  $('problem').hidden = true;
  setStatus(`Planned in ${(state.result.solveMs / 1000).toFixed(1)} s`);
  render();
};
worker.onerror = (e) => showProblem(`The planner stopped: ${e.message}`);

function loadBytes(buffer, name) {
  try {
    state.sheets = Planner.readSheets(XLSX, new Uint8Array(buffer));
  } catch (_) {
    showProblem(`"${name}" could not be read as an Excel workbook (.xlsx).`);
    return false;
  }
  openSalesWeeks(state.sheets);
  isoDates(state.sheets);
  state.name = name;
  state.edited = false;
  state.loaded = JSON.parse(JSON.stringify(state.sheets)); // as read, for "Undo changes on this page" in Settings
  state.tab = state.tab && state.sheets[state.tab] ? state.tab : Object.keys(state.sheets)[0];
  $('empty').hidden = true;
  showSource();
  renderSheets();
  run();
  return true;
}
function showSource() {
  const at = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  $('source').textContent = `${state.name}, read at ${at}${state.watch ? ', re-read on every save' : ''}${state.edited ? ', edited on this page' : ''}`;
}

$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) { stopWatching(); loadBytes(await file.arrayBuffer(), file.name); }
  e.target.value = '';
});
function stopWatching() { clearInterval(state.watch); state.watch = null; }
$('watch-btn').addEventListener('click', async () => {
  if (!window.showOpenFilePicker) { setStatus('Watching a file needs Chrome or Edge. Upload the workbook instead.'); return; }
  const [handle] = await window.showOpenFilePicker({ types: [{ description: 'Excel workbook', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } }] }).catch(() => []);
  if (!handle) return;
  stopWatching();
  let seen = 0;
  const check = async () => {
    try {
      const file = await handle.getFile();
      if (file.lastModified === seen || !file.size) return;
      seen = loadBytes(await file.arrayBuffer(), file.name) ? file.lastModified : 0;
    } catch (_) { /* Excel is in the middle of saving; the next check picks it up */ }
  };
  state.watch = setInterval(check, 1500);
  check();
});
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('drop').hidden = false; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  const file = e.dataTransfer.files[0];
  if (file) { stopWatching(); loadBytes(await file.arrayBuffer(), file.name); }
});
$('whatif').addEventListener('change', (e) => { state.settings[e.target.name] = Number(e.target.value); run(); });
$('cover-form').addEventListener('change', (e) => { state.settings.coverQ = e.target.value === '' ? null : Number(e.target.value); run(); });

// ── Shared pieces ─────────────────────────────────────────────────────────────
const vendorColor = (r, id) => { const i = r.vendors.findIndex((v) => v.id === id); return i < 0 ? '#4a5468' : PALETTE[i % PALETTE.length]; };
const chip = (r, a) => (a.kind === 'transfer'
  ? '<span class="chip transfer"><i></i>Transfer</span>'
  : `<span class="chip"><i style="--c:${vendorColor(r, a.vendor)}"></i>${esc(a.vendor)}</span>`);
const product = (r, id) => r.products.find((p) => p.id === id) || { id, desc: '' };
const lines = (r, a) => a.lines.map((x) => `<div>${int(x.qty)} × ${esc(x.product)} <span class="muted">${esc(product(r, x.product).desc)}</span></div>`).join('');
const loadText = (a) => (a.containers ? `${a.containers} container${a.containers > 1 ? 's' : ''}` : a.pallets ? `${a.pallets} pallet${a.pallets > 1 ? 's' : ''}` : 'Loose');
// The date the plan counts on, with the supplier's quoted date beside it when cover makes them differ.
const lands = (a) => day(a.arriveDate) + (a.quotedDate && a.quotedDate !== a.arriveDate ? ` <span class="muted">quoted ${day(a.quotedDate)}</span>` : '');
function why(r, a) {
  const rows = r.rows.filter((x) => x.action === a.id);
  const left = rows.filter((x) => x.stockBefore != null).map((x) => `${int(x.stockBefore)} ${x.product} (${x.weeksBefore.toFixed(1)} wks)`);
  const lead = Math.round((Date.parse(a.arriveDate) - Date.parse(a.orderDate)) / DAY);
  if (rows[0].afterHorizon) return `Lands after week ${r.weeks}. It is placed now because it takes ${lead} days to arrive.`;
  const stock = left.length ? `${a.to} is down to ${left.join(' and ')} when this lands.` : '';
  if (a.kind === 'transfer') return `${a.from} has stock to spare. ${stock}`;
  const v = r.vendors.find((x) => x.id === a.vendor);
  return `${stock}${v && v.mult > 1 && !v.container ? ' Nothing cheaper can get there in time.' : ''}`;
}

// When sales were entered for weeks after the stock count, say so: the plan no longer starts from the counts as typed.
function rolledText(r) {
  const k = r.rolled;
  if (!k) return '';
  const weeks = k.weeks === 1 ? 'week' : `${k.weeks} weeks`;
  return `Stock is rolled forward from the ${day(k.countDate)} count through the last ${weeks} of entered sales: `
    + `the ${k.placed.length} orders and transfers planned for ${k.weeks === 1 ? 'that week' : 'those weeks'} are assumed placed, and ${int(k.unitsSold)} units sold`
    + `${k.unitsLost >= 0.5 ? `, ${int(k.unitsLost)} sales were lost` : ''}${k.backlog >= 0.5 ? ` and ${int(k.backlog)} are on backorder` : ''}. `
    + `The plan starts ${day(r.today, true)}.`;
}

// ── Lead: headline, summary sentence, profit table ────────────────────────────
function renderLead(r) {
  const t = r.totals;
  const end = r.weekStarts[r.weeks - 1];
  const containers = sum(r.actions.map((a) => a.containers));
  const premiumUnits = sum(r.actions.filter((a) => a.premium > 0).map((a) => sum(a.lines.map((x) => x.qty))));
  const moved = sum(r.actions.filter((a) => a.kind === 'transfer').map((a) => sum(a.lines.map((x) => x.qty))));
  $('headline').textContent = `A ${r.weeks}-week buying plan that earns ${moneyShort(t.profit)}`;
  // Which product loses the most sales, and the earliest any supplier could land it.
  const lostBy = {};
  for (const [key, weeks] of Object.entries(r.series)) lostBy[key.split('|')[0]] = (lostBy[key.split('|')[0]] || 0) + sum(weeks.map((w) => w.lost));
  const [worst, worstLost] = Object.entries(lostBy).sort((x, y) => y[1] - x[1])[0] || [];
  let lost = '';
  if (t.unitsLost >= 1) {
    // Counted date of an order placed today: quoted lead time plus the lane's cover.
    const leads = r.lanes.filter((l) => r.vendors.find((v) => v.id === l.vendor).supplies.includes(worst)).map((l) => l.leadDays + 7 * l.late[0]);
    const soonest = new Date(Date.parse(r.today) + Math.min(...leads) * DAY).toISOString().slice(0, 10);
    lost = ` <b>${int(t.unitsLost)} sales</b> are still lost, ${int(worstLost)} of them ${esc(worst)} (${esc(product(r, worst).desc)}), which the plan cannot count on any supplier landing before ${day(soonest)}.`;
  }
  const eventUnits = sum(r.events.map((e) => e.units));
  const told = r.notices.filter((n) => n.matched);
  const noticeCost = r.before.profit - r.totals.profit;
  const notices = told.length ? ` <b>${told.length} delay notice${told.length > 1 ? 's are' : ' is'}</b> built in. Left alone ${told.length > 1 ? 'they' : 'it'} would cost ${money(sum(told.map((n) => n.options[0].cost)))}; with the responses in use ${told.length > 1 ? 'they cost' : 'it costs'} ${noticeCost < 50 ? 'nothing' : money(noticeCost)} (<a href="#notices">see the options</a>).` : '';
  $('lead-text').innerHTML = (r.rolled ? `${esc(rolledText(r))} ` : '') + `From ${day(r.today)} to ${day(new Date(Date.parse(end) + 6 * DAY).toISOString().slice(0, 10))} the plan fills <b>${(100 * t.unitsSold / t.demand).toFixed(1)}%</b> of forecast demand${eventUnits >= 1 ? `, which includes <b>${int(eventUnits)} units</b> from sales events` : ''}. `
    + `It orders <b>${containers} containers</b>, buys <b>${int(premiumUnits)} units</b> from faster, dearer suppliers to cover the weeks before containers land, and moves <b>${int(moved)} units</b> between warehouses.${lost}${notices}`;
  const row = (label, value, note, cls) => `<tr${cls ? ` class="${cls}"` : ''}><td>${label}</td><td>${value}</td><td>${note}</td></tr>`;
  $('pnl').innerHTML = row('Sales', money(t.revenue), `${int(t.unitsSold)} units sold of ${int(t.demand)} forecast`)
    + row('Cost of the goods sold', money(-t.cogs), 'at the container cost on the Products sheet')
    + row('Freight', money(-t.freight), `containers, LTL and transfers landing in the ${r.weeks} weeks`)
    + row('Premium for faster suppliers', money(-t.premium), 'what was paid above container cost')
    + row('Holding stock', money(-t.holding), `${(r.read.holdPctMonth * 100).toFixed(1)}% of unit cost a month on warehouse stock`)
    + row('Cost of cash', money(-t.cashCost), `${(r.read.cashPctMonth * 100).toFixed(1)}% a month on deposits and balances paid before goods land`)
    + row('Profit', money(t.profit), `Doing nothing earns ${moneyShort(r.baseline.profit)} and loses ${int(r.baseline.unitsLost)} sales. Orders in this plan commit ${moneyShort(r.committed.goods)} of goods and ${moneyShort(r.committed.freight)} of freight.`, 'total');
}

// ── This week's orders ────────────────────────────────────────────────────────
function renderNow(r) {
  const now = r.actions.filter((a) => a.week === 1);
  $('now-note').textContent = now.length
    ? `${now.length} orders and transfers for the week of ${day(r.today, true)}: ${money(sum(now.map((a) => a.goods)))} of goods, ${money(sum(now.map((a) => a.deposit)))} due now as container deposits, ${money(sum(now.map((a) => a.freight)))} of freight.`
    : 'Nothing needs ordering this week.';
  $('now-list').innerHTML = now.map((a) => `<div class="now-item">
    <div>${chip(r, a)} <span class="muted">to</span> ${esc(a.to)}</div>
    <div class="now-what">${a.lines.map((x) => `${int(x.qty)} × ${esc(x.product)} ${esc(product(r, x.product).desc)}`).join(', ')} <span class="muted">(${loadText(a).toLowerCase()}, lands</span> ${lands(a)}<span class="muted">)</span></div>
    <div class="now-cost">${money(a.goods + a.freight)}</div>
    <div class="now-why">${esc(why(r, a))}</div>
  </div>`).join('');
}

// ── The plan table ────────────────────────────────────────────────────────────
function renderPlan(r) {
  const vendors = [...new Set(r.actions.map((a) => a.vendor))];
  const places = [...new Set(r.actions.map((a) => a.to))];
  const toggle = (key, html) => `<button type="button" data-key="${esc(key)}" aria-pressed="${!state.hidden.has(key)}">${html}</button>`;
  $('filters').innerHTML = vendors.map((v) => toggle(`v:${v}`, chip(r, { kind: v === 'Transfer' ? 'transfer' : 'order', vendor: v }))).join('')
    + '<span class="gap"></span>' + places.map((p) => toggle(`w:${p}`, `to ${esc(p)}`)).join('');
  const shown = r.actions.filter((a) => !state.hidden.has(`v:${a.vendor}`) && !state.hidden.has(`w:${a.to}`));
  let html = '<thead><tr><th>Supplier</th><th>Route</th><th>What</th><th>Load</th><th>Lands</th><th class="num">Goods</th><th class="num">Freight</th><th>Why</th></tr></thead>';
  // One tbody per week. Weeks start collapsed; the header row is a button that opens them.
  for (let week = 1; week <= r.weeks; week++) {
    const acts = shown.filter((a) => a.week === week);
    if (!acts.length) continue;
    const open = state.openWeeks.has(week);
    const who = [...new Set(acts.map((a) => a.vendor))].map((v) => chip(r, { kind: v === 'Transfer' ? 'transfer' : 'order', vendor: v })).join('');
    html += `<tbody><tr class="week"><td colspan="8"><button type="button" class="week-toggle" data-week="${week}" aria-expanded="${open}">`
      + `<span class="week-name">Week ${week}: order by ${day(r.weekStarts[week - 1], true)}</span>`
      + `<span class="week-sum">${acts.length} line${acts.length > 1 ? 's' : ''}, ${money(sum(acts.map((a) => a.goods + a.freight)))}</span><span class="week-who">${who}</span></button></td></tr>`;
    for (const a of acts) {
      const later = Date.parse(a.arriveDate) >= Date.parse(r.today) + r.weeks * 7 * DAY;
      html += `<tr${open ? '' : ' hidden'}><td>${chip(r, a)}</td><td>${esc(a.kind === 'transfer' ? a.from : a.origin.replace(/\s*\(.*\)/, ''))} <span class="muted">to</span> ${esc(a.to)}</td><td class="what">${lines(r, a)}</td>`
        + `<td>${loadText(a)}</td><td${later ? ' class="later"' : ''}>${lands(a)}</td><td class="num">${a.goods ? money(a.goods) : ''}</td><td class="num">${a.freight ? money(a.freight) : 'Free'}</td><td class="why">${esc(why(r, a))}</td></tr>`;
    }
    html += '</tbody>';
  }
  $('plan-table').innerHTML = html;
}
$('plan-table').addEventListener('click', (e) => {
  const b = e.target.closest('.week-toggle');
  if (!b) return;
  const week = Number(b.dataset.week);
  const open = !state.openWeeks.has(week);
  if (open) state.openWeeks.add(week); else state.openWeeks.delete(week);
  b.setAttribute('aria-expanded', open);
  b.closest('tbody').querySelectorAll('tr:not(.week)').forEach((tr) => { tr.hidden = !open; });
});
$('filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (state.hidden.has(b.dataset.key)) state.hidden.delete(b.dataset.key); else state.hidden.add(b.dataset.key);
  renderPlan(state.result);
});

function download(name, type, data) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('csv-btn').addEventListener('click', () => {
  const r = state.result;
  const head = ['week', 'order_by', 'action', 'supplier', 'from', 'to', 'product', 'description', 'quantity', 'load', 'ships', 'quoted_arrival', 'plan_counts_on', 'unit_cost_usd', 'goods_usd', 'order_freight_usd', 'order_deposit_usd', 'why'];
  const cell = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const body = r.rows.map((x) => {
    const a = r.actions.find((act) => act.id === x.action);
    return [x.week, x.orderDate, x.kind, x.vendor, x.from, x.to, x.product, x.description, x.qty, loadText(a), x.shipDate, x.quotedDate, x.arriveDate, x.unitCost.toFixed(2), x.goods.toFixed(2), x.actionFreight.toFixed(2), x.deposit.toFixed(2), why(r, a)].map(cell).join(',');
  });
  download(`buying-plan-${r.today}.csv`, 'text/csv', [head.join(','), ...body].join('\r\n'));
});

// ── Map and timeline ──────────────────────────────────────────────────────────
// Where to draw each place: matched on the vendor origin or warehouse name. [pattern, lon, lat, label side, label dy]
const PLACES = [
  [/mississauga/i, -79.6, 43.6, 1, 4], [/calgary/i, -114.1, 51.0, -1, 4], [/san diego/i, -117.2, 32.7, -1, 14],
  [/vietnam/i, 106.7, 20.8, 1, 4], [/china/i, 121.5, 31.2, 1, 4], [/ontario/i, -74.0, 47.6, 1, 0],
  [/california/i, -121.9, 37.6, -1, 0], [/us local|united states|usa/i, -97.0, 37.0, 1, 16],
];
const mapState = { ships: [], sites: {} };
function placeOf(text, i) {
  const hit = PLACES.find((p) => p[0].test(text));
  const L = self.LAND;
  if (!hit) return { x: 420 + (i % 4) * 60, y: L.H - 24 - (i % 3) * 18, side: 1, dy: 4 }; // unknown place: parked mid-ocean
  const lon = hit[1] < 0 ? hit[1] + 360 : hit[1];
  return { x: (lon - L.L0) / (L.L1 - L.L0) * L.W, y: (L.B1 - hit[2]) / (L.B1 - L.B0) * L.H, side: hit[3], dy: hit[4] };
}
// A curved lane: quadratic bezier bowed north, so Pacific routes read like shipping lanes.
function curve(a, b, bend) {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - dist * bend };
  return { a, b, c, d: `M${a.x.toFixed(1)},${a.y.toFixed(1)}Q${c.x.toFixed(1)},${c.y.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
    at: (t) => ({ x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x, y: (1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y }) };
}
function renderMap(r) {
  const L = self.LAND;
  const dayOf = (iso) => (Date.parse(iso) - Date.parse(r.today)) / DAY;
  const origins = {}; // one marker per supplier location, listing the vendors there
  r.vendors.forEach((v, i) => { const key = (PLACES.find((p) => p[0].test(v.origin)) || [v.origin])[0]; (origins[key] = origins[key] || { at: placeOf(v.origin, i), vendors: [], name: v.origin.replace(/\s*\(.*/, '') }).vendors.push(v.id); });
  const whAt = Object.fromEntries(r.warehouses.map((w, i) => [w.name, placeOf(w.name, i)]));
  const vendorAt = (id) => { const v = r.vendors.find((x) => x.id === id); return v ? placeOf(v.origin, 0) : null; };
  const contents = (ls) => ls.map((x) => `${int(x.qty)} ${x.product}`).join(' + ');

  const ships = r.actions.map((a) => {
    const from = a.kind === 'transfer' ? whAt[a.from] : vendorAt(a.vendor);
    const vi = r.vendors.findIndex((v) => v.id === a.vendor);
    return { a, color: a.kind === 'transfer' ? '#4a5468' : vendorColor(r, a.vendor), path: curve(from, whAt[a.to], a.kind === 'transfer' ? -0.12 : 0.14 + 0.04 * (vi % 3)),
      t0: dayOf(a.orderDate), t1: dayOf(a.shipDate), t2: dayOf(a.arriveDate), big: a.containers > 0, what: contents(a.lines), key: `${a.vendor}>${a.from}>${a.to}`, transfer: a.kind === 'transfer' };
  });
  // Stock already on its way when the plan starts (Inventory sheet). Shown from 45 days before its arrival date.
  const inbound = {};
  for (const x of r.inbound) {
    const transfer = (x.from.match(/^Transfer from (.+)$/) || [])[1];
    const v = transfer ? null : [...r.vendors].sort((p, q) => q.id.length - p.id.length).find((p) => x.from.includes(p.id));
    if (!v && !whAt[transfer]) continue;
    const key = `${transfer || v.id}>${x.to}>${x.eta}`;
    (inbound[key] = inbound[key] || { v, transfer, to: x.to, eta: x.eta, quoted: x.quoted, delayed: x.delayed, lines: [] }).lines.push({ product: x.product, qty: x.qty });
  }
  for (const s of Object.values(inbound)) {
    if (s.transfer) {
      ships.push({ a: { vendor: 'Transfer', kind: 'transfer', from: s.transfer, to: s.to, lines: s.lines, arriveDate: s.eta, goods: 0, freight: 0, already: true }, color: '#4a5468', path: curve(whAt[s.transfer], whAt[s.to], -0.12),
        t0: -1e9, t1: dayOf(s.eta) - 7, t2: dayOf(s.eta), big: false, what: contents(s.lines), key: `Transfer>${s.transfer}>${s.to}`, transfer: true });
      continue;
    }
    // A delayed shipment sails on its quoted dates and waits at the port of entry until its new date.
    const port = s.delayed ? Math.min(dayOf(s.quoted), dayOf(s.eta)) : dayOf(s.eta);
    ships.push({ a: { vendor: s.v.id, kind: 'order', to: s.to, lines: s.lines, arriveDate: s.eta, quotedDate: s.quoted, delayed: s.delayed, goods: 0, freight: 0, already: true }, color: vendorColor(r, s.v.id), path: curve(placeOf(s.v.origin, 0), whAt[s.to], 0.2),
      t0: -1e9, t1: port - 45, port, t2: dayOf(s.eta), big: Boolean(s.v.container), what: contents(s.lines), key: `${s.v.id}>${s.v.id}>${s.to}`, transfer: false });
  }
  const lanes = Object.values(Object.fromEntries(ships.map((s) => [s.key, s])));
  // A stable id per shipment, so a followed shipment stays followed when the plan re-runs (if it still exists).
  for (const s of ships) s.id = `${s.key}|${s.a.arriveDate}|${s.what}`;
  mapState.ships = ships;
  mapState.whAt = whAt;

  $('map-svg').setAttribute('viewBox', `0 0 ${L.W} ${L.H}`);
  $('map-svg').innerHTML = `<path class="land" d="${L.d}"/>`
    + lanes.map((s) => `<path class="lane${s.transfer ? ' transfer' : ''}" data-key="${esc(s.key)}" d="${s.path.d}" stroke="${s.color}"/>`).join('')
    + Object.values(origins).map((o) => `<circle cx="${o.at.x}" cy="${o.at.y}" r="4" fill="#fff" stroke="#131a2b" stroke-width="1.5"/>`
      + `<text x="${o.at.x + 9 * o.at.side}" y="${o.at.y + o.at.dy}" text-anchor="${o.at.side > 0 ? 'start' : 'end'}">${esc(o.vendors.join(', '))} <tspan class="sub">${esc(o.name)}</tspan></text>`).join('')
    + '<g id="map-live"></g>';
  $('lead-note').innerHTML = `Dot: typical delay for an order placed that week. Bar: 1 in 10 to 9 in 10 of past shipments from the same origin in the same season (Lunar New Year inside the order-to-arrival window, or not).`
    + (ships.some((s) => s.transfer) ? ' <span class="chip transfer"><i></i>Transfer</span> dashed routes on the map move stock between warehouses.' : '');
  $('week-slider').max = r.weeks * 7;
  state.day = Math.min(state.day, r.weeks * 7);
  drawDay(true);
}
// Vendor Lead Time panel: for an order placed the week the map shows, the season it falls in decides the delay.
function renderLeadTimes(r, start) {
  const lny = r.settings.lunarNewYear || [];
  const rows = (r.leadTimes || []).map((lt) => {
    const end = new Date(Date.parse(start) + lt.leadDays * DAY).toISOString().slice(0, 10);
    const peak = lt.affected && lny.some((x) => x >= start && x <= end);
    return { lt, peak, s: peak ? lt.peak : lt.normal };
  });
  const max = Math.max(7, ...rows.flatMap((x) => [x.lt.normal.hi, x.lt.peak.hi])); // one scale for every vendor and week, so bars compare
  const at = (days) => `${(100 * Math.max(0, days) / max).toFixed(1)}%`;
  const days = (n) => `${Math.round(n)} day${Math.round(n) === 1 ? '' : 's'}`;
  $('lead-table').innerHTML = `<thead><tr><th>Vendor</th><th class="num">Standard lead</th><th class="num">Average delay</th><th>Ordered week of ${day(start)} <span class="muted">(scale 0 to ${Math.round(max)} days)</span></th></tr></thead><tbody>`
    + rows.map(({ lt, peak, s }) => {
      const v = r.vendors.find((x) => x.id === lt.id);
      const predicted = s.n
        ? `<span class="range${peak ? ' peak' : ''}"><span class="bar" style="left:${at(s.lo)};width:calc(${at(s.hi)} - ${at(s.lo)})"></span><span class="mid" style="left:${at(s.typical)};--c:${vendorColor(r, lt.id)}"></span></span>`
          + `${days(s.typical)} <span class="muted">(${Math.round(Math.max(0, s.lo))} to ${days(s.hi)}, ${s.n} shipments)</span>${peak ? '<span class="tag bad-tag">Lunar New Year</span>' : ''}`
        : '<span class="muted">No delay history</span>';
      return `<tr><td>${chip(r, { kind: 'order', vendor: lt.id })} <span class="muted">${esc(v.origin)}</span></td><td class="num">${lt.leadDays} days</td>`
        + `<td class="num">${lt.n ? `${days(lt.avg)} <span class="muted">(${lt.n})</span>` : '<span class="muted">none</span>'}</td><td class="predict">${predicted}</td></tr>`;
    }).join('') + '</tbody>';
}
function drawDay(withTable) {
  const r = state.result;
  const d = state.day;
  const week = Math.min(r.weeks, Math.floor(d / 7) + 1);
  $('week-slider').value = d;
  $('week-label').textContent = `Week ${week} of ${r.weeks}, ${day(new Date(Date.parse(r.today) + Math.floor(d) * DAY).toISOString().slice(0, 10), true)}`;
  renderLeadTimes(r, r.weekStarts[week - 1]);
  // A followed shipment (picked in the table) is the only one drawn, and its route is the only one not faded.
  const sel = mapState.ships.find((s) => s.id === mapState.selected) || null;
  if (!sel) mapState.selected = null;
  document.querySelectorAll('#map-svg .lane').forEach((p) => {
    p.classList.toggle('dim', Boolean(sel) && p.dataset.key !== sel.key);
    p.classList.toggle('focus', Boolean(sel) && p.dataset.key === sel.key);
  });
  const live = (sel ? [sel] : mapState.ships).filter((s) => d >= s.t0 && d <= s.t2);
  let html = '';
  let late = '';
  // Small shipments first so containers and their labels sit on top.
  for (const s of [...live].sort((x, y) => x.big - y.big)) {
    if (d < s.t1) { html += `<circle class="ring" cx="${s.path.a.x}" cy="${s.path.a.y}" r="${s.big ? 8 : 5.5}" stroke="${s.color}"/>`; continue; }
    const end = s.port ?? s.t2;
    const p = s.path.at(end > s.t1 ? Math.min(1, (d - s.t1) / (end - s.t1)) : 1);
    html += `<circle class="dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${s.big ? 6.5 : 4}" fill="${s.color}"/>`;
    // Delayed labels go below the dot (clear of the warehouse label), flip left near the right edge, and are drawn last.
    const left = s.a.delayed && p.x > 0.7 * self.LAND.W;
    if (s.a.delayed) late += `<text class="late" x="${(p.x + (left ? -10 : 10)).toFixed(1)}" y="${(p.y + 22).toFixed(1)}"${left ? ' text-anchor="end"' : ''}>${esc(s.what)} <tspan class="sub">lands ${day(s.a.arriveDate)}</tspan></text>`;
    else if (s.big || sel) html += `<text x="${(p.x + 10).toFixed(1)}" y="${(p.y - 8).toFixed(1)}">${esc(s.what)} <tspan class="sub">lands ${day(s.a.arriveDate)}</tspan></text>`;
  }
  for (const w of r.warehouses) {
    const at = mapState.whAt[w.name];
    const used = r.space[w.name][week - 1];
    const share = Math.min(1, used / w.cap);
    html += `<rect class="gauge-bg" x="${at.x - 5}" y="${at.y - 22}" width="10" height="26" rx="2"/><rect class="gauge" x="${at.x - 5}" y="${(at.y + 4 - 26 * share).toFixed(1)}" width="10" height="${(26 * share).toFixed(1)}" rx="2"/>`
      + `<text class="site" x="${at.x + 12 * at.side}" y="${at.y - 14 + at.dy}" text-anchor="${at.side > 0 ? 'start' : 'end'}">${esc(w.name)} <tspan class="sub">${Math.round(100 * used / w.cap)}% full</tspan></text>`;
  }
  $('map-live').innerHTML = html + late;
  // A red box around each delayed shipment's label, sized to the text once it is drawn.
  for (const t of $('map-live').querySelectorAll('text.late')) {
    const b = t.getBBox();
    t.insertAdjacentHTML('beforebegin', `<rect class="late-box" x="${(b.x - 4).toFixed(1)}" y="${(b.y - 2).toFixed(1)}" width="${(b.width + 8).toFixed(1)}" height="${(b.height + 4).toFixed(1)}" rx="3"/>`);
  }
  if (!withTable) return;
  const stage = (s) => {
    if (d < s.t0) return `Not ordered yet; order by ${day(s.a.orderDate)}`;
    if (d > s.t2) return `Landed in ${s.a.to}`;
    if (s.a.delayed && d >= s.port) return 'Delayed at the port of entry';
    if (s.a.already) return 'Already ordered';
    const v = r.vendors.find((x) => x.id === s.a.vendor);
    return d >= s.t1 ? 'On its way' : v && v.prebuilt ? 'Held at the factory' : 'Being made';
  };
  // Following a shipment keeps its row in the table even before it is ordered and after it lands.
  const rows = (sel ? [sel] : live.sort((x, y) => x.t2 - y.t2)).map((s) => `<tr class="pick${s === sel ? ' picked' : ''}${s.a.delayed ? ' late' : ''}" data-ship="${esc(s.id)}" tabindex="0" aria-pressed="${s === sel}">`
    + `<td>${chip(r, s.a)}</td><td>${s.transfer ? `${esc(s.a.from)} <span class="muted">to</span> ` : ''}${esc(s.a.to)}</td><td>${esc(s.what)}</td><td>${stage(s)}</td>`
    + `<td>${s.a.delayed ? `<b class="bad">Delayed:</b> ${day(s.a.arriveDate)} <span class="muted">(quoted ${day(s.a.quotedDate)})</span>` : day(s.a.arriveDate)}</td><td class="num">${s.a.goods ? money(s.a.goods) : ''}</td><td class="num">${s.a.freight ? money(s.a.freight) : ''}</td></tr>`);
  $('moving-table').innerHTML = `<thead><tr><th>Supplier</th><th>To</th><th>What</th><th>Stage in week ${week}</th><th>Lands</th><th class="num">Goods</th><th class="num">Freight</th></tr></thead><tbody>`
    + (rows.join('') || '<tr><td colspan="7" class="muted">Nothing on order or in transit this week.</td></tr>') + '</tbody>';
  $('map-focus').innerHTML = sel
    ? `<span>Following ${chip(r, sel.a)} ${sel.transfer ? `${esc(sel.a.from)} to ` : 'to '}${esc(sel.a.to)}: ${esc(sel.what)}, lands ${day(sel.a.arriveDate)}. Step or play to follow it.</span><button type="button" id="map-focus-clear">Show all shipments</button>`
    : '<span class="muted">Select a shipment in the table to follow it on its own.</span>';
}
// Pick a row to follow that shipment; pick it again (or "Show all shipments") to see everything.
function followShip(id) {
  mapState.selected = mapState.selected === id ? null : id;
  drawDay(true);
  const row = id && document.querySelector(`#moving-table tr[data-ship="${CSS.escape(id)}"]`);
  if (row && mapState.selected) row.focus();
}
$('moving-table').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-ship]'); if (tr) followShip(tr.dataset.ship); });
$('moving-table').addEventListener('keydown', (e) => {
  const tr = e.target.closest('tr[data-ship]');
  if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); followShip(tr.dataset.ship); }
});
$('map-focus').addEventListener('click', (e) => { if (e.target.id === 'map-focus-clear') followShip(null); });
$('week-slider').addEventListener('input', (e) => { state.day = Number(e.target.value); drawDay(true); });
// Arrows jump to the start of the previous or next week, pausing playback.
function stepWeek(dir) {
  if (!state.result) return;
  state.playing = false;
  $('play-btn').textContent = 'Play';
  const week = dir > 0 ? Math.floor(state.day / 7) + 1 : Math.ceil(state.day / 7) - 1;
  state.day = Math.max(0, Math.min((state.result.weeks - 1) * 7, week * 7)); // stop on the last week's Monday
  drawDay(true);
}
$('prev-btn').addEventListener('click', () => stepWeek(-1));
$('next-btn').addEventListener('click', () => stepWeek(1));
$('play-btn').addEventListener('click', () => {
  state.playing = !state.playing;
  $('play-btn').textContent = state.playing ? 'Pause' : 'Play';
  if (!state.playing) { drawDay(true); return; }
  const max = state.result.weeks * 7;
  if (state.day >= max) state.day = 0;
  let last = performance.now();
  const step = (now) => {
    if (!state.playing) return;
    const before = Math.floor(state.day / 7);
    // The first frame's timestamp can be earlier than the click, so never step backwards (below day 0).
    state.day = Math.min(max, state.day + Math.max(0, now - last) / 1000 * 12); // 12 plan-days a second
    last = now;
    drawDay(Math.floor(state.day / 7) !== before);
    if (state.day >= max) { state.playing = false; $('play-btn').textContent = 'Play'; drawDay(true); return; }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
});

// ── Charts ────────────────────────────────────────────────────────────────────
// A plain line chart as an SVG string. `tips` holds one hover text per point; see the mousemove handler below.
function lineChart({ values, ref, refLabel, marks, tips, w, h, pad, xLabels }) {
  const top = Math.max(...values, ref || 0) * 1.08 || 1;
  const x = (i) => pad.l + (i / (values.length - 1)) * (w - pad.l - pad.r);
  const y = (v) => pad.t + (1 - v / top) * (h - pad.t - pad.b);
  let s = `<svg viewBox="0 0 ${w} ${h}" class="hover" data-x0="${pad.l}" data-x1="${w - pad.r}" data-w="${w}" data-tips="${esc(JSON.stringify(tips))}">`;
  s += `<line class="axis" x1="${pad.l}" x2="${w - pad.r}" y1="${y(0)}" y2="${y(0)}"/>`;
  if (xLabels) {
    for (const [i, text] of xLabels) s += `<text class="tick" x="${x(i)}" y="${h - 4}" text-anchor="middle">${esc(text)}</text>`;
    s += `<text class="tick" x="${pad.l - 6}" y="${y(0) + 4}" text-anchor="end">0</text><text class="tick" x="${pad.l - 6}" y="${y(top / 1.08) + 4}" text-anchor="end">${int(top / 1.08)}</text>`;
  }
  if (ref != null) s += `<line class="ref" x1="${pad.l}" x2="${w - pad.r}" y1="${y(ref)}" y2="${y(ref)}"/>` + (refLabel ? `<text class="tick" x="${w - pad.r}" y="${y(ref) - 5}" text-anchor="end">${esc(refLabel)}</text>` : '');
  s += `<path class="line" d="M${values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('L')}"/>`;
  for (const i of marks || []) s += `<rect class="lost" x="${(x(i) - 2).toFixed(1)}" y="${y(0) - 5}" width="4" height="5"/>`;
  return s + `<line class="cursor" y1="${pad.t}" y2="${y(0)}" visibility="hidden"/></svg>`;
}
const tip = $('tip');
document.addEventListener('mousemove', (e) => {
  const svg = e.target.closest && e.target.closest('svg.hover');
  if (!svg) { tip.hidden = true; document.querySelectorAll('svg.hover .cursor[visibility=visible]').forEach((c) => c.setAttribute('visibility', 'hidden')); return; }
  const tips = svg._tips || (svg._tips = JSON.parse(svg.dataset.tips));
  const box = svg.getBoundingClientRect();
  const { x0, x1, w } = svg.dataset;
  const vx = (e.clientX - box.left) / box.width * w;
  const i = Math.max(0, Math.min(tips.length - 1, Math.round((vx - x0) / (x1 - x0) * (tips.length - 1))));
  const cx = Number(x0) + i / (tips.length - 1) * (x1 - x0);
  const cursor = svg.querySelector('.cursor');
  cursor.setAttribute('x1', cx); cursor.setAttribute('x2', cx); cursor.setAttribute('visibility', 'visible');
  tip.textContent = tips[i];
  tip.hidden = false;
  tip.style.left = Math.min(window.innerWidth - 280, e.clientX + 14) + 'px';
  tip.style.top = (e.clientY + 16) + 'px';
});

function renderSpace(r) {
  const xLabels = r.weekStarts.map((d, i) => [i, day(d)]).filter(([i]) => i % 6 === 0 || i === r.weeks - 1).filter(([i], k, a) => i !== r.weeks - 1 || i - a[k - 1][0] > 3);
  $('space-charts').innerHTML = r.warehouses.map((w) => {
    const used = r.space[w.name];
    const peak = Math.max(...used);
    return `<div class="chart"><h3>${esc(w.name)}</h3><p>Peaks at ${Math.round(100 * peak / w.cap)}% full in the week of ${day(r.weekStarts[used.indexOf(peak)])}</p>`
      + lineChart({ values: used, ref: w.cap, refLabel: `${int(w.cap)} cu ft usable`, w: 380, h: 170, pad: { l: 40, r: 8, t: 18, b: 20 }, xLabels,
        tips: used.map((v, i) => `Week of ${day(r.weekStarts[i])}\n${int(v)} cu ft in use, ${Math.round(100 * v / w.cap)}% of the space`) }) + '</div>';
  }).join('');
}

function renderStock(r) {
  let html = '<thead><tr><th>Warehouse</th><th>Sales history</th><th class="num">Baseline a week</th><th class="num">On hand</th><th class="num">Buffer</th><th>Planned stock, 26 weeks</th><th class="num">Lost sales</th><th>How the forecast was read</th></tr></thead><tbody>';
  const all = r.settings.leaveOut.filter((e) => !e.product && !e.warehouse && r.historyWeeks.includes(e.weekEnd));
  const everywhere = new Set(all.map((e) => e.why));
  $('stock-out-note').textContent = all.length ? ` Left out for every product: ${all.map((e) => `week ending ${day(e.weekEnd)} (${e.why})`).join(', ')}.` : '';
  for (const p of r.products) {
    html += `<tr class="group"><td colspan="8">${esc(p.id)} ${esc(p.desc)}</td></tr>`;
    for (const w of r.warehouses) {
      const key = `${p.id}|${w.name}`;
      const f = r.forecast[key];
      const weeks = r.series[key];
      const n = f.history.length;
      const top = Math.max(...f.history, f.level, 1);
      const hist = f.history.map((v, i) => {
        const dropped = f.out[i] === 'no stock';
        const shown = dropped ? f.level : v;
        return `<rect class="hist${dropped ? ' dropped' : f.out[i] ? ' out' : ''}" x="${(i * 9).toFixed(1)}" y="${(30 - 28 * shown / top).toFixed(1)}" width="7" height="${Math.max(1, 28 * shown / top).toFixed(1)}"><title>Week ending ${day(r.historyWeeks[i])}: ${v} sold${f.out[i] ? ` (left out: ${esc(f.out[i])})` : ''}</title></rect>`;
      }).join('');
      const flags = [];
      if (f.censoredWeeks) flags.push(`The last ${f.censoredWeeks} weeks had nothing in stock, so their zero sales are read as a stockout, not as demand.`);
      f.out.forEach((why, i) => { if (why && why !== 'no stock' && !everywhere.has(why)) flags.push(`Week ending ${day(r.historyWeeks[i])} (${f.history[i]} sold) is left out of the baseline: ${why}.${why === 'unexplained spike' ? ' Check it.' : ''}`); });
      if (Math.abs(f.trendPctPerWeek) >= 0.05 && f.level >= 6) flags.push(`Sales ${f.trendPctPerWeek > 0 ? 'rising' : 'falling'} about ${Math.abs(f.trendPctPerWeek * 100).toFixed(0)}% a week. The forecast is flat, so check it.`);
      // Upcoming events on this row, each with the lift it applies here.
      const lifts = [...new Set(f.liftWhy.slice(0, r.weeks).map((name, i) => (name ? `${name} ×${f.lifts[i]}` : '')).filter(Boolean))];
      if (lifts.length) flags.push(`On top of the baseline: ${lifts.join(', ')}.`);
      const lost = sum(weeks.map((x) => x.lost));
      html += `<tr><td>${esc(w.name)}</td><td class="hist"><svg viewBox="0 0 ${n * 9} 32" preserveAspectRatio="none">${hist}</svg></td><td class="num">${f.weekly.toFixed(1)}</td>`
        + `<td class="num">${int(f.onHand)}${f.incoming ? `<span class="flag">+${int(f.incoming)} ${f.inboundCount > 1 ? `on the way, first ${day(f.eta)}` : `on ${day(f.eta)}`}</span>` : ''}${f.backlog >= 0.5 ? `<span class="flag">${int(f.backlog)} on backorder</span>` : ''}</td><td class="num">${int(f.buffer)}</td>`
        + `<td class="spark">${lineChart({ values: weeks.map((x) => x.end), ref: f.buffer, marks: weeks.filter((x) => x.lost > 0.05).map((x) => x.week - 1), w: 260, h: 46, pad: { l: 2, r: 2, t: 4, b: 6 },
          tips: weeks.map((x) => `Week of ${day(r.weekStarts[x.week - 1])}\nStarts with ${int(x.start)}${x.arrived ? ` (${int(x.arrived)} just landed)` : ''}\nSells ${x.sold.toFixed(1)} of ${x.demand.toFixed(1)} wanted\nEnds with ${int(x.end)}${x.lost > 0.05 ? `\nLost ${x.lost.toFixed(1)} sales` : ''}`) })}</td>`
        + `<td class="num">${lost >= 0.5 ? int(lost) : ''}</td><td>${flags.map((x) => `<span class="flag">${esc(x)}</span>`).join('')}</td></tr>`;
    }
  }
  $('stock-table').innerHTML = html + '</tbody>';
}

// ── Sales events ──────────────────────────────────────────────────────────────
function renderEvents(r) {
  const weekOf = (w) => day(r.weekStarts[w - 1]);
  $('events-table').innerHTML = '<thead><tr><th>Event</th><th>Where</th><th>Dates</th><th>Planning weeks lifted</th><th class="num">Demand lift</th><th>Hot buy</th><th class="num">Units added</th></tr></thead><tbody>'
    + (r.events.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(e.where.join(', '))}</td><td>${day(e.start)} to ${day(e.end)}</td>`
      + `<td>${e.weeks.length ? e.weeks.map((w) => `week of ${weekOf(w)}`).join(', ') : '<span class="muted">outside the plan</span>'}</td>`
      + `<td class="num">×${e.lift}</td><td>${e.hot ? `${esc(e.hot)} ×${e.hotLift}` : ''}</td><td class="num">${int(e.units)}</td></tr>`).join('')
      || '<tr><td colspan="7" class="muted">The workbook has no Events sheet, so demand is the everyday baseline in every week.</td></tr>') + '</tbody>';
}

// ── Sales: the history, then the forecast, for the warehouse and products picked ──
// Stacked weekly bars; each week is { parts: [[units, class]], tip }. Hover works like lineChart (one tip per bar).
function barChart({ weeks, split, labels, xLabels, w, h, pad }) {
  const n = weeks.length;
  // Labels that would overlap go on a new row above the bars (width guessed from the 11px font).
  const ends = [];
  const placed = (labels || []).map(([i, text]) => {
    const width = text.length * 6.2;
    const x0 = Math.min(pad.l + (w - pad.l - pad.r) / n * i, w - width);
    let row = ends.findIndex((end) => end < x0);
    if (row < 0) row = ends.push(0) - 1;
    ends[row] = x0 + width + 8;
    return { x0, row, text };
  });
  pad = { ...pad, t: pad.t + 14 * ends.length };
  h += 14 * ends.length;
  const top = Math.max(...weeks.map((b) => sum(b.parts.map((p) => p[0])))) * 1.08 || 1;
  const step = (w - pad.l - pad.r) / n;
  const cx = (i) => pad.l + step * (i + 0.5);
  const y = (v) => pad.t + (1 - v / top) * (h - pad.t - pad.b);
  const bw = Math.max(1, step * 0.75);
  let s = `<svg viewBox="0 0 ${w} ${h}" class="hover" data-x0="${cx(0)}" data-x1="${cx(n - 1)}" data-w="${w}" data-tips="${esc(JSON.stringify(weeks.map((b) => b.tip)))}">`;
  weeks.forEach((b, i) => {
    let base = 0;
    for (const [v, cls] of b.parts) {
      if (v > 0) s += `<rect class="${cls}" x="${(cx(i) - bw / 2).toFixed(1)}" y="${y(base + v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(base) - y(base + v)).toFixed(1)}"/>`;
      base += v;
    }
  });
  s += `<line class="axis" x1="${pad.l}" x2="${w - pad.r}" y1="${y(0)}" y2="${y(0)}"/>`;
  if (split) s += `<line class="ref" x1="${pad.l + step * split}" x2="${pad.l + step * split}" y1="${pad.t}" y2="${y(0)}"/>`;
  for (const l of placed) s += `<text class="tick ev" x="${l.x0.toFixed(1)}" y="${pad.t - 8 - 14 * l.row}">${esc(l.text)}</text>`;
  if (xLabels) {
    for (const [i, text] of xLabels) s += `<text class="tick" x="${cx(i)}" y="${h - 4}" text-anchor="middle">${esc(text)}</text>`;
    s += `<text class="tick" x="${pad.l - 6}" y="${y(0) + 4}" text-anchor="end">0</text><text class="tick" x="${pad.l - 6}" y="${y(top / 1.08) + 4}" text-anchor="end">${int(top / 1.08)}</text>`;
  }
  return s + `<line class="cursor" y1="${pad.t}" y2="${y(0)}" visibility="hidden"/></svg>`;
}

function renderSales(r) {
  const H = r.historyWeeks.length;
  const qty = (v) => (v < 10 ? v.toFixed(1) : int(v));
  // Sales history per product and warehouse, lined up on the latest week.
  const hist = (k) => { const h = r.forecast[k].history; return r.historyWeeks.map((_, i) => h[i - (H - h.length)] || 0); };
  const ahead = (k) => r.series[k].slice(0, r.weeks).map((x, t) => {
    const base = r.forecast[k].weekly;
    return { base: Math.min(x.demand, base), lift: Math.max(0, x.demand - base), sold: x.sold, why: x.demand > base + 1e-9 ? r.forecast[k].liftWhy[t] : '' };
  });
  // The bars for any set of product|warehouse keys, summed.
  const bars = (keys) => {
    const past = keys.map(hist);
    const next = keys.map(ahead);
    const weeks = r.historyWeeks.map((d, i) => {
      const v = sum(past.map((h) => h[i]));
      const out = keys.length === 1 ? r.forecast[keys[0]].out[i - (H - r.forecast[keys[0]].history.length)] : null;
      return { parts: [[v, 'sold']], tip: `Week ending ${day(d)}\n${int(v)} sold${out ? `\nLeft out of the baseline: ${out}` : ''}` };
    }).concat(r.weekStarts.map((d, t) => {
      const base = sum(next.map((x) => x[t].base));
      const lift = sum(next.map((x) => x[t].lift));
      const sold = sum(next.map((x) => x[t].sold));
      const event = [...new Set(next.map((x) => x[t].why).filter(Boolean))].join(', ');
      return { parts: [[base, 'fc'], [lift, 'lift']], event,
        tip: `Week of ${day(d)}\nForecast ${qty(base + lift)}${lift > 0.05 ? `: ${qty(base)} everyday + ${qty(lift)} from ${event}` : ''}${sold < base + lift - 0.05 ? `\nThe plan can fill ${qty(sold)}` : ''}` };
    }));
    return { weeks, sold: sum(past.flat()), fc: sum(next.flat().map((x) => x.base + x.lift)), lift: sum(next.flat().map((x) => x.lift)) };
  };

  const products = r.products.filter((p) => !state.salesHidden.has(p.id));
  const places = r.warehouses.filter((w) => !state.salesWh || w.name === state.salesWh);
  const keys = products.flatMap((p) => places.map((w) => `${p.id}|${w.name}`));
  $('sales-filters').innerHTML = `<label>Warehouse <select id="sales-wh"><option value="">All warehouses</option>${r.warehouses.map((w) => `<option${state.salesWh === w.name ? ' selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label><span class="gap"></span>`
    + r.products.map((p) => `<button type="button" data-product="${esc(p.id)}" title="${esc(p.desc)}" aria-pressed="${!state.salesHidden.has(p.id)}">${esc(p.id)}</button>`).join('')
    + '<span class="gap"></span><button type="button" data-set="all">All products</button><button type="button" data-set="none">None</button>';
  if (!keys.length) {
    $('sales-chart').innerHTML = '<p>Pick at least one product.</p>';
    $('sales-table').innerHTML = '';
    return;
  }

  const total = bars(keys);
  const dates = r.historyWeeks.concat(r.weekStarts);
  // Each event named once, over the first week it lifts.
  const seen = new Set();
  const labels = (weeks) => weeks.flatMap((b, i) => (b.event ? b.event.split(', ') : []).filter((name) => !seen.has(name) && seen.add(name)).map((name) => [i, name]));
  const title = `${products.length === r.products.length ? 'All products' : products.map((p) => p.id).join(', ')} at ${places.length === 1 ? places[0].name : 'all warehouses'}`;
  $('sales-chart').innerHTML = `<h3>${esc(title)}</h3><p>${int(total.sold)} sold in the last ${H} weeks. Forecast ${int(total.fc)} over the next ${r.weeks} weeks, ${int(total.lift)} of them from sales events.`
    + '<span class="sales-key"><i class="sold"></i>Sold<i class="fc"></i>Forecast, everyday<i class="lift"></i>Added by a sales event</span></p>'
    + barChart({ weeks: total.weeks, split: H, labels: labels(total.weeks), w: 900, h: 240, pad: { l: 44, r: 8, t: 8, b: 22 },
      xLabels: dates.map((d, i) => [i, day(d)]).filter(([i]) => (i - H) % 4 === 0) });

  let html = `<thead><tr><th>Warehouse</th><th class="num">Sold, ${H} weeks</th><th class="num">Average a week</th><th class="num">Baseline a week</th><th class="num">Forecast, ${r.weeks} weeks</th><th class="num">From events</th><th>Sold, then forecast</th></tr></thead><tbody>`;
  for (const p of products) {
    html += `<tr class="group"><td colspan="7">${esc(p.id)} ${esc(p.desc)}</td></tr>`;
    for (const w of places) {
      const b = bars([`${p.id}|${w.name}`]);
      html += `<tr><td>${esc(w.name)}</td><td class="num">${int(b.sold)}</td><td class="num">${(b.sold / H).toFixed(1)}</td><td class="num">${r.forecast[`${p.id}|${w.name}`].weekly.toFixed(1)}</td>`
        + `<td class="num">${int(b.fc)}</td><td class="num">${b.lift >= 0.5 ? int(b.lift) : ''}</td>`
        + `<td class="spark">${barChart({ weeks: b.weeks, split: H, w: 300, h: 46, pad: { l: 2, r: 2, t: 4, b: 4 } })}</td></tr>`;
    }
  }
  $('sales-table').innerHTML = html + '</tbody>';
}
$('sales-filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.dataset.product;
  if (b.dataset.set === 'all') state.salesHidden.clear();
  else if (b.dataset.set === 'none') state.result.products.forEach((p) => state.salesHidden.add(p.id));
  else if (state.salesHidden.has(id)) state.salesHidden.delete(id); else state.salesHidden.add(id);
  renderSales(state.result);
});
$('sales-filters').addEventListener('change', (e) => { state.salesWh = e.target.value; renderSales(state.result); });

// ── Late shipments: notices and responses, shipments on the way, lane cover ───
const NOTICE_SHEET = /^delay\s*notice/i;
const NOTICE_HEAD = ['notice_date', 'shipment', 'vendor', 'to', 'contents', 'original_eta', 'new_eta', 'note', 'response'];
const units = (ls) => ls.map((x) => `${int(x.qty)} × ${esc(x.product)}`).join(' + ');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const weeksApart = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY / 7);
// The Delay notices sheet (made if the workbook has none) and the column that holds each field.
function noticeRows() {
  let name = Object.keys(state.sheets).find((n) => NOTICE_SHEET.test(n.trim()));
  if (!name) { name = 'Delay notices'; state.sheets[name] = [[...NOTICE_HEAD]]; }
  const rows = state.sheets[name];
  const col = (field) => {
    const at = rows[0].findIndex((h) => String(h == null ? '' : h).trim().toLowerCase() === field);
    return at >= 0 ? at : rows[0].push(field) - 1;
  };
  return { rows, col };
}
function sheetsChanged() {
  state.edited = true;
  stopWatching();
  showSource();
  renderSheets();
  run();
}

// Weeks a shortage covers, as the dates customers place those orders.
const span = (r, s) => `${day(r.weekStarts[s.from - 1])} to ${day(new Date(Date.parse(r.weekStarts[s.to - 1]) + 6 * DAY).toISOString().slice(0, 10))}`;
const costText = (o) => (o.cost < 50 ? 'No net cost' : `Costs ${money(o.cost)}`);
function costParts(o) {
  const parts = [['lost margin', o.parts.margin], ['supplier premium', o.parts.premium], ['freight', o.parts.freight], ['holding and cash', o.parts.holding + o.parts.cash]].filter(([, v]) => Math.abs(v) >= 50);
  return parts.map(([label, v]) => `${label} ${v < 0 ? `${money(-v)} saved` : money(v)}`).join(', ');
}
const changeText = (c) => `${c.type === 'add' ? 'Add' : c.type === 'drop' ? 'Drop' : 'Change'}: ${c.kind === 'transfer' ? `transfer ${c.from} to ${c.to}` : `${c.vendor} to ${c.to}`}, `
  + `${c.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}${c.type === 'change' ? ` (was ${c.was})` : ''}, order by ${day(c.orderDate)}`
  + (c.type === 'drop' ? '' : `, lands ${day(c.arriveDate)}, ${money(c.goods + c.freight)}`);
// A response's changes, soonest order first. Orders due more than 2 weeks out fold into "Future order changes".
function changeList(r, changes) {
  const soon = new Date(Date.parse(r.today) + 14 * DAY).toISOString().slice(0, 10);
  const sorted = [...changes].sort((a, b) => a.orderDate.localeCompare(b.orderDate));
  const now = sorted.filter((c) => c.orderDate <= soon);
  const later = sorted.filter((c) => c.orderDate > soon);
  const li = (list) => `<ul>${list.map((c) => `<li>${esc(changeText(c))}</li>`).join('')}</ul>`;
  return (now.length ? li(now) : `<p class="muted">Nothing to change in the next 2 weeks.</p>`)
    + (later.length ? `<details><summary>Future order changes (${later.length})</summary>${li(later)}</details>` : '');
}
const noticeTitle = (r, n) => `${n.vendor} to ${n.to}${n.matched ? `: ${n.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}` : ''}`;
function noticeWhen(n) {
  const late = weeksApart(n.original, n.eta);
  return n.held ? `Held with no new date. It was due ${day(n.original)}. Until a date is given the plan assumes ${day(n.eta)}, ${plural(late, 'week')} late, the latest this lane has run.`
    : `It was due ${day(n.original)} and now lands ${day(n.eta)}, ${plural(Math.abs(late), 'week')} ${late < 0 ? 'earlier' : 'later'}.`;
}

function renderDelays(r) {
  // Shipments on the way.
  const noticeFor = (s) => r.notices.findIndex((n) => n.matched && n.vendor === s.vendor && n.to === s.to && n.original === s.eta0);
  $('ship-table').innerHTML = '<thead><tr><th>Supplier</th><th>To</th><th>What</th><th>First quoted</th><th>Quoted now</th><th>Plan counts on</th><th></th></tr></thead><tbody>'
    + (r.shipments.map((s, i) => {
      const ni = noticeFor(s);
      const status = s.held ? 'Held, no date' : s.eta !== s.eta0 ? day(s.eta) : 'Unchanged';
      return `<tr${state.ship === s.id ? ' class="picked"' : ''}><td>${s.vendor ? chip(r, { kind: 'order', vendor: s.vendor }) : esc(s.from)}</td><td>${esc(s.to)}</td><td>${units(s.lines)}</td><td>${day(s.eta0)}</td>`
        + `<td>${status}${ni >= 0 ? ` <a href="#notice-${ni}">notice ${ni + 1}</a>` : ''}</td><td>${day(s.counted)}${s.counted !== s.eta ? ` <span class="muted">with cover</span>` : ''}</td>`
        + `<td class="num">${s.vendor ? `<button type="button" data-ship="${i}">${ni >= 0 ? 'Update the delay' : 'Report a delay'}</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">Nothing is on the way.</td></tr>') + '</tbody>';
  if (!r.shipments.some((s) => s.id === state.ship)) { state.ship = null; $('delay-form').hidden = true; }

  // Notices, in the order they are handled.
  const told = r.notices.filter((n) => n.matched);
  const waitCost = sum(told.map((n) => n.options[0].cost));
  // Lost profit if nothing changes, and if each notice gets its recommended response (cost of the recommended option, summed).
  const recCost = sum(told.map((n) => n.options.find((o) => o.key === n.recommended).cost));
  $('notice-totals').innerHTML = told.length
    ? `Lost profit due to no change: <b>${money(waitCost)}</b><br>Lost profit using recommendation: <b>${money(recCost)}</b>`
    : 'No delay notices. Pick a shipment above to report one.';
  $('responses-btn').hidden = !told.length;
  $('notice-list').innerHTML = r.notices.map((n, ni) => {
    const head = `<div class="notice-head"><h3>${ni + 1}. ${chip(r, { kind: 'order', vendor: n.vendor })} to ${esc(n.to)}${n.matched ? `: ${units(n.lines)}` : ''}</h3><button type="button" data-remove="${ni}">Remove notice</button></div>`;
    if (!n.matched) return `<article class="notice" id="notice-${ni}">${head}<p class="bad">No shipment on the way from ${esc(n.vendor)} to ${esc(n.to)} was due ${day(n.original)}, so this notice changes nothing. Check the vendor, warehouse and original date on the Delay notices sheet.</p></article>`;
    const wait = n.options[0];
    const covered = n.countedBefore !== n.original ? ` Before this notice the plan was counting on it on ${day(n.countedBefore)}: the quoted date plus this lane's cover.` : '';
    const short = wait.short.length
      ? `<h4>What runs short if the plan stays as it is</h4><div class="table-wrap"><table class="moving"><thead><tr><th>Product</th><th>Warehouse</th><th>Orders placed</th><th class="num">Units short</th><th>Customers who wait</th><th class="num">Customers who cancel</th></tr></thead><tbody>`
        + wait.short.map((s) => `<tr><td>${esc(s.product)} <span class="muted">${esc(product(r, s.product).desc)}</span></td><td>${esc(s.warehouse)}</td><td>${span(r, s)}</td><td class="num">${int(s.units)}</td>`
          + `<td>${int(s.wait)} <span class="muted">for ${s.waitWeeks.toFixed(1)} weeks on average, ${s.waitMax} at most${s.unserved >= 0.5 ? `; ${int(s.unserved)} still waiting at week ${r.weeks}` : ''}</span></td><td class="num">${int(s.lost)}</td></tr>`).join('') + '</tbody></table></div>'
      : `<p><b>Nothing runs short and no customer orders are affected.</b>${n.countedBefore >= n.countedNow ? ' The plan was already counting on this shipment this late, so its other orders already allow for it.' : ' Stock on hand and other orders cover the gap.'}</p>`
        + (n.covering.length ? `<p>Already in the plan to cover those weeks:</p><ul class="cases">${n.covering.map((c) => `<li>${esc(`${c.kind === 'transfer' ? `Transfer ${c.from} to ${c.to}` : `${c.vendor} to ${c.to}`}, ${c.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}, order by ${day(c.orderDate)}, lands ${day(c.arriveDate)}`)}</li>`).join('')}</ul>` : '');
    const options = n.options.length > 1 ? `<h4>Ways to respond</h4><div class="options">${n.options.map((o) => {
      const left = sum(o.short.map((s) => s.units));
      const inUse = o.key === n.chosen;
      return `<div class="option${inUse ? ' in-use' : ''}"><div class="option-name"><b>${esc(o.name)}</b>${o.key === n.recommended ? ' <span class="tag">Recommended</span>' : ''}</div>`
        + `<div class="option-cost">${costText(o)}</div><button type="button" data-notice="${ni}" data-option="${o.key}" aria-pressed="${inUse}">${inUse ? 'In use' : 'Use this'}</button>`
        + `<div class="option-why">${esc(costParts(o))}${costParts(o) ? '. ' : ''}${left >= 0.5 ? `${int(left)} units still short: ${esc(o.short.map((s) => `${int(s.units)} ${s.product} at ${s.warehouse}`).join(', '))}.` : 'Nothing left short.'}`
        + `${o.warnings.length ? ` <span class="bad">${esc(o.warnings.join(' '))}</span>` : ''}`
        + `${o.changes.length ? `<details${inUse ? ' open' : ''}><summary>${plural(o.changes.length, 'change')} to the plan</summary>${changeList(r, o.changes)}</details>` : ''}</div></div>`;
    }).join('')}</div>` : `<p>No response is needed: the plan stays as it is.${n.countedBefore >= n.countedNow ? ` It was already counting on this shipment on ${day(n.countedBefore)}, so the new date changes nothing.` : ' The delay costs less than $100.'}</p>`;
    const base = n.cases && n.cases[1];
    const cases = n.cases ? `<h4>If it clears sooner or later</h4><ul class="cases">${n.cases.map((c) => `<li>Lands ${esc(c.label)}, ${day(c.date)}: profit ${money(c.chosen - base.chosen)} against the assumed date`
      + `${n.chosen !== 'wait' ? `; the response in use is then worth ${money(c.chosen - c.wait)}` : ''}.</li>`).join('')}</ul>` : '';
    return `<article class="notice" id="notice-${ni}">${head}<p>${esc(noticeWhen(n))}${esc(covered)}${n.note ? ` <span class="muted">Note: ${esc(n.note)}</span>` : ''}</p>${short}${options}${cases}</article>`;
  }).join('');

  // Lane lateness and cover.
  const select = $('cover-form').elements.coverQ;
  if (document.activeElement !== select) select.value = r.settings.coverQ == null ? '' : String(r.settings.coverQ);
  $('cover-table').innerHTML = '<thead><tr><th>From</th><th>To</th><th>Suppliers</th><th>Season</th><th class="num">Past shipments</th><th class="num">Typically late</th><th class="num">Worst</th><th class="num">Cover in the plan</th></tr></thead><tbody>'
    + r.cover.map((c) => `<tr><td>${esc(c.origin)}</td><td>${esc(c.to)}</td><td>${esc(c.vendors.join(', '))}</td><td>${c.peak ? 'Across Lunar New Year' : 'Normal'}</td>`
      + `<td class="num">${c.used ? `${c.used}${c.pooled ? ' <span class="muted">all warehouses</span>' : ''}` : '<span class="muted">none</span>'}</td><td class="num">${c.used ? `${Math.round(c.typical)} days` : ''}</td><td class="num">${c.used ? `${Math.round(c.worst)} days` : ''}</td>`
      + `<td class="num">${c.weeks ? `<b>${plural(c.weeks, 'week')}</b>` : c.used ? 'None' : '<span class="muted">No history</span>'}</td></tr>`).join('') + '</tbody>';
  renderCoverCompare();
  if (state.jump && document.getElementById(state.jump)) document.getElementById(state.jump).scrollIntoView({ block: 'start' });
  state.jump = null;
}

const COVER_NAMES = { null: 'None', 0.5: 'Typical', 0.9: '9 in 10', 1: 'Worst seen' };
function renderCoverCompare() {
  const rows = state.cover;
  $('cover-compare-wrap').hidden = !rows;
  if (!rows) { $('cover-compare-note').textContent = ''; return; }
  const none = rows[0];
  const best = rows.reduce((m, c) => (c.average > m.average ? c : m));
  const now = rows.find((c) => c.q === state.result.settings.coverQ) || best;
  $('cover-compare').innerHTML = '<thead><tr><th>Cover level</th><th class="num">Everything lands as quoted</th><th class="num">Typically late</th><th class="num">Badly late (9 in 10)</th><th class="num">Average of 200 replays</th></tr></thead><tbody>'
    + rows.map((c) => `<tr${c === now ? ' class="picked"' : ''}><td>${COVER_NAMES[c.q]}${c === now ? ' <span class="muted">in use</span>' : ''}</td><td class="num">${money(c.quoted)}</td><td class="num">${money(c.typical)}</td><td class="num">${money(c.bad)}</td><td class="num">${c === best ? `<b>${money(c.average)}</b>` : money(c.average)}</td></tr>`).join('') + '</tbody>';
  $('cover-compare-note').textContent = `The cover in use (${COVER_NAMES[now.q].toLowerCase()}) costs ${money(none.quoted - now.quoted)} of profit if every shipment lands on its quoted date: extra local buying and stock held earlier. `
    + `Across the random replays it earns ${money(now.average - none.average)} more than no cover. ${best === now ? 'It has the best average of the four.' : `"${COVER_NAMES[best.q]}" has the best average, by ${money(best.average - now.average)}.`}`;
}
$('cover-btn').addEventListener('click', () => {
  if (!state.sheets) return;
  $('cover-btn').disabled = true;
  $('cover-compare-note').textContent = 'Building four plans. This takes about 15 seconds.';
  worker.postMessage({ id: ++state.coverId, type: 'cover', sheets: state.sheets, settings: state.settings });
});

// Report a delay: pick a shipment, enter its new date (or "held"), and the notice goes on the Delay notices sheet.
$('ship-table').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-ship]');
  if (!b) return;
  const s = state.result.shipments[b.dataset.ship];
  const form = $('delay-form');
  state.ship = s.id;
  form.reset();
  form.elements.eta.disabled = false; // reset() leaves it disabled after a Held tick
  form.elements.eta.min = state.result.today;
  $('delay-form-title').textContent = `${s.vendor} to ${s.to}, ${s.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}, first quoted ${day(s.eta0)}`;
  $('delay-form-error').hidden = true;
  form.hidden = false;
  form.elements.eta.focus();
  for (const tr of $('ship-table').querySelectorAll('tbody tr')) tr.classList.toggle('picked', tr.contains(b));
});
$('delay-form-cancel').addEventListener('click', () => { state.ship = null; $('delay-form').hidden = true; renderDelays(state.result); });
$('delay-form').addEventListener('change', (e) => { if (e.target.name === 'held') $('delay-form').elements.eta.disabled = e.target.checked; });
$('delay-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const s = state.result.shipments.find((x) => x.id === state.ship);
  const held = form.elements.held.checked;
  if (!s || (!held && !form.elements.eta.value)) { $('delay-form-error').hidden = false; return; }
  const { rows, col } = noticeRows();
  // A second notice for the same shipment replaces the first: the newest word from the carrier is the one that counts.
  const at = { vendor: col('vendor'), to: col('to'), original: col('original_eta') };
  const old = rows.findIndex((row, i) => i > 0 && row && row[at.vendor] === s.vendor && row[at.to] === s.to && String(row[at.original]).slice(0, 10) === s.eta0);
  const row = old > 0 ? rows[old] : [];
  const set = (field, value) => { row[col(field)] = value; };
  set('notice_date', state.result.today); set('shipment', s.from); set('vendor', s.vendor); set('to', s.to);
  set('contents', s.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')); set('original_eta', s.eta0);
  set('new_eta', held ? null : form.elements.eta.value); set('note', form.elements.note.value.trim() || (held ? 'Held; no new ETA' : '')); set('response', null);
  if (old < 0) rows.push(row);
  state.ship = null;
  form.hidden = true;
  state.jump = 'notices';
  sheetsChanged();
});
// Pick a response, or remove a notice. Both are written to the Delay notices sheet, so they travel with the workbook.
$('notice-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const { rows, col } = noticeRows();
  if (b.dataset.remove) rows.splice(state.result.notices[b.dataset.remove].row, 1);
  else if (b.dataset.option && b.getAttribute('aria-pressed') !== 'true') rows[state.result.notices[b.dataset.notice].row][col('response')] = b.dataset.option;
  else return;
  state.jump = b.dataset.remove ? 'notices' : `notice-${b.dataset.notice}`;
  sheetsChanged();
});
// The responses as plain text, to paste into an email.
function responsesText(r) {
  const out = [`Delay notices and responses. Plan of ${day(r.today)}, ${r.weeks} weeks.`, ''];
  r.notices.filter((n) => n.matched).forEach((n, i) => {
    const wait = n.options[0];
    out.push(`${i + 1}. ${noticeTitle(r, n)}`, `   ${noticeWhen(n)}`);
    if (n.countedBefore !== n.original) out.push(`   Before this notice the plan was counting on it on ${day(n.countedBefore)}: the quoted date plus this lane's cover.`);
    out.push(wait.short.length ? '   If the plan stays as it is:' : '   Nothing runs short and no customer orders are affected.');
    if (!wait.short.length && n.covering.length) out.push('   Already in the plan to cover those weeks:', ...n.covering.map((c) => `     ${c.kind === 'transfer' ? `Transfer ${c.from} to ${c.to}` : `${c.vendor} to ${c.to}`}, ${c.lines.map((x) => `${x.qty} ${x.product}`).join(' + ')}, order by ${day(c.orderDate)}, lands ${day(c.arriveDate)}`));
    for (const s of wait.short) out.push(`     ${s.product} at ${s.warehouse}: ${int(s.units)} units short on orders placed ${span(r, s)}. ${int(s.wait)} customers wait ${s.waitWeeks.toFixed(1)} weeks on average (${s.waitMax} at most), ${int(s.lost)} cancel.`);
    if (n.options.length > 1) out.push('   Options:');
    for (const o of n.options.length > 1 ? n.options : []) {
      const left = sum(o.short.map((s) => s.units));
      out.push(`     ${o.name}: ${costText(o).toLowerCase()}${costParts(o) ? ` (${costParts(o)})` : ''}; ${left >= 0.5 ? `${int(left)} units still short` : 'nothing left short'}.${o.key === n.recommended ? ' RECOMMENDED.' : ''}${o.key === n.chosen && o.key !== n.recommended ? ' IN USE.' : ''}`);
    }
    const used = n.options.find((o) => o.key === n.chosen);
    if (used.changes.length) out.push(`   Changes to the plan (${used.name.toLowerCase()}):`, ...used.changes.map((c) => `     ${changeText(c)}`));
    for (const c of n.cases || []) out.push(`   If it lands ${c.label} (${day(c.date)}): profit ${money(c.chosen - n.cases[1].chosen)} against the assumed date.`);
    out.push('');
  });
  out.push(`Profit over the ${r.weeks} weeks: ${money(r.before.profit)} before the notices, ${money(r.totals.profit)} with the responses in use.`, 'Customer counts come from the forecast, one unit per order: the workbook has no list of open orders.');
  return out.join('\r\n');
}
$('responses-btn').addEventListener('click', () => download(`delay-responses-${state.result.today}.txt`, 'text/plain', responsesText(state.result)));

// Excel stores dates as day counts. They are shown and kept as 2026-12-07, so they can be read and typed on the page.
function isoDates(sheets) {
  for (const [name, rows] of Object.entries(sheets)) {
    const head = (rows[0] || []).map((h) => String(h == null ? '' : h).toLowerCase());
    for (const row of rows.slice(1)) {
      (row || []).forEach((v, c) => {
        const dated = /eta|date|^start|^end|arrival|ordered/.test(head[c] || '') || (/^assum/i.test(name) && /today/i.test(String(row[0])));
        if (dated && typeof v === 'number' && v > 30000 && v < 80000) row[c] = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * DAY).toISOString().slice(0, 10);
      });
    }
  }
}

// ── Notes ─────────────────────────────────────────────────────────────────────
function renderNotes(r) {
  const S = r.settings;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const container = r.vendors.find((v) => v.container) || { container: 0 };
  const pb = r.vendors.find((v) => v.prebuilt);
  const dropped = Object.entries(r.forecast).filter(([, f]) => f.censoredWeeks).map(([k]) => k.replace('|', ' at '));
  const avgContainer = (() => { const c = r.actions.filter((a) => a.containers); return c.length ? sum(c.map((a) => a.goods)) / sum(c.map((a) => a.containers)) : 0; })();
  // Slowest full-container product: weeks of whole-company demand in one container.
  const slow = r.vendors.filter((v) => v.container && v.supplies.length === 1).map((v) => {
    const p = product(r, v.supplies[0]);
    const weekly = sum(r.warehouses.map((w) => r.forecast[`${p.id}|${w.name}`].weekly));
    return { p, weeks: Math.floor(v.container / p.cube) / weekly };
  }).sort((x, y) => y.weeks - x.weeks)[0];
  const tight = r.warehouses.map((w) => ({ w, share: Math.max(...r.space[w.name]) / w.cap })).sort((x, y) => y.share - x.share)[0];
  const list = (items) => `<ul>${items.filter(Boolean).map((x) => `<li>${x}</li>`).join('')}</ul>`;
  const told = r.notices.filter((n) => n.matched);
  const held = told.filter((n) => n.held);
  const coverName = { null: 'none: quoted dates are trusted', 0.5: 'as late as its typical past shipment', 0.9: 'as late as 9 in 10 of its past shipments', 1: 'as late as its worst past shipment' }[S.coverQ];
  const covers = r.cover.map((c) => c.weeks);
  const coverRange = covers.length && Math.max(...covers) ? `0 to ${Math.max(...covers)} weeks, by lane and season` : 'no weeks added';
  const lny = S.lunarNewYear.find((d) => d >= r.today) || S.lunarNewYear[S.lunarNewYear.length - 1];
  $('notes-body').innerHTML = `<div><h3>Assumptions the plan rests on</h3>${list([
    `<b>Forecast.</b> A flat weekly rate per product and warehouse: <mark>the average of the last ${S.forecastWeeks} everyday weeks. Event weeks, one-off orders and stockout weeks are left out of it, not capped.</mark> A few months of history cannot show seasonality, so none is assumed. Weeks entered on the Sales history sheet count as soon as they are filled in.`,
    r.events.length ? `<b>Sales events.</b> <mark>Each event on the Events sheet multiplies that baseline in every planning week it touches</mark>, even by a day; a hot-buy product uses its own lift. Together they add ${int(sum(r.events.map((e) => e.units)))} units. An event week in the past leaves the baseline.` : '',
    dropped.length ? `<b>Stockouts in the history.</b> ${esc(dropped.join(', '))}: recent zero-sales weeks with nothing on hand are treated as a stockout, and demand is taken from the weeks before.` : '',
    `<b>Timing.</b> Orders go out on Mondays. Goods can be sold from the first Monday on or after they land.`,
    `<b>Late shipments.</b> Quoted lead times are the best case. <mark>Each order is counted on its quoted date plus cover for its lane</mark>: ${coverName} (${coverRange}). Orders that cross Lunar New Year (${day(lny)}) use that season's history. Warehouse space is kept free from the quoted date in case a shipment lands on time. Up to 3 days late counts as on time, because the plan works in whole weeks.`,
    told.length ? `<b>Delay notices.</b> ${told.length} are built in. A new date from the carrier is taken as given; a held shipment with no date is assumed as late as the worst that lane has run.` : '',
    `<b>Running out.</b> ${pct(r.read.waitPct)} of customers wait and are served when stock lands; ${pct(1 - r.read.waitPct)} are lost. ${r.rolled && r.rolled.backlog >= 0.5 ? `${int(r.rolled.backlog)} units are on backorder from the weeks rolled forward and are served first.` : 'No backorders are open at the start.'}`,
    r.rolled ? `<b>Rolled forward.</b> ${esc(rolledText(r))} Stock on hand and shipments still on their way come from that replay, not straight from the Inventory sheet.` : '',
    `<b>Containers.</b> <mark>Whole containers only, each loaded to at least ${pct(S.minFill)}</mark> of ${int(container.container)} cu ft. A vendor's products can share a container.`,
    pb ? `<b>Pre-built containers.</b> ${S.pbReadyDays ? `Can be called off ${S.pbReadyDays} days after the deposit` : 'Can be called off as soon as the deposit is paid'}, and land ${pb.leadDays} days later. ${pct(r.read.depositPct)} is paid at the deposit and the rest when it ships.` : '',
    `<b>Pallets and minimums.</b> LTL and transfers move in full pallets of one product. Transfers run only on the lanes in the Freight sheet. Each order minimum applies per order to one warehouse. Suppliers without deposit terms are paid on delivery.`,
    `<b>Safety buffer.</b> ${S.serviceZ ? `${S.serviceZ} × the weekly swing in sales × √(weeks to the fastest resupply + 1), scaled up ahead of an event week. It covers swings in demand; lateness is covered separately. The plan may dip into it when holding it would cost more than it protects.` : 'Switched off above.'}`,
    `<b>Profit.</b> Sales, less goods at container cost, freight, supplier premiums, holding and cost of cash. Costs are booked when goods land. CAD prices convert at ${r.read.fx} per USD.`,
  ])}</div><div><h3>Risks</h3>${list([
    pb ? `<b>The pre-built terms decide the plan.</b> As written, <mark>pre-built is both faster and cheaper to finance than ordering now, so every Vietnam container goes that way</mark>. If a pre-build needs build time first, switch "Pre-built containers ready" above: the plan then leans on the local backup for months and profit falls.` : '',
    `<b>The forecast is the weakest input.</b> Black Friday and the one-off bulk order are out of the baseline, but the history covers no winter or spring, and <mark>the event lifts are estimates</mark>: the plan buys for them as if they were certain. Use the demand setting to see what a miss costs.`,
    r.cover.length ? `<b>The delay history is thin.</b> <mark>One Lunar New Year and a handful of shipments per lane.</mark> ${r.cover.filter((c) => c.pooled).length} of ${r.cover.length} lane-seasons have fewer than ${S.minDelayRows} shipments of their own and borrow their origin's shipments to other warehouses. The cover is a fair reading of that history, not a forecast of this year's ports.` : '',
    `<b>The squeeze before Lunar New Year.</b> The history only shows orders that crossed the holiday running late. A container quoted to land just before it is treated as a normal one, yet vessels fill up in January.`,
    slow ? `<b>Slow sellers in full containers.</b> One container of ${esc(slow.p.id)} is about ${Math.round(slow.weeks)} weeks of sales across all three warehouses. It is still the cheaper buy on these numbers, but it ties up cash and space for that long.` : '',
    tight ? `<b>${esc(tight.w.name)} space.</b> It peaks at ${pct(tight.share)} full. <mark>One container is most of that warehouse</mark>, so a slow month before it lands means overflow.` : '',
    `<b>The plan is very good, not proven best.</b> It is within ${(100 * (1 - r.solver.objective / r.solver.bound)).toFixed(1)}% of an upper limit that ignores whole containers and pallets, so little is left on the table.`,
  ])}</div><div><h3>Where a person should decide</h3>${list([
    `<b>This week's orders.</b> Only the first weeks are firm. <mark>Re-run every Monday with fresh stock and sales</mark>; later weeks will move.`,
    dropped.length ? `<b>Is the stockout real demand?</b> Confirm ${esc(dropped.join(', '))} still sells at the old rate, and load any open backorders.` : '',
    avgContainer ? `<b>How much insurance to hold in Vietnam.</b> The plan orders only what the forecast needs. Keeping one spare pre-built container on deposit costs about ${money(avgContainer * r.read.depositPct * r.read.cashPctMonth)} a month and turns a forecast miss into a ${pb ? pb.leadDays : 45}-day fix instead of local buying.` : '',
    `<b>How much cover to carry.</b> <mark>The cover level is a choice, not a fact</mark>: under Late shipments, compare the levels to see what each costs when shipments land on time and what it saves when they do not.`,
    told.length ? `<b>Which response to a delay.</b> The recommended one earns the most, but a response that changes less wins when the gap is under ${money(S.optionMargin)}, which is inside the planner's precision. A person who knows the customers behind the numbers should confirm it.` : '',
    held.length ? `<b>A date for held shipments.</b> ${esc(held.map((n) => `${n.vendor} to ${n.to}`).join(', '))} has no date, so the plan assumes ${day(held[0].eta)}. Chase the carrier and enter a real date; the notice shows what sooner and later are worth.` : '',
    `<b>Event lifts and one-off weeks.</b> <mark>Someone who knows the calendar should own the Events sheet</mark> and confirm any week the planner left out as an unexplained spike.`,
    r.totals.unitsLost >= 1 ? `<b>The sales that will be lost.</b> ${int(r.totals.unitsLost)} units cannot be covered by any supplier in time. Decide whether to substitute, hold back marketing, or expedite outside these vendors.` : '',
    `<b>Year-long buys.</b> Any single order that covers more than a few months of sales deserves a second look before the deposit goes out.`,
  ])}</div>`;
}

// ── How the plan is calculated (Settings) ─────────────────────────────────────
// Mirrors planner.js step by step. If a formula changes there, change its sentence here.
function renderMethod(r) {
  const S = r.settings;
  const R = r.read;
  const usd = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (x, d = 1) => `${+(x * 100).toFixed(d)}%`;
  const f2 = (n) => +n.toFixed(2);
  const holdWeek = R.holdPctMonth * 12 / 52;
  const pbv = r.vendors.find((v) => v.prebuilt);
  const transit = S.transitDays || (pbv ? pbv.leadDays : 45);

  // Worked forecast example: the busiest product and warehouse.
  const [key, f] = Object.entries(r.forecast).sort((a, b) => b[1].weekly - a[1].weekly)[0];
  const recent = f.recent;
  const named = f.out.map((why, i) => (why && why !== 'no stock' ? `${day(r.historyWeeks[i])} (${f.history[i]} sold, ${why})` : '')).filter(Boolean);
  const [kp, kw] = key.split('|');

  // Landed cost of one unit on every supplier lane.
  const vendor = (id) => r.vendors.find((v) => v.id === id);
  const laneRows = r.lanes.flatMap((l) => l.products.map((id) => {
    const p = product(r, id);
    const v = vendor(l.vendor);
    const unit = p.cost * v.mult;
    const freight = l.per === 'pallet' ? l.cost / p.perPallet : l.per === 'cuft' ? l.cost * p.cube : l.per === 'container' ? l.cost / Math.floor(v.container / p.cube) : 0;
    const basis = l.per === 'container' ? `${money(l.cost)} a container` : l.per === 'pallet' ? `${money(l.cost)} a pallet of ${p.perPallet}` : l.per === 'cuft' ? `${usd(l.cost)} a cu ft` : 'Free delivery';
    return `<tr><td>${esc(l.vendor)}</td><td>${esc(l.to)}</td><td>${esc(id)}</td><td class="num">${l.leadDays} d (${l.leadWeeks} wk)</td>`
      + `<td class="num">${usd(unit)}${v.mult !== 1 ? ` <span class="muted">(${f2(v.mult)}×)</span>` : ''}</td><td class="num">${l.cashShare ? usd(unit * l.cashShare) : ''}</td>`
      + `<td class="num">${freight ? usd(freight) : ''}</td><td>${basis}</td><td class="num"><b>${usd(unit * (1 + l.cashShare) + freight)}</b></td></tr>`;
  })).join('');
  const sample = r.lanes.find((l) => l.cashShare) || null;

  $('method-body').innerHTML = `
    <h3>1. What is read from the workbook</h3>
    <ul>
      <li><b>Products:</b> unit cost (the container price), cube, units per pallet, and the USD and CAD selling prices.</li>
      <li><b>Warehouses:</b> usable cubic feet and the currency each one sells in.</li>
      <li><b>Vendors:</b> lead time, minimum (a container size in cu ft or a unit count), and the price rule. "1.5× container cost" multiplies the unit cost; "1.1× V4 price" multiplies V4's multiplier.</li>
      <li><b>Freight:</b> each route's cost per container, per pallet or per cu ft, and any transit days on top of the vendor's lead time. Warehouse-to-warehouse routes become transfers.</li>
      <li><b>Inventory:</b> stock on hand at the count date ("Today"), plus anything already on its way and when it lands.</li>
      <li><b>Sales history:</b> units sold per product, warehouse and week.</li>
      <li><b>Events, Delay history, Delay notices:</b> the sales calendar with its lifts; every past shipment's order date, quoted lead time and real arrival; and the shipments reported late. All three are optional.</li>
      <li><b>Assumptions:</b> today's date, the ${r.weeks}-week horizon and the five settings above: 1 USD = ${R.fx} CAD, ${pct(R.waitPct, 0)} of customers wait, ${pct(R.depositPct, 0)} deposit, holding ${pct(R.holdPctMonth)} a month, cost of cash ${pct(R.cashPctMonth)} a month.</li>
    </ul>

    <h3>2. Weekly demand forecast</h3>
    <p>One flat weekly rate for each product at each warehouse. A few months of history cannot show seasonality, so none is assumed.</p>
    <ul>
      <li><b>Stockouts removed.</b> Zero-sales weeks at the end of the history while nothing is on hand are a stockout, not zero demand, so they are dropped (not for slow sellers, whose median is under 2 a week; their zeros are real).</li>
      <li><b>Events and one-offs removed.</b> Weeks named as an event or a one-off order (${S.leaveOut.map((e) => `${esc(e.why)}, week ending ${day(e.weekEnd)}${e.product ? `, ${esc(e.product)} at ${esc(e.warehouse || 'every warehouse')}` : ''}`).join('; ')}) are left out entirely. So is any other week above the spike line below, flagged for a person to check.</li>
      <li><b>Rate and spread.</b> The average and standard deviation of the last ${S.forecastWeeks} clean weeks.</li>
      <li><b>Events on top.</b> Each planning week's demand is the rate times that week's lift from the Events sheet: the event's lift, or the hot-buy lift for that product. A week counts if any day of the event falls in it; overlapping events do not stack, the bigger lift applies. A past event's weeks are left out of the rate.</li>
    </ul>
    <code class="formula">spike line   = median + 3 × max(1.4826 × median absolute deviation, √median, 1)   of the weeks not already left out
weekly rate  = average of the last ${S.forecastWeeks} weeks that remain × demand setting (now ${S.demandMult}×)
weekly swing = max(standard deviation of those weeks, √weekly rate)
week demand  = weekly rate × that week's event lift (1 when no event touches it)</code>
    <p><b>Example, ${esc(kp)} at ${esc(kw)}:</b> ${f.censoredWeeks ? `${f.censoredWeeks} stockout week${f.censoredWeeks > 1 ? 's' : ''} dropped. ` : ''}${named.length ? `Left out: ${named.join(', ')}. ` : ''}Spike line ${f2(f.cap)}. Last ${recent.length} everyday weeks used: ${recent.map(f2).join(', ')}. Rate ${f2(f.level)}${S.demandMult !== 1 ? ` × ${S.demandMult} = ${f2(f.weekly)}` : ''} a week, swing ${f2(f.sigma)}. The trend line is ${f.trendPctPerWeek >= 0 ? '+' : ''}${pct(f.trendPctPerWeek)} a week; it is shown as a flag only and does not change the rate. Every product's numbers are under Warehouses, Stock and forecast.</p>

    <h3>3. Safety buffer</h3>
    <code class="formula">buffer = ${S.serviceZ} × weekly swing × √(weeks to the fastest resupply + 1)</code>
    <p>${S.serviceZ} is the "Safety buffer" choice on the Buying plan page. ${S.serviceZ ? `For the example: ${S.serviceZ} × ${f2(f.sigma)} × √(${f.fastestWeeks} + 1) = <b>${int(f.buffer)} units</b>.` : 'It is switched off now.'} Ahead of an event week it is multiplied by that week's lift. The buffer is a target, not a hard floor: every unit-week under it is charged ${pct(S.bufferPenalty, 0)} of that unit's margin, so the plan dips into it only when holding it would cost more than it protects.</p>

    <h3>4. Lead time, lateness and when stock can be sold</h3>
    <code class="formula">quoted lead time = vendor lead days + freight transit days${pbv ? ` + pre-built ready days (now ${S.pbReadyDays})` : ''}
days late        = real arrival − (order date + quoted lead days)   for every row of the Delay history sheet
lane             = the route's origin and the warehouse (vendors on the same route share a history)
season           = "across Lunar New Year" when the holiday falls between the order date and the quoted arrival
                   (for origins the history shows it hitting), otherwise "normal"
cover in weeks   = the chosen share of that lane and season's days late, ÷ 7, rounded to the nearest week
counted on       = quoted arrival + cover</code>
    <p>Orders are placed on Mondays. Goods can be sold from the first Monday on or after the date the plan counts on. A lane with fewer than ${S.minDelayRows} shipments in a season uses its origin's shipments to every warehouse. The cover level now is "${{ null: 'none', 0.5: 'typical', 0.9: '9 in 10', 1: 'worst seen' }[S.coverQ]}": the table under Late shipments shows every lane. Warehouse space is checked from the quoted arrival, so stock that lands on time still fits. Stock already on the way gets the same cover on its first quoted date. The ocean leg used for the container balance is ${transit} days; cover weeks add to the time the cash is out.</p>

    <h3>5. What one unit costs, landed</h3>
    <code class="formula">unit cost     = Products unit cost × vendor price multiplier
cost of cash  = unit cost × ${pct(R.cashPctMonth)} ÷ 30 × (${pct(R.depositPct, 0)} × lead days + ${pct(1 - R.depositPct, 0)} × min(${transit}, lead days))   containers only
freight/unit  = container cost ÷ units in the container,  pallet cost ÷ units per pallet,  or cu ft rate × cube
landed cost   = unit cost + cost of cash + freight/unit</code>
    <p>The deposit is out of pocket from the order until the goods land; the balance from shipping until they land. Suppliers without deposit terms are paid on delivery, so they carry no cash charge.${sample ? ` On ${esc(sample.vendor)} to ${esc(sample.to)} (${sample.leadDays} days) the cash charge is ${pct(sample.cashShare, 2)} of the goods.` : ''} Container freight below assumes a container full of that one product; the plan pays per container actually shipped.</p>
    <div class="table-wrap"><table class="moving"><thead><tr><th>Supplier</th><th>To</th><th>Product</th><th class="num">Lead time</th><th class="num">Unit cost</th><th class="num">Cash</th><th class="num">Freight/unit</th><th>Freight basis</th><th class="num">Landed</th></tr></thead><tbody>${laneRows}</tbody></table></div>
    <p>Transfers between warehouses: ${r.transfers.length ? r.transfers.map((k) => `${esc(k.from)} to ${esc(k.to)}, ${money(k.perPallet)} a pallet, ${k.days} days`).join('; ') : 'none in the Freight sheet'}.</p>

    <h3>6. Selling price, holding and space</h3>
    <code class="formula">price in USD   = USD price, or CAD price ÷ ${R.fx} at Canadian warehouses
holding cost   = unit cost × ${pct(R.holdPctMonth)} × 12 ÷ 52 = ${pct(holdWeek, 3)} of unit cost a week, on stock left at week end
space used     = Σ units × cube, checked just after arrivals each week against usable cu ft</code>
    <p>Space is a soft limit: going over is charged $100 per cu ft per week, so a bad starting position still gets a plan, with a warning on the page.</p>

    <h3>7. Choosing the orders (the optimizer)</h3>
    <p>A linear program, solved in the browser with the HiGHS solver, picks every order and transfer for the ${r.weeks} weeks (plus ${S.tailWeeks} more weeks after, so late orders still have demand to serve). It maximises:</p>
    <code class="formula">sales − landed cost of goods ordered − holding − buffer shortfall charge − space overflow charge + stock left at the end, valued at cost</code>
    <p>Subject to, for every product, warehouse and week:</p>
    <ul>
      <li><b>Stock balance:</b> end stock = start + arrivals − transfers out − sold − backorders shipped.</li>
      <li><b>Running out:</b> sales can't exceed the forecast. Of unmet demand, ${pct(R.waitPct, 0)} becomes a backorder served when stock lands; the rest is lost.</li>
      <li><b>Containers:</b> whole containers only, each loaded to at least ${pct(S.minFill, 0)} of its cube with whole units. A vendor's products can share one.</li>
      <li><b>Minimums:</b> an order on a minimum-quantity lane is either zero or at least the minimum.</li>
      <li><b>Pallets:</b> LTL and transfers move in full pallets of one product.</li>
    </ul>
    <p>Whole containers make an exact search too slow for a browser, so the plan is built the way a buyer would, one week at a time: solve with everything fractional (an upper limit no real plan can beat), then for each lane that wants part of a container this week, compare "commit to a whole container now" with "rest that lane for ${S.skipWeeks} weeks" and keep whichever earns more over the whole horizon. Round pallets, lock the week, move on. This plan used ${r.solver.solves} solves and sits within ${(100 * (1 - r.solver.objective / r.solver.bound)).toFixed(1)}% of the upper limit.</p>

    <h3>8. Checking the plan: the week-by-week replay</h3>
    <p>The optimizer's answer is not shown directly. The chosen orders are replayed one week at a time with plain arithmetic, and every number on this page comes from that replay:</p>
    <code class="formula">each week: add arrivals → move transfers → ship backorders first → sell up to the forecast
           unmet × ${pct(R.waitPct, 0)} → backorder,  unmet × ${pct(1 - R.waitPct, 0)} → lost sale
profit   = sales − cost of goods sold (at container cost) − freight − supplier premiums − holding − cost of cash</code>
    <p>Freight, premiums and cost of cash are booked in the week the goods land. The "doing nothing" comparison on the Buying plan page is the same replay with no orders.</p>

    <h3>9. Delay notices</h3>
    <p>Each row of the Delay notices sheet moves one shipment on the way to its new date (a held shipment with no date: its first quoted date plus the worst lateness that lane has seen). Notices are handled in order, each from the plan accepted for the one before:</p>
    <ul>
      <li><b>What runs short:</b> the plan is replayed unchanged against the new date and compared with the replay before the notice. Customers are served oldest first, which gives how many wait, for how long, and how many cancel.</li>
      <li><b>Responses:</b> the optimizer is re-run with part of the plan held fixed. Only the late shipment's products may change, and only orders placed before the late stock lands. "Move stock" frees transfers; "buy from fast suppliers" also frees suppliers without containers that deliver within ${S.quickDays} days; the last one frees container orders too. Everything else stays as it was.</li>
      <li><b>Cost:</b> profit in the replay before the notice, less profit in the replay of that response.</li>
      <li><b>Recommended:</b> the response that changes least among those within ${money(S.optionMargin)} of the best.</li>
    </ul>
    <p>The response in use becomes the plan, and the next notice starts from it.</p>

    <h3>10. Rolling forward each week</h3>
    <p>The Inventory sheet is a stock count on "Today". When sales are entered for weeks after it, the planner rebuilds the plan as it stood on Today, assumes those weeks' orders were placed as planned, replays them against the sales actually entered, and starts the new ${r.weeks}-week plan from the stock, backorders and shipments that leaves. After a real stock count, update Inventory and Today and the roll starts again.</p>`;
}

// ── Inputs: the workbook's sheets, editable ───────────────────────────────────
const SALES_SHEET = /^sales/i;
const OPEN_WEEKS = 3;
// Keeps three blank week-ending columns after the last week with any sales entered, so the coming weeks can be
// filled in on the page. Headers copy the existing pattern ("wk_ending_2026-11-28" -> "wk_ending_2026-12-05").
// Blank weeks are ignored by the planner until someone enters a number.
function openSalesWeeks(sheets) {
  const name = Object.keys(sheets).find((n) => SALES_SHEET.test(n.trim()));
  const rows = name && sheets[name];
  if (!rows || !rows.length) return;
  const head = rows[0];
  const dated = head.map((h, ci) => ({ ci, m: String(h == null ? '' : h).match(/(\d{4})-(\d{2})-(\d{2})/) })).filter((x) => x.m);
  if (!dated.length) return;
  const last = dated[dated.length - 1];
  const filled = dated.filter((x) => rows.slice(1).some((r) => r[x.ci] != null && r[x.ci] !== ''));
  const open = dated.length - 1 - dated.indexOf(filled[filled.length - 1] || dated[0]);
  for (let k = 1; k <= OPEN_WEEKS - open; k++) {
    const when = new Date(Date.UTC(+last.m[1], last.m[2] - 1, +last.m[3] + 7 * k)).toISOString().slice(0, 10);
    head.push(String(head[last.ci]).replace(last.m[0], when));
  }
}

function renderSheets() {
  const names = Object.keys(state.sheets);
  $('sheet-tabs').innerHTML = names.map((n) => `<button type="button" role="tab" aria-selected="${n === state.tab}" data-tab="${esc(n)}">${esc(n)}</button>`).join('');
  const rows = state.sheets[state.tab] || [];
  const width = Math.max(...rows.map((r) => r.length), 0);
  const table = $('sheet-table');
  table.innerHTML = rows.map((row, ri) => '<tr>' + Array.from({ length: width }, (_, ci) => {
    const v = row[ci] == null ? '' : row[ci];
    if (ri === 0) return `<th>${esc(v)}</th>`;
    return `<td${String(v).length > 28 ? ' class="wide"' : ''}><input value="${esc(v)}" data-r="${ri}" data-c="${ci}" aria-label="${esc(rows[0][ci])}, row ${ri + 1}"></td>`;
  }).join('') + '</tr>').join('');
  // Sales history: Product and Warehouse stay in view while scrolling across the weeks.
  const lock = SALES_SHEET.test(String(state.tab).trim());
  table.classList.toggle('lock', lock);
  if (lock && table.rows[0]) table.style.setProperty('--first-col', `${table.rows[0].cells[0].offsetWidth}px`);
}
$('sheet-tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { state.tab = b.dataset.tab; renderSheets(); } });
$('sheet-table').addEventListener('change', (e) => {
  const { r, c } = e.target.dataset;
  const text = e.target.value.trim();
  state.sheets[state.tab][r][c] = text === '' ? null : Number.isFinite(Number(text)) ? Number(text) : text;
  state.edited = true;
  stopWatching();
  showSource();
  clearTimeout(state.timer);
  state.timer = setTimeout(run, 400);
});
function workbookBytes() {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(state.sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
}
$('download-btn').addEventListener('click', () => download(state.name || 'planner-workbook.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', workbookBytes()));
$('save-btn').addEventListener('click', async () => {
  if (!state.sheets) return;
  setStatus('Saving', true);
  const res = await fetch('/buildv2/api/workbook', { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Workbook-Name': encodeURIComponent(state.name) }, body: workbookBytes() }).catch(() => null);
  setStatus(res && res.ok ? 'Saved. Everyone who opens this page now starts from these inputs.' : `Not saved: ${res ? (await res.json().catch(() => ({}))).error || res.status : 'network error'}`);
});

// ── Draw everything, and start ────────────────────────────────────────────────
// The left menu: the URL hash names a view, or any section inside one (#inputs opens Overview at the inputs).
function showView() {
  const target = document.getElementById(location.hash.slice(1));
  const view = (target && target.closest('.view')) || $('overview');
  document.querySelectorAll('.view').forEach((v) => { v.hidden = v !== view; });
  document.querySelectorAll('.side a').forEach((a) => {
    if (a.getAttribute('href') === `#${view.id}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (target && target !== view) target.scrollIntoView(); else window.scrollTo(0, 0);
}
window.addEventListener('hashchange', showView);
showView();

// ── Settings: a form over rows of the Assumptions sheet ───────────────────────
// Each field rewrites its row's value as a sentence in the workbook's own wording, which the planner then parses
// (planner.js, parse). So the Assumptions sheet, the download and the saved workbook all stay in step.
const ASSUMPTIONS = /^assum/i;
const SETTINGS = [
  { id: 'set-fx', label: 'Exchange rate', row: /exchange/, read: (r) => r.read.fx, write: (v) => `1 USD = ${v} CAD` },
  { id: 'set-wait', label: 'Stockout rule', row: /stockout/, read: (r) => r.read.waitPct * 100,
    write: (v) => `If a product is out of stock: ${v}% of customers wait for it; ${+(100 - v).toFixed(1)}% cancel (lost sale)` },
  { id: 'set-deposit', label: 'Deposit terms (V1 and V2)', row: /deposit/, read: (r) => r.read.depositPct * 100,
    write: (v) => `${v}% at order; ${+(100 - v).toFixed(1)}% when the container ships` },
  { id: 'set-hold', label: 'Holding cost', row: /holding/, read: (r) => r.read.holdPctMonth * 100,
    write: (v) => `${v}% of unit cost per month for stock sitting in a warehouse` },
  { id: 'set-cash', label: 'Cost of cash', row: /cost of cash/, read: (r) => r.read.cashPctMonth * 100,
    write: (v) => `${v}% per month on money paid before goods arrive (deposits)` },
];
const assumptionRows = (sheets) => sheets[Object.keys(sheets).find((n) => ASSUMPTIONS.test(n.trim()))];

function renderSettings(r) {
  for (const f of SETTINGS) {
    const input = $(f.id);
    if (document.activeElement !== input) input.value = +f.read(r).toFixed(4);
  }
  $('set-wait-help').textContent = `They are served when stock lands. The other ${+(100 - r.read.waitPct * 100).toFixed(1)}% cancel and the sale is lost.`;
  $('set-deposit-help').textContent = `The other ${+(100 - r.read.depositPct * 100).toFixed(1)}% is paid when the container ships. Money paid before goods land is charged at the cost of cash below.`;
}
$('settings-form').addEventListener('change', (e) => {
  const f = SETTINGS.find((x) => x.id === e.target.id);
  const rows = state.sheets && assumptionRows(state.sheets);
  if (!f || !rows) return;
  if (!e.target.checkValidity() || e.target.value === '') { e.target.reportValidity(); return; }
  const value = +Number(e.target.value).toFixed(4);
  const row = rows.find((x, i) => i > 0 && f.row.test(String(x[0] == null ? '' : x[0]).toLowerCase()));
  if (row) row[1] = f.write(value); else rows.push([f.label, f.write(value)]);
  state.edited = true;
  stopWatching();
  showSource();
  renderSheets();
  clearTimeout(state.timer);
  state.timer = setTimeout(run, 300);
});
$('settings-reset').addEventListener('click', () => {
  const now = state.sheets && assumptionRows(state.sheets);
  const was = state.loaded && assumptionRows(state.loaded);
  if (!now || !was) return;
  now.splice(0, now.length, ...JSON.parse(JSON.stringify(was)));
  if ($('settings-form').contains(document.activeElement)) document.activeElement.blur(); // so every field refreshes
  for (const f of SETTINGS) $(f.id).value = ''; // clears any rejected entry until the re-run fills it
  showSource();
  renderSheets();
  run();
});
$('settings-save').addEventListener('click', () => $('save-btn').click());

function render() {
  const r = state.result;
  $('report').hidden = false;
  renderSettings(r);
  $('side').hidden = false;
  renderLead(r);
  $('rolled-note').hidden = !r.rolled;
  $('rolled-note').textContent = rolledText(r);
  renderNow(r);
  renderPlan(r);
  renderMap(r);
  renderSpace(r);
  renderStock(r);
  renderSales(r);
  renderEvents(r);
  renderDelays(r);
  renderNotes(r);
  renderMethod(r);
}
(async () => {
  setStatus('Loading', true);
  const res = await fetch('/buildv2/api/workbook').catch(() => null);
  if (res && res.ok) { loadBytes(await res.arrayBuffer(), decodeURIComponent(res.headers.get('X-Workbook-Name') || 'workbook.xlsx')); return; }
  setStatus('');
  $('empty').hidden = false;
})();
