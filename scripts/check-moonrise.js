// Checks assets/moon/moonrise.js against reference times:  node scripts/check-moonrise.js
// The references come from a separate Python program (Skyfield with NASA JPL's DE421 ephemeris, its own refraction
// formula, the exact viewing spot). Rebuilding the skyline for another spot makes them out of date.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'assets', 'moon');
const lib = require(path.join(dir, 'vendor', 'astronomy.browser.min.js'));
const Moonrise = require(path.join(dir, 'moonrise.js'));
const sky = JSON.parse(fs.readFileSync(path.join(dir, 'skyline.json'), 'utf8'));
const model = Moonrise.create(lib.Observer ? lib : globalThis.Astronomy, sky);
const LIMIT_S = 6;

// [top edge appears, bottom edge clears], milliseconds since 1970
const REFERENCE = [
  [1738873757026, 1738873951558],
  [1800041546123, 1800041698994],
  [1861213776200, 1861213914569],
  [1913172664112, 1913172795684],
  [1958511425421, 1958511567188],
  [2007341485205, 2007341630254],
  [2055722087029, 2055722268904],
  [2104636242377, 2104636378256],
  [2159725030820, 2159725171797],
  [2211144933905, 2211145139569],
  [2266146453955, 2266146578906],
  [2324270962086, 2324271148356],
  [2379453754182, 2379453892610],
  [2434719683062, 2434719839478],
  [2489714336982, 2489714528203],
];

let worst = 0;
for (const [first, clear] of REFERENCE) {
  const [r] = model.upcoming(first - Moonrise.HOUR, 1);
  const off = [(r.first - first) / 1000, (r.clear - clear) / 1000];
  worst = Math.max(worst, ...off.map(Math.abs));
  console.log(new Date(first).toISOString(), off.map((s) => `${s.toFixed(1)} s`).join(', '));
}
console.log(`worst ${worst.toFixed(1)} s, limit ${LIMIT_S} s`);
process.exit(worst <= LIMIT_S ? 0 : 1);
