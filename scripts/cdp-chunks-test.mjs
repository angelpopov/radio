// CDP chunk-table test: the chunk rows come from /api/stations/:id/chunks
// (serverChunks — slim {start, end, kind, text?} payload), a texted row's
// tooltip is the clipped text itself (others get the seek hint), a row click
// seeks to the chunk start, and chunks with text get a transcript row under
// them (two-line clamp, click expands, state survives the 5 s re-render).
// Station defaults to bbc; pass one with transcribed chunks as argv[2] to
// exercise the transcript assertions.
import { spawn } from 'node:child_process';

const PORT = 9225;
const STATION = process.argv[2] ?? 'bbc';
const chrome = spawn('google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${PORT}`,
  `http://localhost:8787/?station=${STATION}`,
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
    rows: document.querySelectorAll('#chunks-body tr:not(.chunk-transcript)').length,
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
  rows: document.querySelectorAll('#chunks-body tr:not(.chunk-transcript)').length,
  transcriptRows: document.querySelectorAll('#chunks-body tr.chunk-transcript').length,
  textedChunks: serverChunks.filter(c => typeof c.text === 'string' && c.text.trim()).length,
  tableHidden: chunksWrap.hidden,
  rowTitles: [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript)')].slice(0, 3).map(tr => tr.title),
  titleOk: [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript)')]
    .every((tr, i) => {
      const tx = typeof serverChunks[i].text === 'string' ? serverChunks[i].text.trim() : '';
      return tx ? tr.title === tx : tr.title.startsWith('Пусни от ');
    }),
  kinds: [...new Set(serverChunks.map(c => c.kind))].sort(),
  firstRowStart: document.querySelector('#chunks-body tr td')?.textContent ?? null,
  chunkFirstStart: serverChunks[0]
    ? new Date(serverChunks[0].start * 1000).toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null,
  slimPayload: serverChunks.every(c =>
    typeof c.start === 'number' && typeof c.end === 'number' && typeof c.kind === 'string' &&
    !('seqs' in c) && !('scores' in c) && !('kinds' in c) &&
    (c.text === undefined || (typeof c.text === 'string' && c.text.length <= 101))
  ),
  minDur: Math.min(...serverChunks.map(c => c.end - c.start))
})`));

console.log(JSON.stringify(state, null, 1));
check('segments fetched', state.segs > 100, `${state.segs} segs`);
check('server chunks fetched', state.serverChunks > 5, `${state.serverChunks} chunks`);
check('rows rendered from server chunks', state.rows === state.serverChunks, `${state.rows} rows vs ${state.serverChunks} chunks`);
check('table visible', !state.tableHidden);
check('row titles (clipped text or seek hint)', state.titleOk);
check('kinds present', state.kinds.length >= 1, state.kinds.join(','));
check('first row matches chunk start', state.firstRowStart === state.chunkFirstStart, `${state.firstRowStart} vs ${state.chunkFirstStart}`);
check('slim payload (no seqs/scores)', state.slimPayload);
check('min chunk duration ≥ 30', state.minDur >= 30, `min ${state.minDur}s`);
check(
  'transcript row per texted chunk',
  state.transcriptRows === state.textedChunks,
  `${state.transcriptRows} rows vs ${state.textedChunks} texted chunks`
);

// transcript row: click expands, stays expanded across the 5 s label poll
// re-render (expandedChunks state).
if (state.textedChunks > 0) {
  const tx = JSON.parse(await evalJs(`(async () => {
    const row = document.querySelector('#chunks-body tr.chunk-transcript');
    const text = row.querySelector('.transcript-text').textContent;
    const start = chunkRows[chunkRows.findIndex(r => r.tr === row.previousElementSibling)]?.start;
    const before = row.classList.contains('open');
    row.click();
    const opened = row.classList.contains('open');
    await new Promise(r => setTimeout(r, 6000)); // survive one label-poll re-render
    const kept = [...document.querySelectorAll('#chunks-body tr.chunk-transcript')]
      .some(r => r.classList.contains('open') &&
        chunkRows.find(cr => cr.tr === r.previousElementSibling)?.start === start);
    return JSON.stringify({ text, start, before, opened, kept });
  })()`));
  console.log(JSON.stringify(tx, null, 1));
  check('transcript text rendered', typeof tx.text === 'string' && tx.text.length > 0, `${(tx.text ?? '').slice(0, 60)}…`);
  check('transcript row clamped before click', !tx.before);
  check('transcript click expands', tx.opened);
  check('expanded state survives re-render', tx.kept, `start=${tx.start}`);
}

// click a middle row → seek to its start. Transcript rows are interleaved,
// so map the clicked base row back through chunkRows, not the DOM index.
const seek = JSON.parse(await evalJs(`(async () => {
  const rows = [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript)')];
  const mid = rows[Math.floor(rows.length / 2)];
  const idx = chunkRows.findIndex(r => r.tr === mid);
  const target = chunksCache[idx];
  mid.click();
  // hls.js resolves the seek asynchronously (currentWallTime() can sit at 0
  // mid-resolve) — poll until it lands rather than trusting a fixed wait.
  for (let i = 0; i < 20 &&
      !(currentWallTime() && Math.abs(currentWallTime() - target.start) < 30); i++) {
    await new Promise(r => setTimeout(r, 500));
  }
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
