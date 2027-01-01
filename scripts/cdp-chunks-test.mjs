// CDP chunk-table test: the chunk rows come from /api/stations/:id/chunks
// (serverChunks — slim {start, end, kind, text?, title?, summary?, wav?}
// payload), a texted row's tooltip is the clipped text itself (others get the
// seek hint), rows without a WAV seek the HLS/DVR timeline, sealed rows play
// their WAV through the dedicated chunk-audio element. Speech rows show the
// BgGPT title in the main row, and chunks with a summary carry a single
// expandable summary row (tr.chunk-analysis, no title, no transcript row).
// Station defaults to bbc; pass one with analyzed chunks as argv[2] to
// exercise the summary assertions.
import { spawn, spawnSync } from 'node:child_process';

const PORT = 9225;
const STATION = process.argv[2] ?? 'bbc';
const chrome = spawn('google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${PORT}`,
  `http://localhost:8787/?station=${STATION}`,
], { stdio: 'ignore', detached: true });
// google-chrome is a wrapper script, so chrome.pid may be the wrapper, not
// the real browser. detached:true puts the whole tree in its own process
// group — a group kill takes down every Chrome process, and the exit
// handler covers crash paths that skip the explicit cleanup at the bottom.
// Backstop: Chrome's graceful SIGTERM shutdown can drag on for tens of
// seconds (live-stream teardown), and a still-shutting-down instance keeps
// holding the debug port — which would steer the next run's target discovery
// at the stale page. Every test instance carries a google-chrome-headless
// scoped_dir user-data-dir (the real browser profile doesn't), so KILL
// anything left over.
const killChrome = () => {
  try { process.kill(-chrome.pid, 'SIGTERM'); } catch {}
  try {
    spawnSync('pkill', ['-KILL', '-f', 'google-chrome-headless/scoped_dir'], { stdio: 'ignore' });
  } catch {}
};
process.on('exit', killChrome);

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

// Wait for chunks (sealed WAVs included); the timeline only needs live
// segments — sealed chunks have their source TS files removed. The first poll
// can land before app.js's top-level lets are initialized, so tolerate an
// undefined eval result instead of crashing the wait loop.
for (let i = 0; i < 60; i++) {
  await sleep(1000);
  const ready = await evalJs(`JSON.stringify({
    rows: document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)').length,
    serverChunks: serverChunks.length,
    wavChunks: serverChunks.filter(c => typeof c.wav === 'string').length,
    segs: win.segments.length
  })`);
  let r;
  try {
    r = JSON.parse(ready);
  } catch {
    continue;
  }
  if (r.rows > 3 && r.serverChunks > 3 && r.wavChunks > 0 && r.segs > 0) break;
}

const state = JSON.parse(await evalJs(`JSON.stringify({
  segs: win.segments.length,
  labels: labelsCache.length,
  serverChunks: serverChunks.length,
  clientChunks: groupChunks(labelsCache).length,
  rows: document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)').length,
  transcriptRows: document.querySelectorAll('#chunks-body tr.chunk-transcript').length,
  analysisRows: document.querySelectorAll('#chunks-body tr.chunk-analysis').length,
  summaryChunks: serverChunks.filter(c => typeof c.summary === 'string' && c.summary.trim()).length,
  analysisSummaries: [...document.querySelectorAll('#chunks-body tr.chunk-analysis .analysis-summary')]
    .map(el => el.textContent),
  summaryTexts: serverChunks
    .filter(c => typeof c.summary === 'string' && c.summary.trim())
    .map(c => c.summary.trim()),
  analysisTitleEls: document.querySelectorAll('#chunks-body tr.chunk-analysis .analysis-title').length,
  textedChunks: serverChunks.filter(c => typeof c.text === 'string' && c.text.trim()).length,
  wavChunks: serverChunks.filter(c => typeof c.wav === 'string').length,
  downloadLinks: document.querySelectorAll('#chunks-body a.chunk-download').length,
  downloadsOk: [...document.querySelectorAll('#chunks-body a.chunk-download')].every((a) => {
    const tr = a.closest('tr');
    const idx = chunkRows.findIndex(r => r.tr === tr);
    const c = chunksCache[idx];
    return c && typeof c.wav === 'string' &&
      a.getAttribute('href') === c.wav &&
      a.getAttribute('download') === downloadName(c) &&
      a.getAttribute('download').startsWith('${STATION}_') &&
      a.getAttribute('download').endsWith('.wav');
  }),
  tableHidden: chunksWrap.hidden,
  rowTitles: [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)')].slice(0, 3).map(tr => tr.title),
  titleOk: [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)')]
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
    (c.text === undefined || (typeof c.text === 'string' && c.text.length <= 101)) &&
    (c.wav === undefined || (typeof c.wav === 'string' && c.wav.startsWith('/chunks/${STATION}/') && c.wav.endsWith('.wav')))
  ),
  minDur: Math.min(...serverChunks.map(c => c.end - c.start))
})`));

