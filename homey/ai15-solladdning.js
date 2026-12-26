// AI 15 · Solladdning. Körs var 30:e sekund (sedan 2026-11-08 14:10, tidigare varje minut).
// Variabeln "AI Solladdning" (Ja/Nej) slås på av knappen "Laddning sol" i Hem Vinäs.
// På:  Tibbers smartladdning stängs av och Easee laddas bara med solöverskott (bilen före batteriet).
//      Moln = laddningen pausas och väntar på solen. 1-fas vid lite sol, 3-fas vid mycket.
//      Pausad i 15 min → Tibber tar över, men solläget VILAR: kommer rejäl sol (≥ 2,5 kW i 5 min) tas det upp igen.
// Av (tillbaka till Tibber) när: bilen är full (laddgräns i bilen), kabeln dras ur,
//      solen är borta för dagen, eller knappen slås av. Ström och faser återställs FÖRE Tibber tar över.
// Skriver "AI Solladdning status" (text) som appen visar i laddbox-kortet.

// === KONFIG (husspecifikt) ===
const CHARGER = '7b3c993a-c379-45f3-8d25-6644f0ed68f7'; // Easee "Laddbox"  // ny enhet 2026-12-26 (gamla 7a0e129f-… togs bort: Easee-appen fick inga realtidsvärden)
const GRID = '2b5aab67-5453-47c7-91eb-3807ecd28135';    // Tibber Pulse "Elmätare" (negativ = export)
const SOLAR = '51de5b89-b274-49fa-af84-6e131cffd533';   // "Solceller"
const BATTERY = 'bb92dcb1-6a8b-4ce3-ad55-57eec631ec8c'; // Homevolt
const CAR = 'ec2954cc-6699-488d-962f-4ca3ed4aa220';     // "EX90 / 2025" (Volvo On Call): measure_battery, charging_target_level. Saknas bilen → bara laddboxens tomgång avgör "full".
const BAT_SIGN = 1;      // +1 om batteriets measure_power är positiv vid laddning. VERIFIERA när batteriet går.
const V = 230;           // fasspänning
const A_MIN = 6, A_MAX = 16;
const START_W = 1600;    // starta 1-fas när snitt 3 min ≥ detta
const PAUSE_W = 1200;    // pausa när snitt 3 min < detta (moln)
const UP3_W = 4600;      // 1-fas → 3-fas när snitt 5 min ≥ detta
const DOWN1_W = 4000;    // 3-fas → 1-fas när snitt 5 min < detta
const MARGIN_W = 100;    // marginal så vi inte köper el
const DARK_W = 300;      // solen borta: produktion < detta ...
const DARK_MIN = 30;     // ... i så här många minuter → tillbaka till Tibber
const FULL_MIN = 6;      // erbjuden ström ≥ A_MIN men bilen tar < 100 W i så här många min → full
const PAUSE_TO_TIBBER_MIN = 15; // pausad (för lite sol) så här länge → Tibber tar över, solläget vilar
const REARM_W = 2500;    // vilande solläge vaknar när överskottet i snitt är minst detta ...
const REARM_MIN = 5;     // ... i så här många minuter
const MAX_REARM_DAY = 4; // högst så här många omstarter per dag (varje byte skriver smartladdning till laddarens flash)
const SETTLE_S = 60;     // efter en strömändring: vänta så här länge innan nästa justering (Pulse ligger efter 30–60 s)
const IMPORT_W = 100;    // dödband: köp under detta räknas som noll (inget ned-steg)
const SAMPLE_S = 30;    // flödets intervall i sekunder (snitten räknas i minuter oavsett intervall)
// Skydd för Easees moln (det har en gräns för antal anrop):
const MAX_CMD_H = 60;    // högst så här många kommandon per timme, sedan bara nödvändiga sänkningar
const ERR_MAX = 3;       // så här många fel i rad ...
const ERR_PAUSE_MIN = 5; // ... ger så här lång paus i kommandon (laddboxen ligger kvar på senaste värdet)
// === SLUT KONFIG ===

