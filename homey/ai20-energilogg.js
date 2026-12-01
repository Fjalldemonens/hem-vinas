// AI 20 · Energilogg. Körs varje timme (och kan startas för hand).
// Samlar timvärden för husets förbrukning och elpriset så att batteriets schema kan optimeras.
// Skriver variabeln "AI Energilogg" (nyast först, högst MAX_DAYS dygn):
//   {"u":ms,"v":1,"days":[{"d":"2026-12-01","imp":[24],"exp":[24],"nat":[24],"sol":[24],"bat":[24],"ev":[24],"hus":[24],"soc":[24]}]}
//   imp/exp = köp-/säljpris öre/kWh (timsnitt av kvartspriserna i AI Elpriser)
//   nat = elmätaren W (+ köper, − säljer), sol = solceller W, bat = husbatteri W (+ laddar, − laddar ur),
//   ev = laddbox W, hus = husets egen förbrukning W = nat + sol − bat − ev, soc = batteri % (timsnitt).
//   W-värden är timsnitt = Wh för timmen. null = saknas. Innevarande timme är ofullständig tills nästa körning.
// Idag och igår läses om varje körning ur Insights, så en missad körning tas igen.

// === KONFIG (husspecifikt) ===
const GRID = '';         // elmätarens id; tomt = enhet med meter_power.imported eller namnet "Elmätare"
const BATTERY = '';      // tomt = typ battery utan charging_target_level (inte elbilen)
const TZ = 'Europe/Stockholm';
const MAX_DAYS = 45;
const VAR = 'AI Energilogg';
// === SLUT KONFIG ===

const all = Object.values(await Homey.devices.getDevices());
const caps = (d) => d.capabilitiesObj || {};
const grid = GRID ? all.find((d) => d.id === GRID) : (all.find((d) => caps(d)['meter_power.imported'] && caps(d).measure_power) || all.find((d) => /elmätare/i.test(d.name)));
const batt = BATTERY ? all.find((d) => d.id === BATTERY) : all.find((d) => (d.class === 'battery' || d.virtualClass === 'battery') && caps(d).measure_battery && !caps(d).charging_target_level);
const sols = all.filter((d) => d.class === 'solarpanel' || d.virtualClass === 'solarpanel');
const evs = all.filter((d) => (d.class === 'evcharger' || d.virtualClass === 'evcharger') && caps(d).measure_power);

const parts = (ms) => {
  const p = {}; for (const x of new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { d: p.year + '-' + p.month + '-' + p.day, h: Number(p.hour) };
};
// Timsnitt per dygn för en enhet; provar capabilities i ordning. Returnerar {dag: [24]} eller null.
const hourly = async (dev, capList, dec) => {
  if (!dev) return null;
  for (const cap of capList) {
    const acc = {}; let cnt = 0;
    for (const res of ['today', 'yesterday']) {
      let r; try { r = await Homey.insights.getLogEntries({ id: 'homey:device:' + dev.id + ':' + cap, resolution: res }); } catch (e) { continue; }
      for (const e of (r && (r.values || r.entries)) || []) {
        const v = Number(e.v); if (e.v === null || !Number.isFinite(v)) continue;
        const { d, h } = parts(new Date(e.t).getTime());
        const a = acc[d] || (acc[d] = Array.from({ length: 24 }, () => [0, 0]));
        a[h][0] += v; a[h][1]++; cnt++;
      }
    }
    if (cnt) { const out = {}; const f = 10 ** dec; for (const [d, a] of Object.entries(acc)) out[d] = a.map(([s, k]) => (k ? Math.round((s / k) * f) / f : null)); return out; }
  }
  return null;
};
const sum = (list) => { // summerar flera enheters timserier
  const ok = list.filter(Boolean); if (!ok.length) return null;
  const out = {}; for (const m of ok) for (const [d, a] of Object.entries(m)) { const o = out[d] || (out[d] = new Array(24).fill(null)); a.forEach((v, i) => { if (v !== null) o[i] = (o[i] || 0) + v; }); }
  return out;
};
const P = ['measure_power', 'energy_power'];
const nat = await hourly(grid, P, 0);
const bat = await hourly(batt, ['energy_power', 'measure_power'], 0);
const soc = await hourly(batt, ['measure_battery'], 0);
const sol = sum(await Promise.all(sols.map((d) => hourly(d, P, 0))));
const ev = sum(await Promise.all(evs.map((d) => hourly(d, P, 0))));

const vars = Object.values(await Homey.logic.getVariables());
const vh = vars.find((x) => x.name === VAR);
if (!vh) throw new Error('Variabeln ' + VAR + ' saknas');
let st; try { st = JSON.parse(vh.value || '{}'); } catch (e) { st = {}; }
const byDay = {}; for (const x of st.days || []) byDay[x.d] = x;
const day = (d) => byDay[d] || (byDay[d] = { d, imp: new Array(24).fill(null), exp: new Array(24).fill(null), nat: new Array(24).fill(null), sol: new Array(24).fill(null), bat: new Array(24).fill(null), ev: new Array(24).fill(null), hus: new Array(24).fill(null), soc: new Array(24).fill(null) });

// Elpriser: timsnitt av kvartarna, för alla dygn som finns i AI Elpriser
const pv = vars.find((x) => x.name === 'AI Elpriser');
try {
  const ep = JSON.parse(pv.value);
  for (const x of ep.days || []) {
    const per = 60 / (x.iv || 15);
    for (const k of ['imp', 'exp']) {
      const q = x[k] || []; if (!q.length) continue;
      const o = day(x.d)[k];
      for (let h = 0; h < 24; h++) { const s = q.slice(h * per, h * per + per).filter((v) => Number.isFinite(v)); if (s.length) o[h] = Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 100); }
    }
  }
} catch (e) { log('Elpriser: ' + e.message); }

// Effekter för idag och igår
const today = parts(Date.now()).d, yest = parts(Date.now() - 86400000).d;
for (const d of [today, yest]) {
  const o = day(d);
  const put = (k, m) => { if (m && m[d]) m[d].forEach((v, i) => { if (v !== null) o[k][i] = v; }); };
  put('nat', nat); put('sol', sol); put('bat', bat); put('ev', ev); put('soc', soc);
  for (let h = 0; h < 24; h++) {
    if (o.nat[h] === null) continue;
    o.hus[h] = Math.round(o.nat[h] + (o.sol[h] || 0) - (o.bat[h] || 0) - (o.ev[h] || 0));
  }
}

const out = { u: Date.now(), v: 1, days: Object.values(byDay).sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, MAX_DAYS) };
const txt = JSON.stringify(out);
if (vh.value !== txt) await Homey.logic.updateVariable({ id: vh.id, variable: { value: txt } });
const t = byDay[today];
const kwh = (a) => (a.filter((v) => v !== null).reduce((s, v) => s + v, 0) / 1000).toFixed(1);
log(`${out.days.length} dygn, ${txt.length} tecken. Idag hus ${kwh(t.hus)} kWh, nät ${kwh(t.nat)} kWh, batteri ${kwh(t.bat)} kWh. Källor: nät ${grid ? grid.name : '–'}, batteri ${batt ? batt.name : '–'}, sol ${sols.length}, laddbox ${evs.length}`);
return true;