console.log(JSON.stringify(state, null, 1));
check('segments fetched', state.segs > 0, `${state.segs} segs`);
check('server chunks fetched', state.serverChunks > 3, `${state.serverChunks} chunks`);
check('sealed chunks expose wav url', state.wavChunks > 0, `${state.wavChunks} wav chunks`);
check('rows rendered from server chunks', state.rows === state.serverChunks, `${state.rows} rows vs ${state.serverChunks} chunks`);
check(
  'summary rows match chunks with summary',
  state.analysisRows === state.summaryChunks,
  `${state.analysisRows} summary rows vs ${state.summaryChunks} summarized chunks`
);
check(
  'summary text matches payload',
  state.analysisSummaries.join('\u0000') === state.summaryTexts.join('\u0000'),
  `${state.analysisSummaries.length} summaries`
);
check('summary rows do not repeat the title', state.analysisTitleEls === 0, `${state.analysisTitleEls} title elements`);
check('table visible', !state.tableHidden);
check('row titles (clipped text or seek hint)', state.titleOk);
check('kinds present', state.kinds.length >= 1, state.kinds.join(','));
check('first row matches chunk start', state.firstRowStart === state.chunkFirstStart, `${state.firstRowStart} vs ${state.chunkFirstStart}`);
check('slim payload (no seqs/scores, valid wav)', state.slimPayload);
check(
  'download link on every sealed chunk',
  state.downloadLinks === state.wavChunks && state.downloadsOk,
  `${state.downloadLinks} links / ${state.wavChunks} wavs`
);
check('min chunk duration ≥ 30', state.minDur >= 30, `min ${state.minDur}s`);
check(
  'transcript rows removed',
  state.transcriptRows === 0,
  `${state.transcriptRows} transcript rows`
);

// summary row: click expands, stays expanded across the 5 s label poll
// re-render (expandedChunks state).
if (state.summaryChunks > 0) {
  const sx = JSON.parse(await evalJs(`(async () => {
    const row = document.querySelector('#chunks-body tr.chunk-analysis');
    const summary = row.querySelector('.analysis-summary').textContent;
    const start = chunkRows[chunkRows.findIndex(r => r.tr === row.previousElementSibling)]?.start;
    const before = row.classList.contains('open');
    row.click();
    const opened = row.classList.contains('open');
    await new Promise(r => setTimeout(r, 6000)); // survive one label-poll re-render
    const kept = [...document.querySelectorAll('#chunks-body tr.chunk-analysis')]
      .some(r => r.classList.contains('open') &&
        chunkRows.find(cr => cr.tr === r.previousElementSibling)?.start === start);
    return JSON.stringify({ summary, start, before, opened, kept });
  })()`));
  console.log(JSON.stringify(sx, null, 1));
  check('summary text rendered', typeof sx.summary === 'string' && sx.summary.length > 0, `${(sx.summary ?? '').slice(0, 60)}…`);
  check('summary row clamped before click', !sx.before);
  check('summary click expands', sx.opened);
  check('expanded state survives re-render', sx.kept, `start=${sx.start}`);
}

