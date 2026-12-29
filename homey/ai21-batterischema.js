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
//    "kwh":12.6,"spar":9.4,"load":[24 W],"imp":[24 öre],"e0":4.2,"sun":[11,12],"prev":{…dagens plan, samma form…}}   spar = beräknad besparing kr,
//    sun = timmar som blev egen i stället för vila för att solen ska kunna ladda (sedan 2026-12-04)
//    e0src = 'ems' (bara inkopplade moduler, Homevolts lokala sida) eller 'homey' (reserv: Homeys snittladdning),
//    mods = [{n:'BAT00',s:'Connected',soc:1,kwh:0.1}] modulläge när planen gjordes (sedan 2026-12-05)
// Sedan 2026-12-03 räknas energin som finns kvar i batteriet vid midnatt med (e0, kWh): laddnivån när
// planen görs minus dagens återstående plan (egen = husets förbrukning, ladda = + effekt) och tomgångsförlust.
// Den energin används först i morgondagens dyraste timmar, och laddningen planeras bara för resten.

// === KONFIG (husspecifikt) ===
const BATTERY = '';          // tomt = typ battery utan charging_target_level
const CAP_KWH = 10.6;        // användbar energi: 13,3 kWh × (90 − 10 %) – Homevolts Max SoC 90 % (över det: EMS_WARNING_OVER_SOC_MAX_WARNING, 2026-12-02)
const P_CH = 2500;           // max laddeffekt W. Huvudsäkring 3×20 A; bilen laddar ofta samma timmar – natten 2/12 låg faserna på max 19,9 A
                             // (5-min-snitt) medan bil + batteri laddade – Easee + Tibber (Pulse) lastbalanserar bilen under 20 A
const P_DIS = 6000;          // max urladdning W
const ETA = 0.9;             // verkningsgrad tur och retur
const WEAR = 2;              // öre/kWh i slitage – kräv minst så här mycket vinst (5 → 2 öre 2026-12-27, Ulf: använd batteriet så mycket som möjligt, nytt batteri väntas)
const DEF_LOAD = 1600;       // W om historik saknas
const HIST_DAYS = 21;
const TZ = 'Europe/Stockholm';
const FROM_HOUR = 13;        // tidigast då planen görs
const FULL_KWH = 13.3;       // hela batteriets energi (efter modulbytet 2026-11-25)
const SOC_MIN = 10;          // % som inte används
const IDLE_W = 30;           // tomgångsförlust W (laddnivån sjunker ca 0,23 %/h i vila, 2026-12-02)
const SUN_W = 150;           // timme räknas som soltimme om snittet av solcellernas effekt (AI Energilogg) är minst så här
const EMS_URL = 'http://192.168.1.168/ems.json';   // Homevolts lokala sida (modulläge per batterimodul), tomt = bara Homeys laddnivå
const SUN_KEEP = 0.75;       // vila → egen i soltimme om priset är minst 75 % av högsta priset i senare egen-timmar (2026-12-04)
const STORE = true;          // 2026-12-26 (Ulf): ladda billig energi och spara den till kommande dyrare dygn, inte bara inom dygnet
const REF_DAYS = 7;          // referenspris = snittpriset (alla timmar) de senaste REF_DAYS dygnen i AI Energilogg (imp, öre)
const REF_FRAC = 0.8;        // lagra bara när kostnaden per lagrad kWh (pris / ETA + WEAR) är högst 80 % av referenspriset
// 2026-12-29 Laddkurva (uppmätt i AI Batterihistorik 29/12, från tomt): Homevolt tog full effekt 2,5 kW tills ca 6,2 kWh var lagrat,
// sedan ca 600 W, ca 240 W och stopp vid ca 7,4 kWh (ems energy_avail minus SOC_MIN) – oavsett beställd effekt. Laddnivån i %
// hoppade samtidigt (62 → 75 % på en kvart vid 0,6 kW, 77 → 71 % utan flöde), så kurvan räknas i kWh, inte %.
// [kWh lagrat över SOC_MIN, max W från den nivån]. Förut räknade planen med 2,5 kW till 10,6 kWh: beställt 11,8 kWh, fick 7,4 kWh.
const TAPER = [[0, 2500], [6.2, 600], [6.6, 250], [7.4, 0]];
const MIN_CH = 0.4;          // timmar där batteriet bara hinner ta < 0,4 kWh (svansen) används bara om de är bland dygnets billigaste
const PART_MIN = 0.5;        // egen-timme bara om planen täcker minst halva lasten (2026-12-27)
const STORE_BAND = 10;       // ... och bara i dygnets billigaste timmar: högst så här många öre över dygnets lägsta pris (2026-12-27: planen för
                             // 28/12 lagrade kl 13 för 100 öre mitt mellan egen-timmar à 102–113 och kl 20–24 för 88–102 öre, eftersom veckosnittet
                             // 184 öre fick 100 öre att se billigt ut)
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

