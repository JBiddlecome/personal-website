// Checks dossier/web/sun/analemma.js against published values:  node scripts/check-analemma.js
const assert = require('assert');
const path = require('path');
const lib = require(path.join(__dirname, '..', 'assets', 'moon', 'vendor', 'astronomy.browser.min.js'));
const Astronomy = lib.Observer ? lib : globalThis.Astronomy;
const Analemma = require(path.join(__dirname, '..', 'dossier', 'web', 'sun', 'analemma.js'));
const place = { lat: 34.2, lon: -118.34, meters: 205 }; // rounded, as in assets/moon/moonrise.js

const near = (a, b, within, what) => assert(Math.abs(a - b) <= within, `${what}: got ${a}, expected ${b}`);
const day = (days, m, d) => days.find((x) => { const t = new Date(x.ms); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d; });

const standard = Analemma.year(Astronomy, place, 2026, false);
const clock = Analemma.year(Astronomy, place, 2026, true);
assert.equal(standard.length, 365);
assert.equal(Analemma.year(Astronomy, place, 2028, false).length, 366);

// The equation of time's four turning points, and the solstices' noon heights (90 - latitude +/- 23.44).
near(day(standard, 2, 11).ahead, -14.2, 0.2, 'February low');
near(day(standard, 5, 14).ahead, 3.7, 0.2, 'May high');
near(day(standard, 7, 26).ahead, -6.5, 0.2, 'July low');
near(day(standard, 11, 3).ahead, 16.4, 0.2, 'November high');
near(Math.max(...standard.map((d) => d.alt)), 90 - 34.2 + 23.44, 0.1, 'June noon height');
near(Math.min(...standard.map((d) => d.alt)), 90 - 34.2 - 23.44, 0.1, 'December noon height');

// Clock noon is the same instant in winter and an hour earlier from March 8 to October 31, 2026.
const moved = clock.filter((d, i) => d.ms !== standard[i].ms);
assert(clock.every((d, i) => standard[i].ms - d.ms === (d.dst ? 3600000 : 0)));
assert.equal(new Date(moved[0].ms).toISOString(), '2026-03-08T19:00:00.000Z');
assert.equal(new Date(moved[moved.length - 1].ms).toISOString(), '2026-10-31T19:00:00.000Z');
assert(day(clock, 6, 21).az < 140 && day(standard, 6, 21).az > 170, 'an hour earlier puts the June sun well east of south');
console.log('analemma ok');