// Download click must not bubble into the row's play handler.
const dlClick = JSON.parse(await evalJs(`(() => {
  const a = document.querySelector('#chunks-body a.chunk-download');
  if (!a) return JSON.stringify({ none: true });
  const row = a.closest('tr');
  let bubbled = false;
  const probe = () => { bubbled = true; };
  row.addEventListener('click', probe);
  const before = { mode: playMode, wavSrc: chunkAudio.src, hlsSrc: audio.src };
  a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  row.removeEventListener('click', probe);
  return JSON.stringify({
    bubbled,
    modeSame: playMode === before.mode,
    srcSame: chunkAudio.src === before.wavSrc && audio.src === before.hlsSrc,
  });
})()`));
if (!dlClick.none) {
  check('download click does not trigger row playback',
    !dlClick.bubbled && dlClick.modeSame && dlClick.srcSame,
    `bubbled=${dlClick.bubbled} modeSame=${dlClick.modeSame} srcSame=${dlClick.srcSame}`);
}

// active row (no WAV yet) → HLS seek to its start. Pick one inside the
// current DVR window and still backed by labels (an unpruned old chunk JSON
// can briefly outlive its source segments between builder passes). Transcript
// rows are interleaved, so map the clicked base row back through chunkRows.
const activeSeek = JSON.parse(await evalJs(`(async () => {
  const rows = [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)')];
  const candidates = rows
    .map((tr, i) => ({ tr, idx: chunkRows.findIndex(r => r.tr === tr), c: chunksCache[i] }))
    .filter(({ c }) => c && !c.wav &&
      c.start > win.from + 30 && c.end < win.to - 30 &&
      labelsCache.some(l => l.start >= c.start && l.end <= c.end));
  const pick = candidates[0];
  if (!pick) return JSON.stringify({ none: true });
  pick.tr.click();
  // hls.js resolves the seek asynchronously (currentWallTime() can sit at 0
  // mid-resolve) — poll until it lands rather than trusting a fixed wait.
  for (let i = 0; i < 30 &&
      !(currentWallTime() && Math.abs(currentWallTime() - pick.c.start) < 30); i++) {
    await new Promise(r => setTimeout(r, 500));
  }
  return JSON.stringify({
    idx: pick.idx, targetStart: pick.c.start, targetKind: pick.c.kind,
    mode: playMode,
    playing: !audio.paused,
    active: document.querySelectorAll('#chunks-body tr.playing').length,
    wall: currentWallTime ? currentWallTime() : null
  });
})()`));
if (!activeSeek.none) {
  console.log(JSON.stringify(activeSeek, null, 1));
  check('active row click seeks to chunk start', Math.abs(activeSeek.wall - activeSeek.targetStart) < 30, `wall ${activeSeek.wall} vs target ${activeSeek.targetStart}`);
  check('active row uses live HLS mode', activeSeek.mode === 'live');
  check('playback active after click', activeSeek.playing);
  check('active row highlighted', activeSeek.active === 1, `${activeSeek.active} highlighted`);
}

// sealed row → plays its WAV in the dedicated chunk-audio element, not HLS.
const wavPlay = JSON.parse(await evalJs(`(async () => {
  const rows = [...document.querySelectorAll('#chunks-body tr:not(.chunk-transcript):not(.chunk-analysis)')];
  const row = rows.find(tr => chunksCache[chunkRows.findIndex(r => r.tr === tr)]?.wav);
  if (!row) return JSON.stringify({ none: true });
  const idx = chunkRows.findIndex(r => r.tr === row);
  const target = chunksCache[idx];
  row.click();
  for (let i = 0; i < 30 && chunkAudio.paused; i++) await new Promise(r => setTimeout(r, 200));
  for (let i = 0; i < 50 && chunkAudio.currentTime === 0; i++) await new Promise(r => setTimeout(r, 200));
  return JSON.stringify({
    targetStart: target.start, targetEnd: target.end, targetWav: target.wav,
    mode: playMode,
    src: chunkAudio.src,
    playing: !chunkAudio.paused,
    currentTime: chunkAudio.currentTime,
    hlsPaused: audio.paused,
    active: document.querySelectorAll('#chunks-body tr.playing').length,
    wall: currentWallTime(),
  });
})()`));
if (!wavPlay.none) {
  console.log(JSON.stringify(wavPlay, null, 1));
  check('sealed row enters WAV mode', wavPlay.mode === 'wav');
  check('sealed row plays its WAV', wavPlay.playing && wavPlay.src.endsWith(wavPlay.targetWav));
  check('sealed WAV is advancing', wavPlay.currentTime > 0, `${wavPlay.currentTime}s`);
  check('HLS audio paused during WAV', wavPlay.hlsPaused);
  check(
    'wall clock tracks sealed chunk',
    wavPlay.wall >= wavPlay.targetStart - 0.1 && wavPlay.wall <= wavPlay.targetEnd + 0.1,
    `wall ${wavPlay.wall} in [${wavPlay.targetStart}, ${wavPlay.targetEnd}]`
  );
  check('sealed row highlighted', wavPlay.active === 1, `${wavPlay.active} highlighted`);
}