// Husbatteriet och energin kvar vid midnatt
let id = BATTERY;
const bdev = id ? await Homey.devices.getDevice({ id }) : Object.values(await Homey.devices.getDevices()).find((d) => (d.class === 'battery' || d.virtualClass === 'battery') && d.capabilitiesObj && d.capabilitiesObj.measure_battery && !d.capabilitiesObj.charging_target_level);
if (!bdev) throw new Error('Inget husbatteri');
id = bdev.id;
const soc = Number(bdev.capabilitiesObj && bdev.capabilitiesObj.measure_battery && bdev.capabilitiesObj.measure_battery.value);
// Startenergi: bara moduler som är inkopplade (Connected) räknas, ur Homevolts ems.json (sedan 2026-12-05).
// Homeys laddnivå är snittet av modulerna – 5/12 14:12 stod BAT00 på 1 % (Connected) och BAT01 på 52 % i Standby,
// Homey visade ca 26 % men batteriet gav 0 W. energy_avail ≈ soc × modulens kapacitet; under SOC_MIN räknas inte.
// En modul i Standby kopplas oftast in igen när laddningen når dess nivå – den energin räknas inte här (försiktigt:
// planen laddar då hellre lite för mycket, och överskottet följer med till nästa dygn).
let mods = null, e0src = 'homey';
if (EMS_URL) {
  try {
    const r = await fetch(EMS_URL, { timeout: 8000 });
    const j = await r.json();
    const bms = (j && j.ems && j.ems[0] && j.ems[0].bms_data) || [];
    if (bms.length) mods = bms.map((b, i) => { const so = Number(b.soc) / 100, wh = Number(b.energy_avail); const cap = so > 0.5 ? wh / (so / 100) : null; return { n: 'BAT' + String(i).padStart(2, '0'), s: String(b.state_str || ''), soc: Math.round(so), kwh: Math.round(wh / 100) / 10, use: cap ? Math.max(0, wh - (SOC_MIN / 100) * cap) / 1000 : 0 }; });
  } catch (e) { log('ems.json: ' + e.message); }
}
let e0 = 0;
if (mods || Number.isFinite(soc)) {
  if (mods) { e0 = mods.filter((m) => /connected/i.test(m.s)).reduce((a, m) => a + m.use, 0); e0src = 'ems'; }
  else e0 = Math.max(0, ((soc - SOC_MIN) / 100) * FULL_KWH);
  const min = Number(new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, minute: '2-digit' }).format(new Date()));
  const today = old.d === now.d && Array.isArray(old.blocks) ? old : null;  // planen för idag (om den finns)
  const modeAt = (h) => { if (!today) return { m: 'egen', w: 0 }; const b = today.blocks.find((x) => parseInt(x.f, 10) <= h && h < parseInt(x.t, 10)); return b || { m: 'vila', w: 0 }; };
  for (let h = now.h; h < 24; h++) {
    const part = h === now.h ? (60 - min) / 60 : 1;
    const b = modeAt(h);
    const ld = (today && today.load && Number.isFinite(today.load[h]) ? today.load[h] : load[h]) / 1000;
    if (b.m === 'egen') e0 -= Math.min(ld, P_DIS / 1000) * part;
    else if (b.m === 'ladda') e0 += ((Number(b.w) || 0) / 1000) * ETA * part;
    e0 -= (IDLE_W / 1000) * part;
    e0 = Math.min(CAP_KWH, Math.max(0, e0));
  }
  e0 = Math.round(e0 * 10) / 10;
}