const vars = Object.values(await Homey.logic.getVariables());
const vOn = vars.find((x) => x.name === 'AI Solladdning');
const vSt = vars.find((x) => x.name === 'AI Solladdning status');
if (!vOn) return false;
const setVar = async (v, val) => { if (v && v.value !== val) await Homey.logic.updateVariable({ id: v.id, variable: { value: val } }); };
const card = (c, args) => Homey.flow.runFlowCardAction({ id: 'homey:device:' + CHARGER + ':' + c, args: args || {} });
const now = Date.now();
const kw = (w) => (w / 1000).toFixed(1).replace('.', ',') + ' kW';
const hm = () => new Date().toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit' });

const val = async (id, cap) => { try { const d = await Homey.devices.getDevice({ id }); const c = d.capabilitiesObj || {}; return c[cap] ? c[cap].value : null; } catch (e) { return null; } };

let S = {}; try { S = JSON.parse(global.get('solS') || '{}'); } catch (e) { S = {}; }
const save = () => global.set('solS', JSON.stringify(S));
const N = (min) => Math.max(1, Math.round(min * 60 / SAMPLE_S)); // antal mätvärden för ett snitt över min minuter
// Kommando till Easee med räknare och felbroms
const cmd = async (c, args) => {
  S.cmds = (S.cmds || []).filter((t) => now - t < 3600000); S.cmds.push(now);
  try { await card(c, args); S.errs = 0; }
  catch (e) { S.errs = (S.errs || 0) + 1; if (S.errs >= ERR_MAX) S.errPause = now; throw e; }
};

// Återgång till Tibber: först ström/faser tillbaka, sedan smartladdning på.
const restore = async (why) => {
  if (!S.standby) try {
    const c = S.prevCircuit || 40, a = S.prevCharger || 16;
    await card('circuitCurrentControlPerPhase', { current1: c, current2: c, current3: c });
    await card('setDynamicChargerCurrent', { current: a });
    await card('enableSmartCharging');
  } catch (e) { await setVar(vSt, 'FEL vid återgång till Tibber ' + hm() + ': ' + e.message); return; }
  S = {}; save();
  await setVar(vOn, false);
  await setVar(vSt, 'Tibber · ' + why + ' ' + hm());
};

// Tibber tar över men solläget vilar (knappen ligger kvar på). Ström/faser återställs först, som vid avslut.
const handOver = async () => {
  try {
    const c = S.prevCircuit || 40, a = S.prevCharger || 16;
    await card('circuitCurrentControlPerPhase', { current1: c, current2: c, current3: c });
    await card('setDynamicChargerCurrent', { current: a });
    await card('enableSmartCharging');
  } catch (e) { await setVar(vSt, 'FEL vid återgång till Tibber ' + hm() + ': ' + e.message); return; }
  Object.assign(S, { standby: true, standbySince: now, mode: 'off', amps: 0, hist: [], offSince: null, idleSince: null, upWant: 0 });
  save();
  await setVar(vSt, 'Tibber · solläget vilar, för lite sol ' + PAUSE_TO_TIBBER_MIN + ' min (startar igen vid ' + kw(REARM_W) + ') ' + hm());
};

// Knappen avslagen
if (vOn.value !== true) {
  if (S.active) await restore('solladdning avslutad');
  return true;
}

// Läs mätvärden
const grid = Number(await val(GRID, 'measure_power')) || 0;
const solar = Math.max(0, Number(await val(SOLAR, 'measure_power')) || 0);
const chg = Number(await val(CHARGER, 'measure_power')) || 0;
const bat = BAT_SIGN * (Number(await val(BATTERY, 'measure_power')) || 0);
const plug = await val(CHARGER, 'evcharger_charging_state');
// Bilens laddnivå och laddgräns (Volvo-molnet, kan vara några minuter gammal – används bara för start/stopp, aldrig för strömregleringen)
const socRaw = await val(CAR, 'measure_battery'), tgtRaw = await val(CAR, 'charging_target_level');
const soc = Number.isFinite(Number(socRaw)) && socRaw !== null ? Math.round(Number(socRaw)) : null;
const tgt = Number.isFinite(Number(tgtRaw)) && tgtRaw !== null ? Math.round(Number(tgtRaw)) : null;
// Volvo-värdena kan vara gamla: drar laddboxen över 1 kW laddar bilen uppenbarligen, då räknas den inte som full
// (2026-11-28: Homey visade 90 % → 90 % men Tibber laddade mot 100 % med 10,6 kW, och solknappen avbröts med "redan full").
const carFull = soc !== null && tgt !== null && soc >= tgt && chg < 1000;
const carTxt = soc !== null ? ' · Bil ' + soc + ' %' + (tgt !== null ? ' → ' + tgt + ' %' : '') : '';
// Bilen först: det bilen tar nu + det batteriet laddar − det vi köper.
const surplus = Math.round(chg + bat - grid); // batteri som laddar räknas som ledigt, batteri som laddar ur räknas bort