// WAV mode scopes the timeline to the chunk: labels show its bounds, the
// handle tracks chunkAudio.currentTime, and dragging the slider scrubs the WAV
// without leaving chunk playback.
await sleep(250);
const wavSliderBefore = JSON.parse(await evalJs(`JSON.stringify({
  mode: playMode,
  left: tlLeft.textContent,
  right: tlRight.textContent,
  expectedLeft: clockSec(wavChunk.start),
  expectedRight: clockSec(wavChunk.end),
  handleFrac: parseFloat(tlHandle.style.left) / 100,
  audioFrac: chunkAudio.duration > 0 ? chunkAudio.currentTime / chunkAudio.duration : null,
  fillFrac: parseFloat(tlFill.style.width) / 100,
  band: tlLabels.querySelector('.band')?.className ?? '',
})`));
const tlRect = JSON.parse(await evalJs(`JSON.stringify((() => {
  const r = timeline.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
})())`));
const x50 = Math.round(tlRect.left + tlRect.width * 0.5);
const x75 = Math.round(tlRect.left + tlRect.width * 0.75);
const ty = Math.round(tlRect.top + tlRect.height * 0.5);
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x50, y: ty });
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x50, y: ty, button: 'left', buttons: 1, clickCount: 1 });
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x75, y: ty, button: 'left', buttons: 1 });
const wavSliderDrag = JSON.parse(await evalJs(`JSON.stringify({
  dragging,
  cursorShown: tlCursor.style.display !== 'none',
  handleFrac: parseFloat(tlHandle.style.left) / 100,
})`));
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x75, y: ty, button: 'left', buttons: 0, clickCount: 1 });
await sleep(250);
const wavSliderAfter = JSON.parse(await evalJs(`JSON.stringify({
  mode: playMode,
  wav: wavChunk?.wav ?? null,
  src: chunkAudio.src,
  playing: !chunkAudio.paused,
  audioFrac: chunkAudio.duration > 0 ? chunkAudio.currentTime / chunkAudio.duration : null,
  handleFrac: parseFloat(tlHandle.style.left) / 100,
  fillFrac: parseFloat(tlFill.style.width) / 100,
  left: tlLeft.textContent,
  right: tlRight.textContent,
  wall: currentWallTime(),
  start: wavChunk?.start ?? null,
  end: wavChunk?.end ?? null,
})`));
console.log(JSON.stringify({ wavSliderBefore, wavSliderDrag, wavSliderAfter }, null, 1));
const bandOk = ['speech', 'music', 'other'].some((k) =>
  wavSliderBefore.band.split(/\s+/).includes(k));
