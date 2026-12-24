(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const { MINUTE, HOUR, DAY } = Moonrise;
  const ZONE = 'America/Los_Angeles'; // every time on the page is Burbank time, wherever it is read
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let model;
  try {
    const res = await fetch('/assets/moon/skyline.json');
    if (!res.ok) throw new Error(`skyline ${res.status}`);
    const data = await res.json();
    model = Moonrise.create(window.Astronomy, data);
    model.data = data;
  } catch (err) {
    console.error(err);
    $('scene').classList.add('empty');
    $('answer').textContent = "The skyline didn't load.";
    $('note').textContent = 'Reload the page to try again.';
    return;
  }

  // ── Dates and words ───────────────────────────────────────
  const fmt = (opts) => { const f = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, ...opts }); return (ms) => f.format(ms); };
  const clock = fmt({ hour: 'numeric', minute: '2-digit' });
  const clockSec = fmt({ hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const longDate = fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const shortDate = fmt({ weekday: 'short', month: 'short', day: 'numeric' });
  const isoParts = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
  const isoDate = (ms) => isoParts.format(ms);
  const shiftDate = (iso, days) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
  // Midnight in Burbank is 07:00 or 08:00 UTC depending on daylight time.
  function midnight(iso) {
    const early = Date.parse(`${iso}T07:00:00Z`);
    return isoDate(early) === iso ? early : early + HOUR;
  }
  const inRange = (iso) => /^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(Date.parse(iso)) && iso >= $('date').min && iso <= $('date').max;

  const compass = (az) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE'][Math.round(az / 22.5)]; // the moon rises in the east half
  const span = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)} min ${s % 60} s`; };
  function phaseName(p) {
    const near = (a) => Math.abs(((p - a + 540) % 360) - 180) < 6.2;
    if (near(0)) return 'New';
    if (near(90)) return 'First quarter';
    if (near(180)) return 'Full';
    if (near(270)) return 'Last quarter';
    return `${p < 180 ? 'Waxing' : 'Waning'} ${p < 90 || p > 270 ? 'crescent' : 'gibbous'}`;
  }
  const skyName = (r) => (r.sunAlt > -0.8 ? 'Daylight' : r.sunAlt > -12 ? 'Twilight' : 'Dark');
  const isDay = (r) => r.sunAlt > -0.8;

  const ROOFTOPS = 4.6; // degrees; neighboring one-story roofs seen from ground level reach about 4.2
  function until(ms) {
    const m = Math.round((ms - Date.now()) / MINUTE);
    if (m < 0 || m > 48 * 60) return '';
    if (m < 1) return 'Any moment now. ';
    const h = Math.floor(m / 60);
    const parts = [h && `${h} hour${h > 1 ? 's' : ''}`, m % 60 && `${m % 60} minute${m % 60 > 1 ? 's' : ''}`].filter(Boolean);
    return `The top edge appears in ${parts.join(' ')}. `;
  }
  function describe(r) {
    const late = Math.round((r.first - r.flat) / MINUTE);
    let s = until(r.first);
    if (r.overVerdugos) s += `The ridge holds it back ${late} minutes past sea-level moonrise at ${clock(r.flat)}.`;
    else s += 'This one comes up past the south end of the range, where the ground is nearly level. Rooftops and trees will hide it for longer.';
    if (r.overVerdugos && r.alt < ROOFTOPS) s += ' The ridge is low that way, about level with nearby rooftops, so watch from upstairs.';
    if (r.lit < 0.02) s += ' It is too close to new to see.';
    else if (isDay(r)) s += r.lit < 0.3 ? ' The sun will be up, so the thin crescent will be very hard to see.' : ' The sun will be up, so look for a pale daytime moon.';
    return s;
  }

  // ── Drawing ───────────────────────────────────────────────
  // Lit part of a unit disc with the bright side up; the caller rotates it.
  function litPath(k) {
    const ry = Math.abs(1 - 2 * k).toFixed(4);
    return `M-1 0A1 1 0 0 1 1 0A1 ${ry} 0 0 ${k < 0.5 ? 0 : 1} -1 0Z`;
  }
  const discIcon = (r) => `<svg class="disc" viewBox="-1.1 -1.1 2.2 2.2" aria-hidden="true"><circle r="1" fill="#1f3a5f"/><path d="${litPath(r.lit)}" fill="#f0d48c" transform="rotate(${r.tilt.toFixed(1)})"/></svg>`;

  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const rgb = (c) => `rgb(${c.join(',')})`;
  // Sun height, sky at the top, sky at the ridge, nearest hill. The east at dusk has the pink band opposite the sun.
  const SKIES = [
    [-18, '#0b1430', '#1d2f57', '#060a14'],
    [-9, '#14224a', '#4a4f83', '#0a0f1e'],
    [-3, '#294a82', '#c08fa0', '#161c2c'],
    [3, '#2f639e', '#b9c3d6', '#26352f'],
    [15, '#2a649f', '#a3c6e2', '#33483a']
  ].map(([a, ...c]) => [a, c.map(hex)]);
  function palette(sunAlt) {
    if (sunAlt <= SKIES[0][0]) return SKIES[0][1];
    for (let i = 1; i < SKIES.length; i++) {
      const [a0, c0] = SKIES[i - 1];
      const [a1, c1] = SKIES[i];
      if (sunAlt < a1) return c0.map((c, j) => mix(c, c1[j], (sunAlt - a0) / (a1 - a0)));
    }
    return SKIES[SKIES.length - 1][1];
  }

  const view = $('view');
  let event = null; // the crossing on screen
  let shown = 0;    // the moment on screen
  let frame = null; // geometry of the current drawing

  const range = () => [event.first - 3 * MINUTE, event.clear + 8 * MINUTE];

  function drawScene() {
    if (!event) return;
    const w = view.clientWidth;
    const h = view.clientHeight;
    const phone = w <= 720;
    const px = phone ? 78 : Math.min(118, Math.max(92, w / 12)); // pixels per degree, the same both ways
    const mid = model.at((event.first + event.clear) / 2);
    const cx = w * (phone ? 0.42 : 0.62);
    const cy = h * (phone ? 0.7 : 0.69);
    const X = (az) => cx + (az - mid.az) * px;
    const Y = (alt) => cy - (alt - mid.alt) * px;
    const [top, low, hill] = palette(event.sunAlt);
    const d = model.data;
    const a0 = mid.az - cx / px - 0.2;
    const a1 = mid.az + (w - cx) / px + 0.2;
    const line = (heights, step, unit) => {
      const i0 = Math.max(0, Math.floor((a0 - d.az0) / step));
      const i1 = Math.min(heights.length - 1, Math.ceil((a1 - d.az0) / step));
      let p = '';
      for (let i = i0; i <= i1; i++) p += `${p ? 'L' : 'M'}${X(d.az0 + i * step).toFixed(1)} ${Y(heights[i] / unit).toFixed(1)}`;
      return { p, close: `L${X(d.az0 + i1 * step).toFixed(1)} ${h + 5}L${X(d.az0 + i0 * step).toFixed(1)} ${h + 5}Z` };
    };
    const ridge = line(d.alt, d.step, 1000);
    const depth = [1, 0.86, 0.74, 0.62, 0.42]; // nearest to farthest: how far each hill has moved from haze to its own colour
    const layers = d.layers.map((l, i) => { const s = line(l, d.coarseStep, 100); return `<path d="${s.p}${s.close}" fill="${rgb(mix(low, hill, depth[i]))}"/>`; }).reverse();

    const [t0, t1] = range();
    let path = '';
    for (let t = t0; t <= t1; t += MINUTE) { const s = model.at(t); path += `${path ? 'L' : 'M'}${X(s.az).toFixed(1)} ${Y(s.alt).toFixed(1)}`; }
    const ghost = (ms) => { const s = model.at(ms); return { x: X(s.az), y: Y(s.alt), rx: s.halfWidth * px, ry: s.halfHeight * px }; };
    const g1 = ghost(event.first);
    const g2 = ghost(event.clear);
    const ring = (g) => `<ellipse cx="${g.x.toFixed(1)}" cy="${g.y.toFixed(1)}" rx="${g.rx.toFixed(1)}" ry="${g.ry.toFixed(1)}" fill="none" stroke="#fff" stroke-opacity=".6" stroke-dasharray="2 4"/>`;
    const night = Math.min(1, Math.max(0, (2 - event.sunAlt) / 12));

    view.innerHTML = `
      <defs>
        <linearGradient id="g-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${rgb(top)}"/><stop offset=".72" stop-color="${rgb(low)}"/></linearGradient>
        <radialGradient id="g-glow"><stop offset=".12" stop-color="#fff3d2" stop-opacity="${(0.5 * night * event.lit).toFixed(2)}"/><stop offset="1" stop-color="#fff3d2" stop-opacity="0"/></radialGradient>
        <linearGradient id="g-foot" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${rgb(hill)}" stop-opacity="0"/><stop offset="1" stop-color="${rgb(mix(hill, [0, 0, 0], 0.35))}"/></linearGradient>
      </defs>
      <rect width="${w}" height="${h}" fill="url(#g-sky)"/>
      <path d="${path}" fill="none" stroke="#fff" stroke-opacity=".35" stroke-dasharray="1 7" stroke-linecap="round" stroke-width="2"/>
      ${ring(g2)}
      <g id="moon">
        <circle r="5.5" fill="url(#g-glow)"/>
        <circle r="1" fill="#fff" fill-opacity="${(0.09 * night).toFixed(3)}"/>
        <path d="${litPath(event.lit)}" transform="rotate(${event.tilt.toFixed(1)})" fill="${night > 0.4 ? '#fdf4da' : '#f6f7f8'}" fill-opacity="${(0.82 + 0.18 * night).toFixed(2)}"/>
      </g>
      <path d="${ridge.p}${ridge.close}" fill="${rgb(mix(low, hill, depth[3]))}"/>
      ${layers.join('')}
      <path d="${ridge.p}" fill="none" stroke="#fff" stroke-opacity=".22"/>
      <rect y="${h * 0.76}" width="${w}" height="${h * 0.24}" fill="url(#g-foot)"/>
      ${ring(g1)}
      <text x="${(g2.x + g2.rx + 12).toFixed(1)}" y="${(g2.y + 5).toFixed(1)}">Clear ${clock(event.clear)}</text>
      <text x="${(g1.x + g1.rx + 12).toFixed(1)}" y="${(g1.y + g1.ry).toFixed(1)}">Top edge ${clock(event.first)}</text>`;
    frame = { X, Y, px };
    placeBox({ left: cx / px, right: (w - cx) / px, up: cy / px, down: (h - cy) / px }, mid);
    show(shown);
  }

  // The whole ridge at one scale both ways, with a box around the part drawn above. It never moves; the box does.
  const strip = $('strip');
  const WEST = 44; // compass bearings at the strip's left and right edges
  const EAST = 136;
  const FLOOR = -0.8;
  const CEILING = 12;
  let stripPx = 0;
  const SX = (az) => (az - WEST) * stripPx;
  const SY = (alt) => (CEILING - alt) * stripPx;

  function drawStrip() {
    const w = strip.clientWidth;
    if (!w) return;
    stripPx = w / (EAST - WEST);
    const base = SY(FLOOR);
    const d = model.data;
    const land = (from, to) => {
      let p = `M${SX(from).toFixed(1)} ${base.toFixed(1)}`;
      for (let az = from; az < to; az += 0.1) p += `L${SX(az).toFixed(1)} ${SY(model.skyline(az)).toFixed(1)}`;
      return `${p}L${SX(to).toFixed(1)} ${SY(model.skyline(to)).toFixed(1)}V${base.toFixed(1)}Z`;
    };
    const label = (az, text, anchor) => `<text x="${SX(az).toFixed(1)}" y="${(base + 20).toFixed(1)}" text-anchor="${anchor}">${text}</text>`;
    strip.setAttribute('height', Math.ceil(base + 26));
    strip.innerHTML = `
      <path class="ground" d="${land(WEST, d.verdugoEnd)}"/>
      <path class="beyond" d="${land(d.verdugoEnd, EAST)}"/>
      <g class="dots"></g>
      <g class="slide" hidden><rect rx="3"/><circle r="5"/></g>
      ${label(WEST, 'Northeast', 'start')}${label(90, 'East', 'middle')}${label(EAST, 'Southeast', 'end')}
      <text x="${w}" y="${(SY(8.6)).toFixed(1)}" text-anchor="end">Past the Verdugos</text>`;
    drawDots();
  }
  function drawDots() { // just above the crest, so they stand out against the sky
    const r = Math.max(1.6, Math.min(3, stripPx / 4));
    strip.querySelector('.dots').innerHTML = list.map((e) => `<circle cx="${SX(e.az).toFixed(1)}" cy="${(SY(e.alt) - r - 3).toFixed(1)}" r="${r}"/>`).join('');
  }
  // `reach` is how many degrees the big picture shows on each side of the moon; `mid` is the moon halfway up.
  function placeBox(reach, mid) {
    const slide = strip.querySelector('.slide');
    if (!slide) return;
    slide.toggleAttribute('hidden', !mid);
    if (!mid) { strip.setAttribute('aria-label', 'The whole ridge from northeast to southeast'); return; }
    const x0 = Math.max(WEST, mid.az - reach.left);
    const x1 = Math.min(EAST, mid.az + reach.right);
    const y0 = Math.min(CEILING, mid.alt + reach.up);
    const y1 = Math.max(FLOOR, mid.alt - reach.down);
    const box = slide.querySelector('rect');
    box.setAttribute('x', ((x0 - mid.az) * stripPx).toFixed(1));
    box.setAttribute('width', ((x1 - x0) * stripPx).toFixed(1));
    box.setAttribute('y', ((mid.alt - y0) * stripPx).toFixed(1));
    box.setAttribute('height', ((y0 - y1) * stripPx).toFixed(1));
    slide.style.transform = `translate(${SX(mid.az).toFixed(1)}px, ${SY(mid.alt).toFixed(1)}px)`;
    strip.setAttribute('aria-label', `The whole ridge from northeast to southeast. This moonrise is at ${Math.round(mid.az)} degrees, ${compass(mid.az)}.`);
  }

  function show(ms) {
    if (!event) return;
    const [t0, t1] = range();
    shown = Math.min(Math.max(ms, t0), t1);
    const s = model.at(shown);
    if (frame) $('moon').setAttribute('transform', `translate(${frame.X(s.az).toFixed(2)} ${frame.Y(s.alt).toFixed(2)}) scale(${(s.halfWidth * frame.px).toFixed(2)} ${(s.halfHeight * frame.px).toFixed(2)})`);
    const state = s.showing <= 0 ? 'behind the ridge' : s.clear > 0 ? 'all clear' : `${Math.min(99, Math.max(1, Math.round(s.fraction * 100)))}% up`;
    $('time').value = Math.round((shown - t0) / (t1 - t0) * 1000);
    $('readout').textContent = `${clockSec(shown)}, ${state}`;
    $('time').setAttribute('aria-valuetext', $('readout').textContent);
  }

  // ── Playing, and following the real thing ─────────────────
  let playing = 0;
  let follow = false; // the crossing is happening right now and nobody has touched the slider
  function stop() { cancelAnimationFrame(playing); playing = 0; $('play').classList.remove('on'); $('play').setAttribute('aria-label', 'Play the crossing'); }
  function play(from, to, seconds) {
    stop();
    $('play').classList.add('on');
    $('play').setAttribute('aria-label', 'Pause');
    let start = null;
    const step = (now) => {
      start ??= now;
      const t = Math.min((now - start) / (seconds * 1000), 1);
      show(from + (to - from) * t);
      if (t < 1) playing = requestAnimationFrame(step); else stop();
    };
    playing = requestAnimationFrame(step);
  }
  $('play').addEventListener('click', () => {
    if (playing) { stop(); return; }
    follow = false;
    const [t0, t1] = range();
    const from = shown >= t1 - 1000 ? t0 : shown;
    play(from, t1, Math.max(1, 12 * (t1 - from) / (t1 - t0)));
  });
  $('time').addEventListener('input', () => {
    stop();
    follow = false;
    const [t0, t1] = range();
    show(t0 + (t1 - t0) * $('time').value / 1000);
  });

  // ── Choosing a day ────────────────────────────────────────
  let chosen = null; // ISO date from the picker, or null for "whatever comes next"
  let list = model.upcoming(Date.now(), 30);

  function select(iso, animate) {
    stop();
    chosen = iso;
    const r = iso ? model.between(midnight(iso), midnight(shiftDate(iso, 1))) : list[0];
    const day = iso || isoDate(r.first);
    $('date').value = day;
    history.replaceState(null, '', iso ? `?date=${iso}` : location.pathname);
    $('scene').classList.toggle('empty', !r);
    $('figures').hidden = !r;
    for (const row of $('rows').children) { if (row.dataset.date === day) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current'); }
    if (!r) {
      event = frame = null;
      placeBox(null, null);
      view.innerHTML = '';
      const after = model.upcoming(midnight(shiftDate(iso, 1)) - 1, 5).find((x) => x.first >= midnight(shiftDate(iso, 1)));
      $('when').textContent = longDate(midnight(iso) + 12 * HOUR);
      $('answer').textContent = 'No moonrise this day';
      $('note').textContent = `The moon rises about 50 minutes later each day, so once a month it skips a date. The next one clears at ${clock(after.clear)} on ${shortDate(after.first)}.`;
      return;
    }
    event = r;
    $('when').textContent = `${longDate(r.first)}, from my house in Burbank`;
    $('answer').textContent = r.overVerdugos ? `The moon clears the Verdugos at ${clock(r.clear)}` : `The moon rises south of the Verdugos at ${clock(r.clear)}`;
    $('note').textContent = describe(r);
    $('f-first').textContent = clockSec(r.first);
    $('f-clear').textContent = clockSec(r.clear);
    $('f-took').textContent = span(r.clear - r.first);
    $('f-where').textContent = `${Math.round(r.az)}° ${compass(r.az)}`;
    follow = Date.now() >= range()[0] && Date.now() <= range()[1];
    shown = follow ? Date.now() : (r.first + r.clear) / 2;
    drawScene();
    if (animate && !calm && !follow) play(r.first - 45 * 1000, r.clear, 7);
  }

  function renderRows() {
    $('rows').innerHTML = list.map((r) => {
      const iso = isoDate(r.first);
      const day = isDay(r);
      return `<tr data-date="${iso}"${day ? ' class="day"' : ''}${event && isoDate(event.first) === iso ? ' aria-current="true"' : ''}>
        <td><button type="button">${shortDate(r.first)}</button></td>
        <td>${clock(r.first)}</td><td>${clock(r.clear)}</td>
        <td class="wide">${Math.round(r.az)}°${r.overVerdugos ? '' : ', south of the range'}</td>
        <td>${discIcon(r)}<span class="wide">${phaseName(r.phase)}, </span>${Math.round(r.lit * 100)}%</td>
        <td class="wide">${skyName(r)}</td></tr>`;
    }).join('');
    if (stripPx) drawDots();
  }

  $('rows').addEventListener('click', (e) => {
    const row = e.target.closest('button') && e.target.closest('tr');
    if (!row) return;
    select(row.dataset.date, true);
    $('scene').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'end' });
  });
  $('more').addEventListener('click', () => { list = model.upcoming(list[0].first, list.length + 30); renderRows(); });
  $('date').addEventListener('change', () => { if (inRange($('date').value)) select($('date').value, true); });
  $('pick').addEventListener('submit', (e) => e.preventDefault());
  const step = (n) => () => { const iso = shiftDate($('date').value || isoDate(Date.now()), n); if (inRange(iso)) select(iso, true); };
  $('prev').addEventListener('click', step(-1));
  $('next').addEventListener('click', step(1));
  $('reset').addEventListener('click', () => select(null, true));

  // Once a second: follow a crossing in progress. When one ends, move on to the next.
  setInterval(() => {
    const now = Date.now();
    if (follow) show(now);
    if (now > list[0].clear + 8 * MINUTE) {
      list = model.upcoming(now, list.length);
      renderRows();
      if (!chosen) select(null, false);
    } else if (!chosen && event) $('note').textContent = describe(event);
  }, 1000);

  const resize = new ResizeObserver(() => { drawStrip(); drawScene(); });
  const asked = new URLSearchParams(location.search).get('date');
  drawStrip();
  renderRows();
  select(asked && inRange(asked) ? asked : null, true);
  resize.observe(view);
})();