// Greedy: först energin som redan finns (e0) i de dyraste timmarna, sedan dyraste timmen först
// matchad mot billigaste tidigare timme med plats
const STEP = 0.1;   // kWh
// Laddkurvan: högsta effekt (kW) vid energinivån e (kWh över SOC_MIN), och hur mycket som går att ladda (kWh från nätet) på en timme från e
const pAt = (e) => { let w = P_CH; for (const [lim, mw] of TAPER) if (e >= lim - 1e-9) w = Math.min(P_CH, mw); return w / 1000; };
const maxCh = (e0h) => { let e = e0h, g = 0; for (let k = 0; k < 12; k++) { const p = pAt(e) / 12; g += p; e += p * ETA; } return g; };
const before = (h) => (h === 0 ? e0 : lvl()[h - 1]);
const tapOk = () => { for (let h = 0; h < 24; h++) if (ch[h] > 1e-9 && ch[h] > maxCh(Math.max(0, before(h))) + 1e-6) return false; return true; };
const ch = new Array(24).fill(0), dis = new Array(24).fill(0);
const lvl = () => { const s = []; let e = e0; for (let h = 0; h < 24; h++) { e += ch[h] * ETA - dis[h]; s[h] = e; } return s; }; // energi i batteriet efter timme h (start = e0)
const byPrice = [...Array(24).keys()].sort((a, b) => price[b] - price[a]);
const pMin = Math.min(...price);
// 2026-12-26: c0 = vad energin i batteriet kostat per lagrad kWh (öre). Den används bara när priset är minst c0 + WEAR,
// annars sparas den (vila) till ett dyrare dygn. Saknas c0 gäller som förut: dygnets lägsta pris + WEAR.
const c0s = old && old.d === now.d && Number.isFinite(Number(old.c0)) ? Number(old.c0) : null;
const useMin = Math.max(pMin, c0s === null ? -Infinity : c0s) + WEAR;
let free = e0;
for (const d of byPrice) {
  if (free < STEP / 2) break;
  if (price[d] <= useMin) break;   // inte värt: billigare att ladda om, eller under vad energin kostat
  const take = Math.min(Math.min(load[d], P_DIS) / 1000, free);
  dis[d] += take; free -= take;
}
const dis0 = dis.slice();   // urladdning ur e0 – räknas inte in i besparingen (energin är redan köpt)
for (const d of byPrice) {
  const need = Math.min(load[d], P_DIS) / 1000;
  const blocked = new Set();   // 2026-12-29: timmar där laddkurvan inte tillåter mer – prova nästa billigaste
  while (dis[d] + STEP <= need + 1e-9) {
    let best = -1;
    for (let c = 0; c < d; c++) {
      if (blocked.has(c)) continue;
      if (maxCh(Math.max(0, before(c))) < MIN_CH && price[c] > pMin + STORE_BAND) continue;
      if (ch[c] + STEP / ETA > P_CH / 1000 + 1e-9) continue;
      if (dis[c] > 0) continue;
      if (price[d] * ETA <= price[c] + WEAR) continue;
      if (best < 0 || price[c] < price[best]) best = c;
    }
    if (best < 0) break;
    ch[best] += STEP / ETA; dis[d] += STEP;
    const s = lvl();
    if (Math.max(...s) > CAP_KWH + 1e-9 || Math.min(...s) < -1e-9) { ch[best] -= STEP / ETA; dis[d] -= STEP; break; }
    if (!tapOk()) { ch[best] -= STEP / ETA; dis[d] -= STEP; blocked.add(best); }
  }
}

