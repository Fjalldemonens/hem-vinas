// AI 21 · Batterischema. Körs varje timme; gör planen för morgondagen en gång per dygn när
// morgondagens priser finns i AI Elpriser (normalt 13–14). Startkortet kör om planen (FORCE nedan
// eller argumentet "force"), "dry" = räkna och visa utan att skicka till batteriet.
// Väljer billiga timmar för laddning och dyra för urladdning så att batteriet räcker:
//   ladda i timme c och använda i timme d bara om pris[d] × ETA > pris[c] + WEAR, och batteriet
//   aldrig blir fullare än CAP_KWH emellan. Förbrukningen per timme = snitt av husets förbrukning
//   (AI Energilogg, samma sorts dag: vardag/helg) – hus = utan laddbox.
// Lägger in blocken i Homevolt med Homeys kort: laddning W (Charge Setpoint), 0 W = vila,
// nätbörvärde 0 = egenförbrukning. Skriver AI Batteriplan:
//   {"u":ms,"d":"2026-12-03","dry":false,"blocks":[{"f":"00:00","t":"06:00","m":"ladda","w":2100}],
//    "kwh":12.6,"spar":9.4,"load":[24 W],"imp":[24 öre]}   spar = beräknad besparing kr

// === KONFIG (husspecifikt) ===
const BATTERY = '';          // tomt = typ battery utan charging_target_level
const CAP_KWH = 10.6;        // användbar energi: 13,3 kWh × (90 − 10 %) – Homevolts Max SoC 90 % (över det: EMS_WARNING_OVER_SOC_MAX_WARNING, 2026-12-02)
const P_CH = 2500;           // max laddeffekt W. Huvudsäkring 3×20 A; bilen laddar ofta samma timmar – natten 2/12 låg faserna på max 19,9 A
                             // (5-min-snitt) medan bil + batteri laddade – Easee + Tibber (Pulse) lastbalanserar bilen under 20 A
const P_DIS = 6000;          // max urladdning W
const ETA = 0.9;             // verkningsgrad tur och retur
const WEAR = 5;              // öre/kWh i slitage – kräv minst så här mycket vinst
const DEF_LOAD = 1600;       // W om historik saknas
const HIST_DAYS = 21;
const TZ = 'Europe/Stockholm';
const FROM_HOUR = 13;        // tidigast då planen görs
// === SLUT KONFIG ===

const ARG = (typeof args !== 'undefined' && args && args[0]) ? String(args[0]) : '';
const DRY = /dry/.test(ARG), FORCE = /force|dry/.test(ARG);

const parts = (ms) => { const p = {}; for (const x of new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(ms))) p[x.type] = x.value; return { d: p.year + '-' + p.month + '-' + p.day, h: Number(p.hour), wd: p.weekday }; };
const now = parts(Date.now());
const tm = parts(Date.now() + 86400000);
const vars = Object.values(await Homey.logic.getVariables());
const V = (n) => vars.find((x) => x.name === n);
const vPlan = V('AI Batteriplan'); if (!vPlan) throw new Error('Variabeln AI Batteriplan saknas');
let old = {}; try { old = JSON.parse(vPlan.value || '{}'); } catch (e) {}
if (!FORCE && (old.d === tm.d && !old.dry)) return 'Plan för ' + tm.d + ' finns redan';
if (!FORCE && now.h < FROM_HOUR) return 'Väntar till ' + FROM_HOUR;

// Priser för morgondagen (öre/kWh, timsnitt)
const ep = JSON.parse(V('AI Elpriser').value);
const day = (ep.days || []).find((x) => x.d === tm.d);
if (!day || !(day.imp || []).length) return 'Priser för ' + tm.d + ' saknas än';
const per = 60 / (day.iv || 15);
const price = []; for (let h = 0; h < 24; h++) { const s = day.imp.slice(h * per, h * per + per).filter(Number.isFinite); price[h] = s.length ? (s.reduce((a, b) => a + b, 0) / s.length) * 100 : null; }
if (price.some((p) => p === null)) return 'Ofullständiga priser för ' + tm.d;

// Förbrukning per timme ur AI Energilogg, samma sorts dag (vardag/helg)
const helg = (d) => { const wd = new Date(d + 'T12:00:00Z').getUTCDay(); return wd === 0 || wd === 6; };
let elog = []; try { elog = JSON.parse(V('AI Energilogg').value).days || []; } catch (e) {}
const pick = (same) => elog.filter((x) => x.d <= now.d).slice(0, HIST_DAYS).filter((x) => !same || helg(x.d) === helg(tm.d));
const avg = (days) => { const out = []; for (let h = 0; h < 24; h++) { const v = days.map((x) => x.hus && x.hus[h]).filter((v) => Number.isFinite(v) && v > 0); out[h] = v.length >= 2 ? v.reduce((a, b) => a + b, 0) / v.length : null; } return out; };
let load = avg(pick(true)); const all = avg(pick(false));
load = load.map((v, h) => Math.round(v ?? all[h] ?? DEF_LOAD));