check(
  'chunk timeline shows chunk bounds and kind',
  wavSliderBefore.mode === 'wav' &&
    wavSliderBefore.left === wavSliderBefore.expectedLeft &&
    wavSliderBefore.right === wavSliderBefore.expectedRight &&
    bandOk,
  `${wavSliderBefore.left}–${wavSliderBefore.right} ${wavSliderBefore.band}`
);
check(
  'chunk timeline handle tracks playback position',
  Number.isFinite(wavSliderBefore.audioFrac) &&
    Math.abs(wavSliderBefore.handleFrac - wavSliderBefore.audioFrac) < 0.03 &&
    Math.abs(wavSliderBefore.fillFrac - wavSliderBefore.handleFrac) < 0.01,
  `handle ${wavSliderBefore.handleFrac?.toFixed(3)} vs audio ${wavSliderBefore.audioFrac?.toFixed(3)}`
);
check(
  'chunk timeline drag previews movement',
  wavSliderDrag.dragging && wavSliderDrag.cursorShown &&
    Math.abs(wavSliderDrag.handleFrac - 0.75) < 0.03,
  `handle ${wavSliderDrag.handleFrac?.toFixed(3)}`
);
check(
  'chunk timeline drag seeks within WAV and stays in chunk mode',
  wavSliderAfter.mode === 'wav' && wavSliderAfter.playing &&
    Math.abs(wavSliderAfter.audioFrac - 0.75) < 0.05 &&
    wavSliderAfter.src.endsWith(wavPlay.targetWav) &&
    Math.abs(wavSliderAfter.handleFrac - wavSliderAfter.audioFrac) < 0.03 &&
    wavSliderAfter.wall >= wavSliderAfter.start &&
    wavSliderAfter.wall <= wavSliderAfter.end,
  `audio ${wavSliderAfter.audioFrac?.toFixed(3)} handle ${wavSliderAfter.handleFrac?.toFixed(3)}`
);

// finished chunk → advances to the next chunk row (WAV pair if available)
const autoNext = JSON.parse(await evalJs(`(async () => {
  let idx = -1;
  for (let i = 0; i + 1 < chunksCache.length; i++) {
    if (chunksCache[i].wav && chunksCache[i + 1].wav) { idx = i; break; }
  }
  if (idx < 0) return JSON.stringify({ none: true });
  chunkRows[idx]?.tr.click();
  for (let i = 0; i < 50 && !(chunkAudio.readyState >= 2 && !chunkAudio.paused); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (!(Number.isFinite(chunkAudio.duration) && chunkAudio.duration > 0)) {
    return JSON.stringify({ noDuration: true, src: chunkAudio.src });
  }
  const fromWav = chunksCache[idx].wav;
  const toWav = chunksCache[idx + 1].wav;
  const nextStart = chunksCache[idx + 1].start;
  const nextEnd = chunksCache[idx + 1].end;
  chunkAudio.currentTime = Math.max(0, chunkAudio.duration - 0.05);
  for (let i = 0; i < 80 && chunkAudio.src.endsWith(fromWav); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  for (let i = 0; i < 30 && (chunkAudio.paused || chunkAudio.currentTime < 0.05); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  return JSON.stringify({
    fromWav, toWav, nextStart, nextEnd,
    src: chunkAudio.src,
    mode: playMode,
    playing: !chunkAudio.paused,
    currentTime: chunkAudio.currentTime,
    active: document.querySelectorAll('#chunks-body tr.playing').length,
    wall: currentWallTime(),
  });
})()`));
if (!autoNext.none && !autoNext.noDuration) {
  console.log(JSON.stringify(autoNext, null, 1));
  check('finished chunk advances to next WAV',
    autoNext.mode === 'wav' && autoNext.src.endsWith(autoNext.toWav) &&
    autoNext.toWav !== autoNext.fromWav);
  check('next chunk is playing', autoNext.playing);
  check('next chunk highlighted', autoNext.active === 1, `${autoNext.active} highlighted`);
  check(
    'wall clock tracks next chunk',
    autoNext.wall >= autoNext.nextStart - 0.1 && autoNext.wall <= autoNext.nextEnd + 0.1,
    `wall ${autoNext.wall} in [${autoNext.nextStart}, ${autoNext.nextEnd}]`
  );
} else {
  check('next WAV pair available for auto-advance', false, JSON.stringify(autoNext));
}

// Leaving WAV mode (LIVE) restores the full recording-window timeline.
const backLive = JSON.parse(await evalJs(`(() => {
  btnLive.click();
  return JSON.stringify({
    mode: playMode,
    left: tlLeft.textContent,
    right: tlRight.textContent,
    expectedLeft: win.segments.length ? clock(win.segments[0].start) : clock(win.from),
  });
})()`));
check(
  'LIVE restores full recording timeline',
  backLive.mode === 'live' && backLive.right === 'сега' &&
    backLive.left === backLive.expectedLeft,
  `${backLive.left}–${backLive.right} (${backLive.mode})`
);

console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
killChrome();
process.exit(fail ? 1 : 0);
