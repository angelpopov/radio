// CDP chunk-table test: the chunk rows come from /api/stations/:id/chunks
// (serverChunks), the row titles carry the segment count/peak score, and a
// row click seeks to the chunk start.
import { spawn } from 'node:child_process';

const PORT = 9225;
const chrome = spawn('google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${PORT}`,
  'http://localhost:8787/?station=bbc',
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

for (let i = 0; i < 30; i++) {
  await sleep(1000);
  const ready = await evalJs(`JSON.stringify({
    rows: document.querySelectorAll('#chunks-body tr').length,
    serverChunks: serverChunks.length,
    segs: win.segments.length
  })`);
  const r = JSON.parse(ready);
  if (r.rows > 5 && r.serverChunks > 5 && r.segs > 100) break;
}

const state = JSON.parse(await evalJs(`JSON.stringify({
  segs: win.segments.length,
  labels: labelsCache.length,
  serverChunks: serverChunks.length,
  clientChunks: groupChunks(labelsCache).length,
  rows: document.querySelectorAll('#chunks-body tr').length,
  tableHidden: chunksWrap.hidden,
  rowTitles: [...document.querySelectorAll('#chunks-body tr')].slice(0, 3).map(tr => tr.title),
  kinds: [...new Set(serverChunks.map(c => c.kind))].sort(),
  firstRowStart: document.querySelector('#chunks-body tr td')?.textContent ?? null,
  chunkFirstStart: serverChunks[0]
    ? new Date(serverChunks[0].start * 1000).toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null,
  hasScores: serverChunks.every(c => Array.isArray(c.scores) && c.scores.length === c.seqs.length),
  minDur: Math.min(...serverChunks.map(c => c.duration))
})`));

console.log(JSON.stringify(state, null, 1));
check('segments fetched', state.segs > 100, `${state.segs} segs`);
check('server chunks fetched', state.serverChunks > 5, `${state.serverChunks} chunks`);
check('rows rendered from server chunks', state.rows === state.serverChunks, `${state.rows} rows vs ${state.serverChunks} chunks`);
check('table visible', !state.tableHidden);
check('row title has segment count', /сегмента/.test(state.rowTitles[0] ?? ''), state.rowTitles[0]);
check('row title has peak score', /пик \d/.test(state.rowTitles[0] ?? ''), state.rowTitles[0]);
check('kinds present', state.kinds.length >= 1, state.kinds.join(','));
check('first row matches chunk start', state.firstRowStart === state.chunkFirstStart, `${state.firstRowStart} vs ${state.chunkFirstStart}`);
check('every chunk has per-segment scores', state.hasScores);
check('min chunk duration ≥ 30', state.minDur >= 30, `min ${state.minDur}s`);

// click a middle row → seek to its start
const seek = JSON.parse(await evalJs(`(async () => {
  const rows = [...document.querySelectorAll('#chunks-body tr')];
  const mid = rows[Math.floor(rows.length / 2)];
  const want = chunksCache[findChunkIndex] ? null : null;
  const idx = [...chunksBody.children].indexOf(mid);
  const target = chunksCache[idx];
  mid.click();
  await new Promise(r => setTimeout(r, 1500));
  return JSON.stringify({
    idx, targetStart: target.start, targetKind: target.kind,
    playing: !audio.paused,
    active: document.querySelectorAll('#chunks-body tr.playing').length,
    wall: currentWallTime ? currentWallTime() : null
  });
})()`));
console.log(JSON.stringify(seek, null, 1));
check('row click seeks to chunk start', Math.abs(seek.wall - seek.targetStart) < 30, `wall ${seek.wall} vs target ${seek.targetStart}`);
check('playback active after click', seek.playing);
check('active row highlighted', seek.active === 1, `${seek.active} highlighted`);

console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
chrome.kill('SIGTERM');
process.exit(fail ? 1 : 0);