// Nyss påslagen men bilen redan full: rör ingenting (sparar två skrivningar till laddarens flash)
if (!S.active && carFull) { await setVar(vOn, false); await setVar(vSt, 'Tibber · bilen redan full (' + soc + ' %)' + ' ' + hm()); return true; }

// Nyss påslagen: spara läget, stäng av Tibber, börja pausat
if (!S.active) {
  S = { active: true, mode: 'off', hist: [], amps: 0, since: now,
    prevCircuit: Number(await val(CHARGER, 'target_circuit_current')) || 40,
    prevCharger: Number(await val(CHARGER, 'target_charger_current')) || 16 };
  try {
    await card('setDynamicChargerCurrent', { current: 0 });
    await card('disableSmartCharging');
  } catch (e) { S = {}; save(); await setVar(vOn, false); await setVar(vSt, 'FEL vid start ' + hm() + ': ' + e.message); return false; }
}

// Avslut: kabel ur
if (plug === 'plugged_out') { await restore('bilen urkopplad'); return true; }

// Avslut: solen borta för dagen
if (solar < DARK_W) { S.darkSince = S.darkSince || now; } else S.darkSince = null;
if (S.darkSince && now - S.darkSince >= DARK_MIN * 60000) { await restore('solen borta för dagen'); return true; }

// Avslut: bilen har nått sin laddgräns enligt Volvo (avslutar även vilande läge – Tibber har redan kontrollen då)
if (carFull) { await restore('bilen full (' + soc + ' %)'); return true; }

// Vilande solläge: Tibber styr. Överskottet = laddbox + batteri − nät räknar bort Tibbers egen laddning.
if (S.standby) {
  const day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' });
  if (S.rearmDay !== day) { S.rearmDay = day; S.rearms = 0; }
  S.hist = (S.hist || []).concat(surplus).slice(-N(REARM_MIN));
  const avgAll = S.hist.reduce((a, b) => a + b, 0) / S.hist.length;
  if (S.hist.length >= N(REARM_MIN) && avgAll >= REARM_W && S.rearms < MAX_REARM_DAY && !carFull) {
    try {
      await card('setDynamicChargerCurrent', { current: 0 });
      await card('disableSmartCharging');
    } catch (e) { save(); await setVar(vSt, 'FEL vid omstart av solläget ' + hm() + ': ' + e.message); return false; }
    Object.assign(S, { standby: false, since: now, mode: 'off', amps: 0, hist: [], offSince: null, rearms: S.rearms + 1 });
    save(); await setVar(vSt, 'Sol · startar igen, rejäl sol (' + kw(avgAll) + ') ' + hm()); return true;
  }
  save();
  await setVar(vSt, 'Tibber · solläget vilar (överskott ' + kw(Math.max(0, surplus)) + ', startar igen vid ' + kw(REARM_W) + (S.rearms >= MAX_REARM_DAY ? ', max omstarter idag' : '') + (carFull ? ', bilen full' : '') + ')' + carTxt + ' ' + hm());
  return true;
}

// Avslut: bilen full (vi erbjuder ström men bilen tar inget)
if (S.amps >= A_MIN && chg < 100 && S.ampsSince && now - S.ampsSince >= 3 * 60000) { S.idleSince = S.idleSince || now; } else S.idleSince = null;
if (S.idleSince && now - S.idleSince >= FULL_MIN * 60000) { await restore('bilen full'); return true; }

// De första 2 min efter start mäts inget: om Tibber laddade bilen när knappen trycktes
// syns den laddningen som falskt överskott (t.ex. 8,7 kW vid premiären 2026-11-08 13:48).
if (now - S.since < 120000) { S.hist = []; save(); await setVar(vSt, 'Sol · startar, mäter överskott … ' + hm()); return true; }

