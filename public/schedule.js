// Shift schedule: groups work 2 day shifts, then 2 night shifts, then rest.
// cfg = { order: ['A','B','D','C'], anchor: 'YYYY-MM-DD' }  -> order[0] starts its 1ST DAY on the anchor date,
// the next group starts 2 days later, and so on. The night group is the group that worked days two days earlier.
(function () {
  function dayNum(s) { const p = s.split('-').map(Number); return Math.round(Date.UTC(p[0], p[1] - 1, p[2]) / 86400000); }
  function mod(a, n) { return ((a % n) + n) % n; }
  function dutyFor(cfg, date, period) {
    const G = cfg.order.length, t = dayNum(date) - dayNum(cfg.anchor);
    const u = period === 'n' ? t - 2 : t;
    const group = cfg.order[mod(Math.floor(u / 2), G)], second = mod(u, 2) === 1;
    return { group, code: period === 'n' ? (second ? '2ND NIGHT' : '1ST NIGHT') : (second ? '2ND DAY' : '1ST DAY') };
  }
  function shiftFor(cfg, date, period, group) { const d = dutyFor(cfg, date, period); return d.group === group ? d.code : ''; }
  window.Schedule = { dutyFor, shiftFor, dayNum };
})();
