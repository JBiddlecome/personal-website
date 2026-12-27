// Where the noon sun stands on every day of a year. Runs in the browser (window.Analemma) and in Node (require),
// so scripts/check-analemma.js tests the real thing.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Analemma = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ZONE = 'America/Los_Angeles';
  const HOUR = 60 * 60 * 1000;
  const STANDARD = 8; // hours behind UTC in winter
  const hourThere = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', hourCycle: 'h23' });

  // One entry per day. With `clock` false, noon is 12:00 standard time all year (1:00 PM while daylight time is on),
  // which draws the unbroken figure 8. With `clock` true, noon is whenever clocks here say 12:00.
  //   az, alt: degrees clockwise from north and above level, refraction included
  //   ahead:   minutes the sun runs ahead of the clock's average; its sign says which side of the figure this is
  //   dst:     whether daylight time is on
  function year(Astronomy, place, y, clock) {
    const observer = new Astronomy.Observer(place.lat, place.lon, place.meters);
    const days = [];
    for (let ms = Date.UTC(y, 0, 1, 12 + STANDARD); new Date(ms).getUTCFullYear() === y; ms += 24 * HOUR) {
      const dst = Number(hourThere.format(ms)) === 13;
      const at = new Date(clock && dst ? ms - HOUR : ms);
      const eq = Astronomy.Equator('Sun', at, observer, true, true);
      const hor = Astronomy.Horizon(at, observer, eq.ra, eq.dec, 'normal');
      const real = Astronomy.HourAngle('Sun', at, observer);
      const average = at.getUTCHours() + at.getUTCMinutes() / 60 - 12 + place.lon / 15;
      days.push({ ms: at.getTime(), az: hor.azimuth, alt: hor.altitude, dst, ahead: (((real - average + 36) % 24) - 12) * 60 });
    }
    return days;
  }

  return { year, ZONE };
});
