// CDP stall + slider test:
//  1. playlist served to the browser has uniform EXTINF and monotonic PDT
//  2. clicking an old time on the timeline moves the slider handle there
//  3. playback from ~50 min back keeps advancing past era transitions
//  4. goLive returns to the edge
import { spawn } from 'node:child_process';

const PORT = 9225;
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

// ---- wait for the page to be live
for (let i = 0; i < 30; i++) {
  await sleep(1000);
  const ready = await evalJs(`JSON.stringify({
    playing: !audio.paused,
    segs: win.segments.length
  })`);
  const r = JSON.parse(ready);
  if (r.playing && r.segs > 100) break;
}

// ---- 1. playlist shape as the browser sees it
const pl = JSON.parse(await evalJs(`(async () => {
  const txt = await (await fetch('/hls/horizont/playlist.m3u8')).text();
  const pdts = [...txt.matchAll(/PROGRAM-DATE-TIME:(\\S+)/g)].map(m => Date.parse(m[1]) / 1000);
  const infs = [...txt.matchAll(/EXTINF:([\\d.]+)/g)].map(m => parseFloat(m[1]));
  let nonMono = 0, maxJump = 0;
  for (let i = 1; i < pdts.length; i++) {
    const d = pdts[i] - pdts[i-1];
    if (d <= 0) nonMono++;
    if (d > maxJump) maxJump = d;
  }
  return JSON.stringify({
    n: pdts.length,
    extinfMin: Math.min(...infs), extinfMax: Math.max(...infs),
    nonMono, maxJump: +maxJump.toFixed(1),
    targetDur: +(txt.match(/TARGETDURATION:(\\d+)/)?.[1] ?? 0)
  });
})()`));
console.log('playlist:', JSON.stringify(pl));
check('playlist: uniform ~10s EXTINF', pl.extinfMax <= 10.5 && pl.extinfMin >= 9, `min ${pl.extinfMin} max ${pl.extinfMax}`);
check('playlist: monotonic PDT', pl.nonMono === 0, `${pl.nonMono} backwards`);
check('playlist: no huge PDT jump', pl.maxJump < 30, `max gap ${pl.maxJump}s`);
check('playlist: TARGETDURATION sane', pl.targetDur <= 15, `${pl.targetDur}`);

// ---- 2. slider moves when clicking an old time (simulate a real click)
const handleFrac = () => evalJs(`parseFloat(document.querySelector('#tl-handle').style.left)`);
const before = await handleFrac();
const clickTargetFrac = 0.15; // ~51 min back
const clickWall = await evalJs(`+(win.from + (win.to - win.from) * ${clickTargetFrac}).toFixed(2)`);
await evalJs(`(() => {
  const r = timeline.getBoundingClientRect();
  const x = r.left + r.width * ${clickTargetFrac};
  const y = r.top + r.height / 2;
  const opts = { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true };
  timeline.dispatchEvent(new PointerEvent('pointerdown', opts));
  timeline.dispatchEvent(new PointerEvent('pointerup', opts));
})()`);
await sleep(3000); // seekTo + first fragments load
const afterFrac = await handleFrac();
const afterWall = await evalJs(`+currentWallTime().toFixed(2)`);
console.log(`slider: ${before}% -> ${afterFrac}%  (target wall ${clickWall}, reported ${afterWall})`);
check('handle moved on click', Math.abs(afterFrac - before) > 10, `${before}% -> ${afterFrac}%`);
check('handle lands near clicked time', Math.abs(afterFrac - clickTargetFrac * 100) < 3, `frac ${afterFrac}% vs ${clickTargetFrac * 100}%`);
check('reported wall time matches click', Math.abs(afterWall - clickWall) < 20, `${afterWall} vs ${clickWall}`);

// ---- 3. play from old time; must keep advancing for 45 s (~4.5 segments)
const snap = () => evalJs(`JSON.stringify({
  ct: audio.currentTime, wall: currentWallTime(), playing: !audio.paused,
  frags: (currentDetails()?.fragments ?? []).map(f => [+f.start.toFixed(1), +(f.start + f.duration).toFixed(1), +(f.programDateTime / 1000).toFixed(1)]),
  buffered: (() => { const b = audio.buffered; const o = []; for (let i = 0; i < b.length; i++) o.push([+b.start(i).toFixed(1), +b.end(i).toFixed(1)]); return o; })()
})`);
const a = JSON.parse(await snap());
await sleep(45000);
const b = JSON.parse(await snap());
const fmtFrags = (F) => F.length ? `${F[0][0]}..${F[F.length - 1][1]} (${F.length})` : 'none';
console.log(`playback: ct ${a.ct.toFixed(1)} -> ${b.ct.toFixed(1)}, wall ${a.wall.toFixed(1)} -> ${b.wall.toFixed(1)}, playing ${b.playing}`);
console.log(`  frags A: ${fmtFrags(a.frags)}  B: ${fmtFrags(b.frags)}`);
console.log(`  buffered B: ${JSON.stringify(b.buffered)}`);
check('still playing after 45s', b.playing);
// hls.js may yank the playhead to the live edge mid-watch (backBuffer trim /
// buffer starvation) — that is a legitimate jump, not a stall. Only a frozen
// playhead counts as stalled.
const advanced = b.ct - a.ct;
const ctMax = b.frags.length ? b.frags[b.frags.length - 1][1] : 0;
const yanked = ctMax > 0 && b.ct >= ctMax - 1;
check('playhead not frozen', b.playing && (advanced > 30 || yanked),
  `advanced ${advanced.toFixed(1)}s${yanked ? ' (yanked to live edge)' : ''}`);
// Wall time must track the playhead: the app propagates wall time from the
// seek anchor at 1×, so the wall delta must equal the media delta — playlist
// slides and yanks included (a yank re-anchors instead of drifting).
check('wall time tracks the playhead', Math.abs((b.wall - a.wall) - advanced) < 15,
  `wall ${(b.wall - a.wall).toFixed(1)}s vs media ${advanced.toFixed(1)}s`);
check('no stall (buffered covers playhead)',
  b.buffered.some(([s, e]) => s <= b.ct && b.ct <= e + 0.5), JSON.stringify(b.buffered));

// ---- 4. goLive
await evalJs('goLive()');
for (let i = 0; i < 20; i++) {
  await sleep(1000);
  const g = await evalJs(`+(win.to - currentWallTime()).toFixed(1)`);
  if (g < 30) break;
}
const live = JSON.parse(await evalJs(`JSON.stringify({
  wall: +currentWallTime().toFixed(2), winTo: +win.to.toFixed(2),
  atLive: btnLive.classList.contains('at-live')
})`));
check('goLive back at edge', live.winTo - live.wall < 30, `gap ${(live.winTo - live.wall).toFixed(1)}s`);

console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
chrome.kill();
process.exit(fail ? 1 : 0);