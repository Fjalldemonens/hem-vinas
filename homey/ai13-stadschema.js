// Städschema från Hem Vinäs-appen. Vid utsatt tid läggs schemat i en kö. När roboten är ledig i laddstationen
// ställs städläge, sugkraft, moppning och rutt in och ALLA valda rum startas i ETT jobb
// (Roborock-appens kort "Städa ett eller flera rum", med antal varv). Hela hemmet = kortet "Städa alla rum".
const vars = Object.values(await Homey.logic.getVariables());
const v = vars.find((x) => x.name === 'AI Städschema');
const vLog = vars.find((x) => x.name === 'AI Städlogg');
let S = {}; try { S = JSON.parse((v && v.value) || '{}'); } catch (e) { return false; }
const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Stockholm' }));
const p2 = (n) => String(n).padStart(2, '0');
const hhmm = p2(now.getHours()) + ':' + p2(now.getMinutes()), dow = now.getDay();
const stamp = now.toDateString() + ' ' + hhmm;
// === KONFIG (husspecifikt) === Ledighet (Ulf 2026-12-25): t.o.m. LEDIG_TILL startar inga scheman före LEDIG_TIDIGAST.
// Dagens tidiga starter för en robot flyttas lika mycket, så att ordning och mellanrum behålls (fre 07:00 + 08:05 → 08:30 + 09:35).
const LEDIG_TILL = '2027-01-03', LEDIG_TIDIGAST = '08:30';
const ymdNow = now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate());
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const fromMin = (m) => p2(Math.floor(m / 60)) + ':' + p2(m % 60);
const effTimes = {};
for (const [devId, list] of Object.entries(S)) {
  const today = (list || []).filter((e) => e && e.on && (e.days || []).includes(dow) && /^\d\d:\d\d$/.test(e.time || ''));
  const map = {}; today.forEach((e) => { map[e.id] = e.time; });
  if (ymdNow <= LEDIG_TILL && today.length) {
    const lim = toMin(LEDIG_TIDIGAST), first = Math.min(...today.map((e) => toMin(e.time)));
    if (first < lim) today.forEach((e) => { if (toMin(e.time) < lim) map[e.id] = fromMin(Math.min(toMin(e.time) + lim - first, 1439)); });
  }
  effTimes[devId] = map;
}
const tOf = (devId, e) => (effTimes[devId] && effTimes[devId][e.id]) || e.time;
// Paus utan setTimeout (finns inte i HomeyScript, gav "FEL setTimeout is not defined" 2026-11-06 09:30):
// HomeyScripts inbyggda wait() om den finns, annars korta enhetsanrop tills tiden gått.
const pause = async (ms, devId) => {
  if (typeof wait === 'function') return wait(ms);
  const end = Date.now() + ms;
  while (Date.now() < end) { try { await Homey.devices.getDevice({ id: devId }); } catch (e) {} }
};
const getQ = (id) => { try { return JSON.parse(global.get('stadq_' + id) || '[]'); } catch (e) { return []; } };
const putQ = (id, q) => global.set('stadq_' + id, JSON.stringify(q));
const logLines = [];
const note = (txt) => { logLines.push(p2(now.getDate()) + '/' + p2(now.getMonth() + 1) + ' ' + hhmm + ' ' + txt); log(txt); };
// 1. Lägg scheman som ska starta nu i kön (ett jobb per schema, med alla rum)
for (const [devId, list] of Object.entries(S)) {
  for (const e of list || []) {
    if (!e || !e.on || tOf(devId, e) !== hhmm || !(e.days || []).includes(dow)) continue;
    const k = 'stad_' + devId + '_' + e.id;
    if (global.get(k) === stamp) continue;
    global.set(k, stamp);
    const rooms = (e.rooms && e.rooms.length) ? e.rooms : (e.room ? [e.room] : []);
    const q = getQ(devId).filter((s) => Array.isArray(s.rooms));   // gamla steg från förra versionen slängs
    q.push({ e: e.id, at: Date.now(), mode: e.mode || null, suction: e.suction || null, scrub: e.scrub || null, route: e.route || null, rooms, repeat: Math.min(Math.max(Number(e.repeat) || 1, 1), 3) });
    putQ(devId, q);
  }
}
// 1b. Kontroll efter start: Roborocks rumsstädning (SmartPlan) kan skriva över läge/sugkraft/rutt efter att vi ställt in dem
//     (2026-11-20: Saros 10R körde damm+mopp/smart fast schemat sa bara moppning). Nästa körning (20 s – 10 min efter start)
//     läser av igen, sätter om det som ändrats och loggar vad roboten gjorde. Max 3 kontroller per start.
const CAPN = { clean_mode: 'läge', suction_power: 'sugkraft', scrub_intensity: 'vattenflöde', mop_route: 'rutt' };
for (const devId of Object.keys(S)) {
  let ck = null; try { ck = JSON.parse(global.get('stadchk_' + devId) || 'null'); } catch (e) {}
  if (!ck || Date.now() - ck.at < 20000) continue;
  if (Date.now() - ck.at > 10 * 60000 || ck.n >= 3) { global.set('stadchk_' + devId, ''); continue; }
  try {
    const d = await Homey.devices.getDevice({ id: devId });
    const c = d.capabilitiesObj || {};
    const diffs = [];
    for (const [cap, want] of Object.entries(ck.want)) {
      if (c[cap] && String(c[cap].value) !== String(want)) {
        diffs.push(CAPN[cap] + ' ' + c[cap].value + ' → ' + want);
        await Homey.devices.setCapabilityValue({ deviceId: devId, capabilityId: cap, value: want });
        await pause(2000, devId);
      }
    }
    if (diffs.length) note(d.name.trim() + ': roboten ändrade ' + diffs.join(', ') + ' efter start, satte om');
    else if (ck.n === 0) note(d.name.trim() + ': inställningarna höll efter start');
    ck.n++;
    global.set('stadchk_' + devId, diffs.length ? JSON.stringify(ck) : '');
  } catch (err) { note('Kontroll efter start: FEL ' + (err && err.message)); global.set('stadchk_' + devId, ''); }
}
// 1c. Startkontroll (2026-12-12): Roborock-kortet kan svara OK fast roboten aldrig får kommandot (Saros 10R 2026-12-10 13:30 och
//     2026-12-12 08:30: "startade" i loggen, men roboten stod kvar i stationen). Har roboten inte börjat städa inom VERIFY_MIN
//     (status uppdateras ca var 5:e min) – och tid/yta inte ändrats – skickas samma startkommando en gång till. Startar den
//     inte då heller loggas det och en push skickas.
const VERIFY_MIN = 8;
// 2026-12-16: omstart av appen Roborock Cloud löser felet. Därför startas appen om innan det andra försöket,
// och startkortet skickas igen efter RESTART_MIN så att appen hunnit upp.
const RESTART_MIN = 3;
const ROBO_APP = { id: 'be.functor.roborock', name: 'Roborock Cloud' };
const PUSH_USER = { athomId: '5c08def71e8cc270e8bba43b', id: '0977a908-9766-4ae2-8784-f4db30f05858', name: 'Ulf Johansson' };
const push = async (text) => { try { await Homey.flow.runFlowCardAction({ id: 'homey:manager:mobile:push_text', args: { text, user: PUSH_USER } }); } catch (e) { log('push FEL', e && e.message); } };
for (const devId of Object.keys(S)) {
  let vf = null; try { vf = JSON.parse(global.get('stadver_' + devId) || 'null'); } catch (e) {}
  if (!vf) continue;
  try {
    const d = await Homey.devices.getDevice({ id: devId });
    const c = d.capabilitiesObj || {};
    const val = (k) => (c[k] ? c[k].value : null);
    // appen nyss omstartad: vänta, skicka sedan samma start en gång till
    if (vf.n === 1 && !vf.sent) {
      if (Date.now() - vf.at < RESTART_MIN * 60000) continue;
      vf.sent = true; vf.at = Date.now();
      global.set('stadver_' + devId, JSON.stringify(vf));
      global.set('stadlast_' + devId, String(Date.now()));
      // 2026-12-20: efter omstart av Roborock Cloud kör roboten ibland sitt eget läge (Saros 19–20/12: läge 1 / vattenflöde 225 i stället för 0 / 200).
      // Läge, sugkraft, vattenflöde och rutt sätts därför om före omsändningen, och kontrollen 1b följer upp i 10 min.
      const wantR = vf.want || {};
      for (const [cap, wv] of Object.entries(wantR)) {
        if (c[cap] && String(c[cap].value) !== String(wv)) {
          await Homey.devices.setCapabilityValue({ deviceId: devId, capabilityId: cap, value: wv });
          await pause(2000, devId);
        }
      }
      if (Object.keys(wantR).length) global.set('stadchk_' + devId, JSON.stringify({ at: Date.now(), want: wantR, n: 0 }));
      await Homey.flow.runFlowCardAction({ id: 'homey:device:' + devId + ':' + vf.card, args: vf.args });
      note(d.name.trim() + ': skickade starten igen efter omstart');
      continue;
    }
    // utan status (t.ex. under omstart) går det inte att avgöra något
    if (val('dock') == null && val('is_cleaning') == null) continue;
    const cs = String(val('battery_charging_state') || '');
    const charging = /charg/i.test(cs) && !/dis/i.test(cs);
    const ran = val('is_cleaning') === true || (val('dock') === false && !charging) || val('clean_time') !== vf.ct0 || val('clean_area') !== vf.ca0;
    if (ran) { global.set('stadver_' + devId, ''); continue; }
    if (Date.now() - vf.at < VERIFY_MIN * 60000) continue;
    if (!vf.n) {
      let restarted = true;
      try { await Homey.flow.runFlowCardAction({ id: 'homey:manager:apps:restart_app', args: { app: ROBO_APP } }); }
      catch (e) { restarted = false; note('Omstart av Roborock Cloud: FEL ' + (e && e.message)); }
      note(d.name.trim() + ': startade inte – ' + (restarted ? 'startar om Roborock Cloud' : 'försöker igen'));
      vf.n = 1; vf.sent = false; vf.at = Date.now();
      global.set('stadver_' + devId, JSON.stringify(vf));
      global.set('stadlast_' + devId, String(Date.now()));
    } else {
      note(d.name.trim() + ': startade inte (2 försök)');
      global.set('stadver_' + devId, '');
      await push(d.name.trim() + ' startade inte enligt schemat, inte heller efter omstart av Roborock Cloud. Kolla roboten i Roborock-appen.');
    }
  } catch (err) { note('Startkontroll: FEL ' + (err && err.message)); global.set('stadver_' + devId, ''); }
}
// 1d. Förstart (2026-12-20): Roborock Cloud tappar ibland första startkommandot (Saros 10/12, 12/12, 16/12, 19/12, 20/12: kortet svarar OK, roboten står kvar
//     tills appen startats om, ca 13 min försenad). Appen startas därför om PRE_MIN min före dagens första schemalagda start för varje robot
//     (en gång per tidpunkt, inte medan en robot städar). Utfallet loggas i AI Städlogg så vi ser om det hjälper.
const PRE_MIN = 3;
{
  const nm = now.getHours() * 60 + now.getMinutes();
  for (const [devId, list] of Object.entries(S)) {
    const tms = (list || []).filter((e) => e && e.on && (e.days || []).includes(dow) && /^\d\d:\d\d$/.test(e.time || ''))
      .map((e) => toMin(tOf(devId, e)));
    if (!tms.length || nm !== Math.min(...tms) - PRE_MIN) continue;
    const pk = 'stadpre_' + now.toDateString() + '_' + nm;
    if (global.get(pk)) continue;
    global.set(pk, '1');
    try {
      let anyBusy = false;
      for (const id2 of Object.keys(S)) {
        const d2 = await Homey.devices.getDevice({ id: id2 });
        const ic = d2.capabilitiesObj && d2.capabilitiesObj.is_cleaning;
        if (ic && ic.value === true) anyBusy = true;
      }
      if (anyBusy) { note('Förstart: hoppade över omstart av Roborock Cloud, en robot städar'); continue; }
      await Homey.flow.runFlowCardAction({ id: 'homey:manager:apps:restart_app', args: { app: ROBO_APP } });
      note('Förstart: startade om Roborock Cloud ' + PRE_MIN + ' min före första starten');
    } catch (e) { note('Förstart: FEL ' + (e && e.message)); }
  }
}
// 2. Starta nästa jobb när roboten är ledig. Roborock-appen uppdaterar status ungefär var 5:e minut,
//    därför minst 15 min mellan två starter så ett pågående jobb aldrig avbryts av gammal status.
let started = 0;
for (const devId of Object.keys(S)) {
  let q = getQ(devId).filter((s) => Array.isArray(s.rooms) && Date.now() - s.at < 6 * 3600e3);
  if (!q.length) { putQ(devId, q); continue; }
  const d = await Homey.devices.getDevice({ id: devId });
  const c = d.capabilitiesObj || {};
  const val = (k) => (c[k] ? c[k].value : null);
  // dock kan stå på false fast roboten laddar i stationen (Saros 10R 2026-11-12) – laddning räknas som i stationen
  const cs = String(val('battery_charging_state') || '');
  const charging = /charg/i.test(cs) && !/dis/i.test(cs);
  const busy = val('is_cleaning') === true || (val('dock') === false && !charging);
  const last = Number(global.get('stadlast_' + devId) || 0);
  if (busy || Date.now() - last < 15 * 60000) { putQ(devId, q); continue; }
  const s = q.shift(); putQ(devId, q);
  global.set('stadlast_' + devId, String(Date.now()));
  const set = (cap, value) => Homey.devices.setCapabilityValue({ deviceId: devId, capabilityId: cap, value });
  const names = s.rooms.map((id) => { const o = ((c.clean_room_pick && c.clean_room_pick.values) || []).find((x) => String(x.id) === String(id)); return o ? (typeof o.title === 'object' ? (o.title.sv || o.title.en) : o.title) : null; }).filter(Boolean);
  let card = '', args = {};
  try {
    for (const [cap, value] of [['clean_mode', s.mode], ['suction_power', s.suction], ['scrub_intensity', s.scrub], ['mop_route', s.route]]) {
      if (value != null && c[cap] && String(val(cap)) !== String(value)) { await set(cap, value); await pause(2000, devId); }
    }
    if (names.length) {
      card = 'clean_room'; args = { rooms: names.join(', '), repeat: s.repeat };
      await Homey.flow.runFlowCardAction({ id: 'homey:device:' + devId + ':' + card, args });
      note(d.name.trim() + ': startade ' + names.join(', ') + (s.repeat > 1 ? ' (' + s.repeat + ' varv)' : '') + (q.length ? ', ' + q.length + ' i kö' : ''));
    } else {
      card = 'clean_all'; args = {};
      await Homey.flow.runFlowCardAction({ id: 'homey:device:' + devId + ':' + card, args });
      note(d.name.trim() + ': startade hela hemmet' + (q.length ? ', ' + q.length + ' i kö' : ''));
    }
    const want = {}; for (const [cap, value] of [['clean_mode', s.mode], ['suction_power', s.suction], ['scrub_intensity', s.scrub], ['mop_route', s.route]]) if (value != null && c[cap]) want[cap] = value;
    if (Object.keys(want).length) global.set('stadchk_' + devId, JSON.stringify({ at: Date.now(), want, n: 0 }));
    global.set('stadver_' + devId, JSON.stringify({ at: Date.now(), card, args, n: 0, ct0: val('clean_time'), ca0: val('clean_area'), want }));
    started++;
  } catch (err) { note(d.name.trim() + ': FEL ' + (err && err.message)); }
}
// 3. Städning klar (2026-11-23): Roborock-appen i Homey ger fel clean_last för Q7 L5 (6 623 h sedan = februari, fast den
//    städade 20/11). Här noteras själv när en robot slutar städa: is_cleaning true → false. Tid och yta tas från clean_time/
//    clean_area när de ändrats sedan starten (de uppdateras ungefär samtidigt, ca var 5:e min), annars efter 10 min med det som finns.
//    Skrivs till variabeln AI Städning klar {robot-id:{end,min,m2}} och en rad i AI Städlogg. Klockslaget kan vara upp till ca 5 min fel.
const vKlar = vars.find((x) => x.name === 'AI Städning klar');
let K = {}; try { K = JSON.parse((vKlar && vKlar.value) || '{}') || {}; } catch (e) {}
let kChanged = false;
for (const devId of Object.keys(S)) {
  try {
    const d = await Homey.devices.getDevice({ id: devId });
    const c = d.capabilitiesObj || {};
    const val = (k) => (c[k] ? c[k].value : null);
    let R = {}; try { R = JSON.parse(global.get('stadrun_' + devId) || '{}') || {}; } catch (e) {}
    if (val('is_cleaning') == null) continue;
    const on = val('is_cleaning') === true, ct = val('clean_time'), ca = val('clean_area');
    if (on && !R.on) R = { on: true, ct0: ct, ca0: ca };
    else if (!on && R.on) R = { on: false, end: Date.now(), ct0: R.ct0, ca0: R.ca0 };
    if (!R.on && R.end) {
      const fresh = ct !== R.ct0 || ca !== R.ca0;
      if (fresh || Date.now() - R.end > 10 * 60000) {
        const min = ct != null ? Math.round(Number(ct) * 60) : null, m2 = ca != null ? Math.round(Number(ca)) : null;
        K[devId] = { end: R.end, min, m2 }; kChanged = true;
        note(d.name.trim() + ': klar' + (min != null ? ' · ' + min + ' min' : '') + (m2 != null ? ' · ' + m2 + ' m²' : ''));
        R = { on: false };
      }
    }
    global.set('stadrun_' + devId, JSON.stringify(R));
  } catch (err) {}
}
if (kChanged && vKlar) await Homey.logic.updateVariable({ id: vKlar.id, variable: { value: JSON.stringify(K) } });
if (logLines.length && vLog) {
  const old = String(vLog.value || '').split('\n').filter((x) => x && x !== '-');
  await Homey.logic.updateVariable({ id: vLog.id, variable: { value: logLines.concat(old).slice(0, 15).join('\n') } });
}
return started > 0;