// Greedy: dyraste timmen först, matcha mot billigaste tidigare timme med plats
const STEP = 0.1;   // kWh
const ch = new Array(24).fill(0), dis = new Array(24).fill(0);
const lvl = () => { const s = []; let e = 0; for (let h = 0; h < 24; h++) { e += ch[h] * ETA - dis[h]; s[h] = e; } return s; }; // energi i batteriet efter timme h (start ≈ tomt)
const byPrice = [...Array(24).keys()].sort((a, b) => price[b] - price[a]);
for (const d of byPrice) {
  const need = Math.min(load[d], P_DIS) / 1000;
  while (dis[d] + STEP <= need + 1e-9) {
    let best = -1;
    for (let c = 0; c < d; c++) {
      if (ch[c] + STEP / ETA > P_CH / 1000 + 1e-9) continue;
      if (dis[c] > 0) continue;
      if (price[d] * ETA <= price[c] + WEAR) continue;
      if (best < 0 || price[c] < price[best]) best = c;
    }
    if (best < 0) break;
    ch[best] += STEP / ETA; dis[d] += STEP;
    const s = lvl();
    if (Math.max(...s) > CAP_KWH + 1e-9 || Math.min(...s) < -1e-9) { ch[best] -= STEP / ETA; dis[d] -= STEP; break; }
  }
}

// Timmar → block
const hh = (h) => String(h).padStart(2, '0') + ':00';
const hours = [];
for (let h = 0; h < 24; h++) {
  if (ch[h] > 0.05) hours.push({ m: 'ladda', w: Math.min(P_CH, Math.ceil((ch[h] * 1000) / 100) * 100) });
  else if (dis[h] > 0.05) hours.push({ m: 'egen', w: 0 });
  else hours.push({ m: 'vila', w: 0 });
}
const blocks = [];
for (let h = 0; h < 24; h++) {
  const x = hours[h], b = blocks[blocks.length - 1];
  if (b && b.m === x.m && b.w === x.w) b.t = h + 1; else blocks.push({ m: x.m, w: x.w, f: h, t: h + 1 });
}
const kwh = Math.round(ch.reduce((a, b) => a + b, 0) * 10) / 10;
const spar = Math.round(dis.reduce((s, v, h) => s + v * price[h], 0) - ch.reduce((s, v, h) => s + v * price[h], 0)) / 100;

// Skicka till batteriet
let id = BATTERY;
if (!id) { const b = Object.values(await Homey.devices.getDevices()).find((d) => (d.class === 'battery' || d.virtualClass === 'battery') && d.capabilitiesObj && d.capabilitiesObj.measure_battery && !d.capabilitiesObj.charging_target_level); if (!b) throw new Error('Inget husbatteri'); id = b.id; }
const dmy = tm.d.split('-').reverse().join('-');
const card = (c, a) => Homey.flow.runFlowCardAction({ id: 'homey:device:' + id + ':' + c, args: a });
if (!DRY) {
  // 2026-12-02: körningen 14:20 gav laddningsblock med tomma parametrar ({}) i Homevolt, medan samma kort via
  // Homeys API och ett test från HomeyScript (18:53) gav {"setpoint":X}. Orsaken okänd – därför heltal och en
  // paus mellan korten så att Homevolt-appen hinner spara varje block innan nästa kommer.
  for (const b of blocks) {
    const a = { power: Math.round(Number(b.w) || 0), start_date: dmy, start_time: hh(b.f), end_date: dmy, end_time: b.t === 24 ? '23:59' : hh(b.t) };
    if (b.m === 'egen') await card('plan_grid_setpoint', { ...a, power: 0 });
    else await card('charge_battery', a);
    try { await wait(2000); } catch (e) {}
  }
}
const out = { u: Date.now(), d: tm.d, dry: DRY, blocks: blocks.map((b) => ({ f: hh(b.f), t: b.t === 24 ? '24:00' : hh(b.t), m: b.m, w: b.w })), kwh, spar, load, imp: price.map(Math.round) };
await Homey.logic.updateVariable({ id: vPlan.id, variable: { value: JSON.stringify(out) } });
const txt = out.blocks.map((b) => `${b.f}–${b.t} ${b.m}${b.m === 'ladda' ? ' ' + b.w + ' W' : ''}`).join(', ');
console.log((DRY ? 'TEST ' : '') + tm.d + ': ' + txt + ` · laddar ${kwh} kWh · ca ${spar} kr`);
return txt;