// 2026-12-27 Hela timmar: Homevolt i egenförbrukning tar hela husets last i timmen, oavsett vad planen räknade med. En timme
// som bara fick en liten del (t.ex. sista resterna av e0) tömmer därför energi som behövs i en dyrare, senare timme
// (28/12: kl 09 à 105 öre åt upp det som skulle räcka till kl 17–19 à 110–113). Timmar under PART_MIN av lasten blir vila.
for (let h = 0; h < 24; h++) { const need = Math.min(load[h], P_DIS) / 1000; if (dis[h] > 0 && dis[h] < PART_MIN * need) { dis[h] = 0; dis0[h] = 0; } }

// 2026-12-26 Lagring: billiga timmar laddas även utan dyr timme samma dygn, när priset (per lagrad kWh, inkl. förluster)
// + WEAR ligger under referenspriset – energin sparas (vila) och används när ett kommande dygn har dyrare timmar.
let ref = null; const chS = new Array(24).fill(0);
{
  const tops = elog.filter((x) => x.d < tm.d && Array.isArray(x.imp)).slice(0, REF_DAYS)
    .map((x) => x.imp.filter(Number.isFinite)).filter((v) => v.length >= 20)
    .map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  if (tops.length >= 3) ref = tops.reduce((a, b) => a + b, 0) / tops.length;
}
if (STORE && ref !== null) {
  for (const c of [...Array(24).keys()].sort((a, b) => price[a] - price[b])) {
    if (price[c] / ETA + WEAR > REF_FRAC * ref || price[c] > pMin + STORE_BAND) break;
    if (dis[c] > 0) continue;
    while (ch[c] + STEP / ETA <= P_CH / 1000 + 1e-9) {
      ch[c] += STEP / ETA; chS[c] += STEP / ETA;
      if (Math.max(...lvl()) > CAP_KWH + 1e-9 || !tapOk()) { ch[c] -= STEP / ETA; chS[c] -= STEP / ETA; break; }
    }
  }
}
// c0 för energin som finns kvar vid dygnets slut (genomsnittlig kostnad per lagrad kWh)
const inE = e0 + ch.reduce((a, b) => a + b, 0) * ETA;
const inCost = e0 * (c0s === null ? pMin / ETA : c0s) + ch.reduce((s, v, h) => s + v * price[h], 0);
const c0 = inE > 0.05 ? Math.round(inCost / inE) : null;

