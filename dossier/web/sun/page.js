// /sun: stand at home and look up at the noon sun. World axes are x east, y up, z south, in meters from the ground at
// the viewer's feet. The surroundings are private and come from the store; see scripts/build-sun-scene.py.
import * as THREE from 'three';

const $ = (id) => document.getElementById(id);
const RAD = Math.PI / 180;
const SKY = 60000;          // how far away the sun's marks are drawn, past the last mountain
const SUN_RADIUS = 0.267;   // degrees
const EYE = { patio: 1.7, roof: 11 };
const SMALL = 3;            // dot sizes in pixels
const LARGE = 12;

function failed(err, note) {
  console.error(err);
  $('scene').classList.add('empty');
  $('answer').textContent = "The view didn't load.";
  $('note').textContent = note;
}

let data, near, far, renderer;
try {
  const file = (name) => `/dossier/api/files/${name}`;
  const image = async (name) => {
    const t = await new THREE.TextureLoader().loadAsync(file(name));
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  const load = async () => {
    const res = await fetch(file('sun-scene.json'));
    if (!res.ok) throw new Error(`sun-scene.json ${res.status}`);
    return res.json();
  };
  [data, near, far] = await Promise.all([load(), image('sun-near.jpg'), image('sun-far.jpg')]);
  renderer = new THREE.WebGLRenderer({ canvas: $('view'), antialias: true });
} catch (err) {
  failed(err, 'Reload the page to try again.');
  throw err;
}

// ── Surroundings ────────────────────────────────────────────
const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const shorts = (b64) => new Int16Array(bytes(b64).buffer);

const scene = new THREE.Scene();
const HAZE = '#c3d6e6';
scene.fog = new THREE.FogExp2(HAZE, 0.000035);
near.anisotropy = far.anisotropy = renderer.capabilities.getMaxAnisotropy();

// A height grid as a surface. `axis` gives the position of each column (and row, north to south), `photoHalf` how far
// the photo reaches, and cells lying entirely within `hole` are left to the finer grid that covers them.
function surface(axis, heights, unit, photo, photoHalf, hole) {
  const n = axis.length;
  const pos = new Float32Array(n * n * 3);
  const uv = new Float32Array(n * n * 2);
  const index = [];
  for (let i = 0, v = 0; i < n; i++) {
    for (let j = 0; j < n; j++, v++) {
      pos.set([axis[j], heights[v] / unit, axis[i]], v * 3);
      uv.set([0.5 + axis[j] / photoHalf / 2, 0.5 - axis[i] / photoHalf / 2], v * 2);
      if (i === n - 1 || j === n - 1) continue;
      if (Math.max(Math.abs(axis[j]), Math.abs(axis[j + 1]), Math.abs(axis[i]), Math.abs(axis[i + 1])) <= hole) continue;
      index.push(v, v + n, v + 1, v + 1, v + n, v + n + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ map: photo, side: THREE.DoubleSide }));
  scene.add(mesh);
  return mesh;
}
const even = ({ half, cell }) => Array.from({ length: 2 * half / cell + 1 }, (_, i) => i * cell - half);
surface(even(data.near), shorts(data.near.cm), 100, near, data.mid.half, 0);
surface(even(data.mid), shorts(data.mid.cm), 100, near, data.mid.half, data.near.half);
// Slightly low, so its bare ground stays under the neighborhood where the two overlap.
surface(data.far.axis, shorts(data.far.dm), 10, far, data.far.half, data.mid.half).position.y = -2;

// A soft-edged white circle, for leaves, the day dots and the sun's glow.
function disc(soft) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 31);
  g.addColorStop(0, '#fff');
  if (!soft) g.addColorStop(0.85, '#fff');
  else g.addColorStop(0.2, 'rgba(255,255,255,.45)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
const DOT = disc(false);

for (const set of data.points) { // Trees, fences and cars: the lidar measurements themselves.
  const at = shorts(set.twoCm);
  const rgb = bytes(set.rgb);
  const pos = new Float32Array(at.length);
  const color = new Float32Array(at.length);
  const c = new THREE.Color();
  for (let i = 0; i < at.length; i += 3) {
    pos.set([at[i] / 50, at[i + 2] / 50, -at[i + 1] / 50], i);
    // The photo shows only the sunlit top, so lower points are darkened; the jitter keeps a tree from looking flat.
    const shade = (0.55 + 0.45 * Math.min(Math.max(at[i + 2], 0) / 500, 1)) * (0.8 + 0.4 * ((i * 0.618) % 1));
    c.setRGB(rgb[i] / 255, rgb[i + 1] / 255, rgb[i + 2] / 255, THREE.SRGBColorSpace).multiplyScalar(shade).toArray(color, i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  const leaves = new THREE.PointsMaterial({ size: set.size, vertexColors: true, map: DOT, alphaTest: 0.5 });
  // Without a limit, a leaf an arm's length away would be drawn as a ball over half the sky.
  leaves.onBeforeCompile = (s) => { s.vertexShader = s.vertexShader.replace('#include <logdepthbuf_vertex>', `gl_PointSize = min(gl_PointSize, ${(9 * Math.min(devicePixelRatio, 2)).toFixed(1)});\n#include <logdepthbuf_vertex>`); };
  scene.add(new THREE.Points(g, leaves));
}

{ // Sky: paler toward the horizon.
  const g = new THREE.SphereGeometry(SKY * 1.4, 32, 48);
  const p = g.attributes.position;
  const color = new Float32Array(p.count * 3);
  const low = new THREE.Color(HAZE);
  const high = new THREE.Color('#2a66ad');
  for (let i = 0; i < p.count; i++) low.clone().lerp(high, Math.max(0, p.getY(i) / (SKY * 1.4)) ** 0.55).toArray(color, i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false })));
}