// Glidande snitt
S.hist = (S.hist || []).concat(surplus).slice(-N(5));
const avg = (n) => { const h = S.hist.slice(-n); return h.reduce((a, b) => a + b, 0) / h.length; };
const a3 = S.hist.length >= N(3) ? avg(N(3)) : -1e9, a5 = S.hist.length >= N(5) ? avg(N(5)) : -1e9;

// Lägesbyte med hysteres
let mode = S.mode;
if (mode === 'off' && a3 >= START_W) mode = '1p';
else if (mode === '1p' && a5 >= UP3_W) mode = '3p';
else if (mode === '3p' && a5 < DOWN1_W) mode = '1p';
// Moln: pausa när snittet 3 min är för lågt och läget legat minst 3 min (inte samma minut som ett lägesbyte)
if (mode === S.mode && (mode === '1p' || mode === '3p') && a3 < PAUSE_W && now - (S.modeSince || now) >= 3 * 60000) mode = 'off';

const ph = mode === '3p' ? 3 : 1;
// Laddar bilen redan i samma läge: reglera mot nätet (erbjuden ström + export − marginal). Det rättar automatiskt
// för att bilen ofta tar mindre än den erbjuds (7,1 A vid 8 A erbjudet, 2026-11-08). Annars: räkna från överskottet.
// Nätreglering i små steg med dödband och insvängningstid – annars pendlar den (2026-11-08 14:15–14:22
// gick den 9→7→9→7→6 A och nätet växlade mellan −650 W och +370 W, eftersom Pulse visar ändringen först efter 30–60 s).
const feedback = mode !== 'off' && mode === S.mode && S.amps > 0 && chg > 300;
let amps;
if (mode === 'off') amps = 0;
else if (feedback) {
  amps = S.amps;
  const settled = now - (S.ampsSince || 0) >= SETTLE_S * 1000;
  if (grid > IMPORT_W && (settled || grid > 500)) amps = S.amps - Math.max(1, Math.round(grid / (V * ph)));  // köper el: ned
  else if (settled && -grid >= MARGIN_W + V * ph) amps = S.amps + 1;                                         // säljer minst en ampere till: upp 1
} else amps = Math.floor((surplus - MARGIN_W) / (V * ph));
if (mode !== 'off') amps = Math.min(A_MAX, Math.max(A_MIN, amps));
// Easee-skydd: felpaus, och timkvot (då bara sänkningar och lägesbyten)
const paused = S.errPause && now - S.errPause < ERR_PAUSE_MIN * 60000;
const overQuota = (S.cmds || []).filter((t) => now - t < 3600000).length >= MAX_CMD_H;
if (paused || (overQuota && amps > S.amps && mode === S.mode)) { amps = S.amps; if (paused) mode = S.mode; }

try {
  if (mode !== S.mode) {
    S.modeSince = now; S.ampsSince = now;
    if (mode === '1p') await cmd('circuitCurrentControlPerPhase', { current1: A_MAX, current2: 0, current3: 0 });
    if (mode === '3p') await cmd('circuitCurrentControlPerPhase', { current1: A_MAX, current2: A_MAX, current3: A_MAX });
    S.mode = mode;
  }
  if (amps !== S.amps) {
    await cmd('setDynamicChargerCurrent', { current: amps });
    if (amps > 0 && S.amps === 0 && plug === 'plugged_in_paused') { try { await cmd('resumeCharging'); } catch (e) {} }
    S.amps = amps; S.ampsSince = now;
  }
} catch (e) { save(); await setVar(vSt, 'FEL ' + hm() + ': Easee svarade inte (' + e.message + ')' + (S.errPause ? ', pausar kommandon ' + ERR_PAUSE_MIN + ' min' : '')); return false; }

// För lite sol för länge → Tibber tar över, solläget vilar
if (mode === 'off') { S.offSince = S.offSince || now; } else S.offSince = null;
if (S.offSince && now - S.offSince >= PAUSE_TO_TIBBER_MIN * 60000) { await handOver(); return true; }

save();
await setVar(vSt, mode === 'off'
  ? 'Sol · väntar på sol (överskott ' + kw(Math.max(0, surplus)) + ')' + carTxt + ' ' + hm()
  : 'Sol · ' + ph + '-fas ' + amps + ' A (överskott ' + kw(surplus) + ')' + carTxt + ' ' + hm());
return true;
