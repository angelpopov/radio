// CDP label-band test: bands render under the timeline, colors are right,
// and a DVR seek still lands exactly with labels present.
import { spawn } from 'node:child_process';

const PORT = 9224;
const chrome = spawn('google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${PORT}`,
  'http://localhost:8787/?station=horizont',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target = null;
for (let i = 0; i < 40 && !target; i++) {
  await sleep(500);
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    target = list.find((t) => t.type === 'page' && t.url.includes('localhost:8787'));
  } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
await new Promise((r) => (ws.onopen = r));
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.result?.value;
};
await send('Runtime.enable');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// wait for playback + a few label polls
for (let i = 0; i < 30; i++) {
  await sleep(1000);
  const ready = await evalJs(`JSON.stringify({
    playing: !audio.paused,
    bands: document.querySelectorAll('#tl-labels .band').length,
    labels: labelsCache.length,
    segs: win.segments.length
  })`);
  const r = JSON.parse(ready);
  if (r.playing && r.bands > 20 && r.segs > 100) break;
}

const state = JSON.parse(await evalJs(`JSON.stringify({
  playing: !audio.paused,
  segs: win.segments.length,
  labels: labelsCache.length,
  kinds: [...new Set(labelsCache.map(l => l.kind))].sort(),
  bands: document.querySelectorAll('#tl-labels .band').length,
  speechBands: document.querySelectorAll('#tl-labels .band.speech').length,
  musicBands: document.querySelectorAll('#tl-labels .band.music').length,
  otherBands: document.querySelectorAll('#tl-labels .band.other').length,
  legend: document.querySelectorAll('#tl-legend .sw').length,
  firstTitle: document.querySelector('#tl-labels .band')?.title ?? null,
  winFrom: win.from, winTo: win.to,
  ct: audio.currentTime
})`));

console.log(JSON.stringify(state, null, 1));
check('playback started', state.playing);
check('window has segments', state.segs > 100, `${state.segs} segs`);
check('labels fetched', state.labels > 100, `${state.labels} labels`);
check('bands drawn', state.bands > 20, `${state.bands} bands`);
check('kinds present', state.kinds.includes('speech') && state.kinds.includes('music'), state.kinds.join(','));
check('speech+music bands colored', state.speechBands + state.musicBands > 0,
  `speech ${state.speechBands}, music ${state.musicBands}, other ${state.otherBands}`);
check('legend has 3 swatches', state.legend === 3);
check('band tooltip has times', /\d/.test(state.firstTitle ?? ''), state.firstTitle);

// band geometry sanity: bands stay inside the track
const geom = JSON.parse(await evalJs(`(() => {
  const bands = [...document.querySelectorAll('#tl-labels .band')];
  const bad = bands.filter(b => parseFloat(b.style.left) < -0.01 || parseFloat(b.style.left) + parseFloat(b.style.width) > 100.01);
  return JSON.stringify({ total: bands.length, outside: bad.length });
})()`));
check('bands within track bounds', geom.outside === 0, `${geom.total} bands, ${geom.outside} outside`);

// DVR seek with labels present: jump ~10 min back, verify landing
const seekTarget = await evalJs(`+(win.from + (win.to - win.from) * 0.83).toFixed(2)`);
await evalJs(`seekTo(${seekTarget})`);
await sleep(2500);
const after = JSON.parse(await evalJs(`JSON.stringify({
  wall: +currentWallTime().toFixed(2),
  playing: !audio.paused,
  cursor: document.querySelector('#tl-cursor-time').textContent
})`));
check('seek landed within 15s', Math.abs(after.wall - seekTarget) < 15,
  `target ${seekTarget}, wall ${after.wall}`);
check('still playing after seek', after.playing);

// goLive returns to the edge (slow path waits for a playlist refresh, ~10 s)
await evalJs('goLive()');
for (let i = 0; i < 20; i++) {
  await sleep(1000);
  const g = await evalJs(`+(win.to - currentWallTime()).toFixed(1)`);
  if (g < 30) break;
}
const live = JSON.parse(await evalJs(`JSON.stringify({
  wall: +currentWallTime().toFixed(2), winTo: +win.to.toFixed(2), atLive: btnLive.classList.contains('at-live')
})`));
// gap can read negative right after the jump: win.to refreshes on a 5 s
// poll while currentWallTime() tracks the media clock continuously.
check('goLive back at edge', Math.abs(live.winTo - live.wall) < 30, `gap ${(live.winTo - live.wall).toFixed(1)}s`);

console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
chrome.kill();
process.exit(fail ? 1 : 0);
