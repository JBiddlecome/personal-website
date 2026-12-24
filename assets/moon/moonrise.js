// When the moon crosses the skyline, as seen from one spot in Burbank.
// Runs in the browser (window.Moonrise) and in Node (require), so scripts/check-moonrise.js tests the real thing.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Moonrise = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Rounded to about half a mile on purpose. The skyline file was cast from the exact spot, which is what
  // matters; for the moon's own position this rounding moves the answer by about a second.
  const PLACE = { lat: 34.2, lon: -118.34, meters: 205 };
  const MOON_RADIUS_KM = 1737.4;
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const RAD = Math.PI / 180;
  const COLUMNS = 26; // half the number of vertical slices the disc is tested in (about 0.01 degrees each)

  function create(Astronomy, sky) {
    const observer = new Astronomy.Observer(PLACE.lat, PLACE.lon, PLACE.meters);
    const last = sky.alt.length - 1;

    // Skyline height in degrees at a compass bearing.
    function skyline(az) {
      const x = Math.min(Math.max((az - sky.az0) / sky.step, 0), last);
      const i = Math.min(Math.floor(x), last - 1);
      return (sky.alt[i] + (sky.alt[i + 1] - sky.alt[i]) * (x - i)) / 1000;
    }

    const refract = (alt) => alt + Astronomy.Refraction('normal', alt);

    function position(body, date) {
      const eq = Astronomy.Equator(body, date, observer, true, true);
      const hor = Astronomy.Horizon(date, observer, eq.ra, eq.dec, null);
      return { az: hor.azimuth, alt: hor.altitude, km: eq.dist * Astronomy.KM_PER_AU };
    }

    // The moon's disc at one moment. All angles in degrees, as the eye sees them (refraction included).
    //   showing: how far the disc's highest point relative to the skyline is above it; > 0 means visible
    //   clear:   same for the disc's lower edge; > 0 means the whole moon is up
    function at(ms) {
      const m = position('Moon', new Date(ms));
      const radius = Math.asin(MOON_RADIUS_KM / m.km) / RAD;
      const top = refract(m.alt + radius);
      const bottom = refract(m.alt - radius); // refraction squashes a low moon slightly
      const alt = (top + bottom) / 2;
      const halfHeight = (top - bottom) / 2;
      const halfWidth = radius / Math.cos(m.alt * RAD);
      let showing = -Infinity;
      let clear = Infinity;
      let area = 0;
      let areaUp = 0;
      for (let i = -COLUMNS; i <= COLUMNS; i++) {
        const u = i / COLUMNS;
        const h = halfHeight * Math.sqrt(1 - u * u);
        const edge = skyline(m.az + u * halfWidth);
        showing = Math.max(showing, alt + h - edge);
        clear = Math.min(clear, alt - h - edge);
        area += 2 * h;
        areaUp += Math.min(Math.max(alt + h - edge, 0), 2 * h);
      }
      return { ms, az: m.az, alt, trueAlt: m.alt, radius, halfWidth, halfHeight, showing, clear, fraction: areaUp / area };
    }

    // Time in [lo, hi] when at(t)[key] turns positive.
    function bisect(key, lo, hi) {
      while (hi - lo > 50) {
        const mid = (lo + hi) / 2;
        if (at(mid)[key] > 0) hi = mid; else lo = mid;
      }
      return hi;
    }

    function firstPositive(key, from, limit) {
      for (let t = from; t < limit; t += MINUTE) {
        if (at(t + MINUTE)[key] > 0) return bisect(key, t, t + MINUTE);
      }
      return null;
    }

    // First crossing whose sea-level moonrise is after `from`.
    function riseAfterFlat(from) {
      const rise = Astronomy.SearchRiseSet('Moon', observer, +1, new Date(from), 3);
      if (!rise) return null;
      const flat = rise.date.getTime();
      const first = firstPositive('showing', flat - 10 * MINUTE, flat + 4 * HOUR);
      const clear = first && firstPositive('clear', first - MINUTE, first + HOUR);
      if (!clear) return null;
      const mid = at((first + clear) / 2);
      const sun = position('Sun', new Date(mid.ms));
      const light = Astronomy.Illumination('Moon', new Date(mid.ms));
      const dAz = (sun.az - mid.az) * RAD;
      return {
        flat, first, clear,
        az: mid.az, alt: mid.alt,
        overVerdugos: mid.az <= sky.verdugoEnd,
        sunAlt: sun.alt,
        lit: light.phase_fraction,
        phase: Astronomy.MoonPhase(new Date(mid.ms)), // 0 new, 90 first quarter, 180 full, 270 last quarter
        // Which way the bright side faces: degrees clockwise from straight up.
        tilt: Math.atan2(Math.cos(sun.alt * RAD) * Math.sin(dAz),
          Math.sin(sun.alt * RAD) * Math.cos(mid.trueAlt * RAD)
          - Math.cos(sun.alt * RAD) * Math.sin(mid.trueAlt * RAD) * Math.cos(dAz)) / RAD
      };
    }

    // `count` crossings in a row, starting with the first that has not finished by `ms`.
    function upcoming(ms, count) {
      const out = [];
      let from = ms - 5 * HOUR;
      while (out.length < count) {
        const r = riseAfterFlat(from);
        if (!r) break;
        if (r.clear > ms) out.push(r);
        from = r.flat + 20 * HOUR;
      }
      return out;
    }

    // The crossing that begins between two moments (a local calendar day), or null: about once a month a day has none.
    function between(start, end) {
      let from = start - 5 * HOUR;
      for (;;) {
        const r = riseAfterFlat(from);
        if (!r || r.first >= end) return null;
        if (r.first >= start) return r;
        from = r.flat + 20 * HOUR;
      }
    }

    return { at, skyline, upcoming, between, sunAlt: (ms) => position('Sun', new Date(ms)).alt };
  }

  return { create, PLACE, MINUTE, HOUR, DAY };
});