scene.add(new THREE.HemisphereLight('#dcebff', '#8d8576', 1.7));
const light = new THREE.DirectionalLight('#fff4de', 2.2);
scene.add(light);

// ── The sun's path ──────────────────────────────────────────
const toward = (az, alt, r = SKY) => new THREE.Vector3(Math.sin(az * RAD) * Math.cos(alt * RAD), Math.sin(alt * RAD), -Math.cos(az * RAD) * Math.cos(alt * RAD)).multiplyScalar(r);
const fmt = (opts) => { const f = new Intl.DateTimeFormat('en-US', { timeZone: Analemma.ZONE, ...opts }); return (ms) => f.format(ms); };
const thisYear = Number(fmt({ year: 'numeric' })(Date.now()));
const YEARS = { standard: Analemma.year(Astronomy, data, thisYear, false), clock: Analemma.year(Astronomy, data, thisYear, true) };
const monthDay = fmt({ month: 'long', day: 'numeric' });
const month = fmt({ month: 'short' });
const clockTime = fmt({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const isFirst = (d) => new Date(d.ms).getUTCDate() === 1;

// Everything in the sky is drawn twice: faint through whatever is in the way, then solid where the sky is open.
const passes = (make) => [make({ depthTest: false, opacity: 0.35 }), make({ depthTest: true, opacity: 1 })];
function addTwice(group, make) {
  passes((m) => make({ ...m, transparent: true, depthWrite: false, fog: false })).forEach((o, i) => { o.renderOrder = i + 1; group.add(o); });
}

const figures = {};
for (const [name, days] of Object.entries(YEARS)) {
  const group = figures[name] = new THREE.Group();
  const at = days.map((d) => toward(d.az, d.alt));
  const line = [];
  days.forEach((d, i) => {
    const next = (i + 1) % days.length;
    if (name === 'standard' || d.dst === days[next].dst) line.push(at[i], at[next]); // clock time breaks where the clocks change
  });
  const geometry = (points) => new THREE.BufferGeometry().setFromPoints(points);
  const lineGeometry = geometry(line);
  addTwice(group, (m) => new THREE.LineSegments(lineGeometry, new THREE.LineBasicMaterial({ ...m, color: '#ffe9a8' })));
  for (const [points, size, color] of [[at, SMALL, '#ffe9a8'], [at.filter((_, i) => isFirst(days[i])), LARGE, '#ffffff']]) {
    const g = geometry(points);
    addTwice(group, (m) => new THREE.Points(g, new THREE.PointsMaterial({ ...m, color, map: DOT, sizeAttenuation: false, size: size * Math.min(devicePixelRatio, 2) })));
  }
  scene.add(group);
}

const sun = new THREE.Group();
addTwice(sun, (m) => new THREE.Mesh(new THREE.SphereGeometry(SKY * Math.tan(SUN_RADIUS * RAD), 24, 16), new THREE.MeshBasicMaterial({ ...m, color: '#fffdf0' })));
addTwice(sun, (m) => {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ ...m, map: disc(true), color: '#ffdf80', blending: THREE.AdditiveBlending }));
  s.scale.setScalar(SKY * Math.tan(7 * RAD));
  return s;
});
scene.add(sun);