// Timmar → block
const hh = (h) => String(h).padStart(2, '0') + ':00';
const hours = [];
for (let h = 0; h < 24; h++) {
  // 2026-12-29: timmar där planen räknar med laddkurvans tak skickas med full effekt – batteriet tar ändå bara vad det kan
  if (ch[h] > 0.05) hours.push({ m: 'ladda', w: ch[h] >= maxCh(Math.max(0, before(h))) - 0.05 ? P_CH : Math.min(P_CH, Math.ceil((ch[h] * 1000) / 100) * 100) });
  else if (dis[h] > 0.05) hours.push({ m: 'egen', w: 0 });
  else hours.push({ m: 'vila', w: 0 });
}
// Soltimmar: vila stänger ute solladdning (Homevolt-kortet 0 W = vila). 2026-12-04 såldes 2 kW sol för ca 4 kr
// medan batteriet vilade inför köp à 6,3 kr. Vila i en soltimme blir därför egenförbrukning (nätbörvärde 0: batteriet
// tar överskottet och täcker underskottet), om priset då inte är mycket lägre än i de senare egen-timmarna –
// annars kan en molnig timme tömma energi som behövs till kvällstoppen.
const solAvg = []; for (let h = 0; h < 24; h++) { const v = pick(false).map((x) => x.sol && x.sol[h]).filter(Number.isFinite); solAvg[h] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; }
const sunH = [];
for (let h = 0; h < 24; h++) {
  if (hours[h].m !== 'vila' || solAvg[h] < SUN_W) continue;
  const later = hours.map((x, i) => (i > h && x.m === 'egen' ? price[i] : null)).filter((x) => x !== null);
  const stored = lvl()[h] > 0.2;   // 2026-12-26: lagrad energi ska inte gå åt i en soltimme till lägre pris än den kostat
  if (stored && c0 !== null && price[h] < c0 + WEAR) continue;
  // 2026-12-27: egen i soltimmen tar husets last minus solen ur batteriet – bara om det finns marginal efter de senare
  // egen-timmarna (lägsta energinivån från h och framåt), annars saknas energin i kvällstoppen (vintersol ≈ 200 W räcker inte).
  const use = Math.max(0, load[h] - solAvg[h]) / 1000;
  const spare = Math.min(...lvl().slice(h));
  if (use > 0.05 && spare < use) continue;
  if (!later.length || price[h] >= SUN_KEEP * Math.max(...later)) { hours[h] = { m: 'egen', w: 0 }; sunH.push(h); dis[h] += use; }
}
const blocks = [];
for (let h = 0; h < 24; h++) {
  const x = hours[h], b = blocks[blocks.length - 1];
  if (b && b.m === x.m && b.w === x.w) b.t = h + 1; else blocks.push({ m: x.m, w: x.w, f: h, t: h + 1 });
}
const kwh = Math.round(ch.reduce((a, b) => a + b, 0) * 10) / 10;
const spar = Math.round(dis.reduce((s, v, h) => s + (v - dis0[h]) * price[h], 0) - ch.reduce((s, v, h) => s + (v - chS[h]) * price[h], 0)) / 100;   // lagringen räknas inte (nyttan kommer senare dygn)
const lager = Math.round(chS.reduce((a, b) => a + b, 0) * 10) / 10;

// Skicka till batteriet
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
const out = { u: Date.now(), d: tm.d, dry: DRY, blocks: blocks.map((b) => ({ f: hh(b.f), t: b.t === 24 ? '24:00' : hh(b.t), m: b.m, w: b.w })), kwh, spar, load, imp: price.map(Math.round), e0, e0src, mods: mods ? mods.map(({ n, s, soc, kwh }) => ({ n, s, soc, kwh })) : null, sun: sunH, c0, ref: ref === null ? null : Math.round(ref), lager,
  // 2026-12-24 (Hem Vinäs 2.0, Ulfs ok): dagens plan sparas kvar i prev, så att appen kan visa den i elprisgrafen även efter kl 13
  // (omkörning med force samma dag: old är redan morgondagens plan – behåll dess prev)
  prev: old && old.d === now.d && Array.isArray(old.blocks) ? (({ prev, ...r }) => r)(old) : old && old.d === tm.d ? (old.prev || null) : null };
await Homey.logic.updateVariable({ id: vPlan.id, variable: { value: JSON.stringify(out) } });
const txt = out.blocks.map((b) => `${b.f}–${b.t} ${b.m}${b.m === 'ladda' ? ' ' + b.w + ' W' : ''}`).join(', ');
console.log((DRY ? 'TEST ' : '') + tm.d + ': ' + txt + (sunH.length ? ` · soltimmar egen ${sunH.join(',')}` : '') + ` · kvar vid midnatt ca ${e0} kWh (${e0src}${mods ? ': ' + mods.map((m) => m.n + ' ' + m.s + ' ' + m.soc + ' %').join(', ') : ''}) · laddar ${kwh} kWh (varav ${lager} lagras, ref ${ref === null ? '–' : Math.round(ref)} öre) · ca ${spar} kr`);
return txt;