// ── Words over the picture ──────────────────────────────────
const marks = [];
function mark(text, position, shift, noon) {
  const el = document.createElement('span');
  el.textContent = text;
  $('marks').append(el);
  marks.push({ el, position, shift, noon });
}
for (const [noon, days] of Object.entries(YEARS)) {
  // Facing the sun, west is on the right. Each name goes on the outside of its half of the 8.
  for (const d of days) if (isFirst(d)) mark(month(d.ms), toward(d.az, d.alt), d.ahead > 0 ? '12px, -50%' : 'calc(-100% - 12px), -50%', noon);
}
['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].forEach((name, i) => mark(name, toward(i * 45, 1), '-50%, -50%'));

// ── Looking around ──────────────────────────────────────────
const phone = matchMedia('(max-width: 720px)').matches; // wider and higher, so the 8 fits between the words and the buttons
const camera = new THREE.PerspectiveCamera(phone ? 85 : 75, 1, 0.2, SKY * 1.6);
camera.rotation.order = 'YXZ';
let yaw = Math.PI;            // 0 is north, positive turns left; start facing south
let pitch = (phone ? 55 : 48) * RAD;
let noon = 'standard';
let stand = 'patio';
let day = 0;

let waiting = false;
function draw() {
  if (waiting) return;
  waiting = true;
  requestAnimationFrame(() => {
    waiting = false;
    camera.position.y = EYE[stand];
    camera.rotation.set(pitch, yaw, 0);
    renderer.render(scene, camera);
    const { clientWidth: w, clientHeight: h } = $('view');
    const p = new THREE.Vector3();
    for (const m of marks) {
      p.copy(m.position).project(camera);
      const shown = p.z < 1 && Math.abs(p.x) < 1.1 && Math.abs(p.y) < 1.1 && (!m.noon || m.noon === noon);
      m.el.hidden = !shown;
      if (shown) m.el.style.transform = `translate(${((p.x + 1) / 2 * w).toFixed(1)}px, ${((1 - p.y) / 2 * h).toFixed(1)}px) translate(${m.shift})`;
    }
  });
}
function turn(dx, dy) { // degrees right and up
  yaw -= dx * RAD;
  pitch = Math.max(-80 * RAD, Math.min(89 * RAD, pitch + dy * RAD));
  draw();
}

let held = null;
$('view').addEventListener('pointerdown', (e) => {
  if (held) return;
  held = { id: e.pointerId, x: e.clientX, y: e.clientY };
  $('view').setPointerCapture(e.pointerId);
});
$('view').addEventListener('pointermove', (e) => {
  if (e.pointerId !== held?.id) return;
  const perPixel = camera.fov / $('view').clientHeight; // the picture follows the finger
  turn((held.x - e.clientX) * perPixel, (e.clientY - held.y) * perPixel);
  held.x = e.clientX;
  held.y = e.clientY;
});
for (const type of ['pointerup', 'pointercancel']) $('view').addEventListener(type, (e) => { if (e.pointerId === held?.id) held = null; });
$('view').addEventListener('keydown', (e) => {
  const way = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
  if (!way) return;
  e.preventDefault();
  turn(...way);
});

// ── Choosing a day, a noon and a place to stand ─────────────
const compass = (az) => ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(az / 45) % 8];
function show() {
  const d = YEARS[noon][day];
  sun.position.copy(toward(d.az, d.alt));
  light.position.copy(toward(d.az, d.alt, 100));
  for (const name of Object.keys(figures)) figures[name].visible = name === noon;
  $('answer').textContent = monthDay(d.ms);
  $('note').textContent = `At ${clockTime(d.ms)} the sun is ${Math.round(d.alt)}° up in the ${compass(d.az)}, at ${Math.round(d.az)}° on the compass.`;
  $('day').value = day;
  $('day').setAttribute('aria-valuetext', `${monthDay(d.ms)}, ${clockTime(d.ms)}`);
  for (const b of document.querySelectorAll('.choices button')) b.setAttribute('aria-pressed', String((b.dataset.noon || b.dataset.stand) === (b.dataset.noon ? noon : stand)));
  draw();
}
document.querySelector('.choices').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.noon) noon = b.dataset.noon; else stand = b.dataset.stand;
  show();
});
$('day').max = YEARS.standard.length - 1;
$('day').addEventListener('input', () => { day = Number($('day').value); show(); });

new ResizeObserver(() => {
  const { clientWidth: w, clientHeight: h } = $('view');
  if (!w || !h) return;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  draw();
}).observe($('view'));

const today = monthDay(Date.now());
day = Math.max(0, YEARS.standard.findIndex((d) => monthDay(d.ms) === today));
show();
