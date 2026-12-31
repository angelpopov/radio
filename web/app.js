// Web UI for the time-shifted radio server.
//
// Playback: hls.js over the server-generated sliding playlist. The playlist
// carries #EXT-X-PROGRAM-DATE-TIME per segment, so the media timeline is
// anchored to wall-clock time and seeking inside the recorded hour is just
// setting audio.currentTime to epoch seconds.
//
// Timeline: built from /api/stations/:id/segments (wall-clock segment bounds).
// Drag it to seek; the LIVE button jumps back to the live edge.

const $ = (sel) => document.querySelector(sel);

const audio = $('#audio');
const chunkAudio = $('#chunk-audio');
const btnPlay = $('#btn-play');
const btnLive = $('#btn-live');
const iconPlay = $('#icon-play');
const iconPause = $('#icon-pause');
const timeline = $('#timeline');
const tlTicks = $('#tl-ticks');
const tlFill = $('#tl-fill');
const tlHandle = $('#tl-handle');
const tlCursor = $('#tl-cursor');
const tlCursorTime = $('#tl-cursor-time');
const tlLeft = $('#tl-left');
const tlRight = $('#tl-right');
const tlLabels = $('#tl-labels');
const chunksWrap = $('#chunks-wrap');
const chunksBody = $('#chunks-body');
const volume = $('#volume');

let hls = null;
let playMode = 'live'; // 'live' (hls.js DVR) | 'wav' (sealed chunk)
let wavChunk = null; // {start, end, wav} currently in chunkAudio
let selectedId = null;
let stationsCache = [];
let win = { from: 0, to: 0, liveAt: 0, segments: [] }; // epoch seconds
let labelsCache = []; // [{seq, start, end, kind}] epoch seconds
let chunksCache = []; // [{start, end, kind, text?}] in wall-clock order — server
// chunks when the chunk builder has produced any, else the client-side
// groupChunks(labelsCache) fallback
let serverChunks = []; // raw /api/stations/:id/chunks payload cache
let chunkRows = []; // [{tr, start, end}] parallel to chunksCache
// Chunk starts whose transcript row is expanded — renderChunks rebuilds the
// table every label poll, so the open state lives here, not in the DOM.
const expandedChunks = new Set();
let activeChunkIdx = -1;
let activeRow = null;
let lastScrolledKey = null;
let dragging = false;
let pollStationsTimer = null;
let pollSegmentsTimer = null;
let pollLabelsTimer = null;

// wall-clock (epoch s) that corresponds to media time 0 in the hls.js
// timeline; derived from the first fragment's program date time. Last-resort
// fallback — wallTimeAt() prefers the seek anchor below, then the fragment
// list, because PDT jumps between recording eras make per-fragment anchors
// disagree with the first fragment's.
let wallAnchor = 0;

// Media↔wall correspondence ({ct, wall}) established at the last seek or
// live jump. hls.js renumbers fragments on level updates — the whole DVR
// window can slide under a stationary playhead — which corrupts per-fragment
// PDT lookups made later; propagating from a known correspondence is exact
// while the playhead plays at 1×, so wallTimeAt() prefers it.
let wallOrigin = null;

// Autoplay-policy-safe play(). hls.js's MANIFEST_PARSED (deep link / reload
// with ?station=…) calls play() with no user gesture, which Chrome rejects
// with NotAllowedError; a bare .catch(() => {}) swallowed it and left the
// element paused forever. On that rejection, arm a one-shot retry for the
// next click/key anywhere on the page.
function tryPlay(el) {
  const p = el.play();
  if (p && p.catch) {
    p.then(undefined, (e) => {
      if (!e || e.name !== 'NotAllowedError') return;
      const retry = () => {
        document.removeEventListener('click', retry);
        document.removeEventListener('keydown', retry);
        el.removeEventListener('play', disarm);
        el.play().catch(() => {});
      };
      const disarm = () => {
        document.removeEventListener('click', retry);
        document.removeEventListener('keydown', retry);
      };
      document.addEventListener('click', retry);
      document.addEventListener('keydown', retry);
      el.addEventListener('play', disarm);
    });
  }
  return p;
}

// ---------------------------------------------------------------- formatting --

const clock = (epochSec) =>
  new Date(epochSec * 1000).toLocaleTimeString('bg-BG', {
    hour: '2-digit',
    minute: '2-digit',
  });

const clockSec = (epochSec) =>
  new Date(epochSec * 1000).toLocaleTimeString('bg-BG', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

const durLabel = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}ч ${m}м` : `${m}м`;
};

const durClock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  return `${h ? h + ':' : ''}${mm}:${String(sec).padStart(2, '0')}`;
};

const downloadName = (chunk) => {
  const d = new Date(chunk.start * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${selectedId}_${stamp}.wav`;
};

// ------------------------------------------------------------------ stations --

async function loadStations() {
  try {
    const res = await fetch('/api/stations');
    stationsCache = await res.json();
  } catch {
    return;
  }
  renderStationList();
  updateNowPlaying();
}

function renderStationList() {
  const ul = $('#station-list');
  ul.innerHTML = '';
  for (const st of stationsCache) {
    const li = document.createElement('li');
    li.className = 'station' + (st.id === selectedId ? ' selected' : '');
    const pct = Math.min(100, (st.recordedSec / st.retentionSec) * 100);
    const dot = document.createElement('span');
    dot.className = `dot ${st.state}`;
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = st.label;
    const mins = document.createElement('span');
    mins.className = 'mins';
    mins.textContent = durLabel(st.recordedSec);
    const fill = document.createElement('span');
    fill.className = 'fill';
    const inner = document.createElement('span');
    inner.style.width = pct + '%';
    fill.appendChild(inner);
    li.append(dot, label, mins, fill);
    li.addEventListener('click', () => select(st.id));
    ul.appendChild(li);
  }
}

function updateNowPlaying() {
  const st = stationsCache.find((s) => s.id === selectedId);
  const dot = $('#np-dot');
  const status = $('#np-status');
  const err = $('#np-error');
  if (!st) {
    dot.className = 'dot';
    status.textContent = '';
    err.textContent = '';
    return;
  }
  dot.className = `dot ${st.state}`;
  const stateLabel = {
    recording: 'записва',
    restarting: 'пренасочване…',
    starting: 'стартиране…',
    stopped: 'спряна',
  }[st.state] ?? st.state;
  status.textContent = `${stateLabel} · записани ${durLabel(st.recordedSec)} от ${durLabel(st.retentionSec)}`;
  err.textContent = st.state !== 'recording' && st.lastError ? st.lastError : '';
}

function setStage(msg) {
  $('#stage-msg').textContent = msg || '';
}

// ----------------------------------------------------------------- segments --

async function loadSegments() {
  if (!selectedId) return;
  try {
    const res = await fetch(`/api/stations/${selectedId}/segments`);
    const data = await res.json();
    if (data.segments) {
      win = data;
      drawTimeline();
    }
  } catch {
    /* transient */
  }
}

// --------------------------------------------------------------- labels ----

const KIND_BG = { speech: 'реч', music: 'музика', other: 'друго' };

async function loadLabels() {
  if (!selectedId) return;
  try {
    const [labelsRes, chunksRes] = await Promise.all([
      fetch(`/api/stations/${selectedId}/labels`),
      fetch(`/api/stations/${selectedId}/chunks`),
    ]);
    const data = await labelsRes.json();
    labelsCache = data.labels ?? [];
    // Server chunks win when the chunk builder has produced any; otherwise the
    // table falls back to the client-side groupChunks() merge (same rules as
    // the script, minus the 30 s absorption) so a fresh/never-built buffer
    // still shows rows instead of an empty panel.
    try {
      const cdata = await chunksRes.json();
      serverChunks = cdata.chunks ?? [];
    } catch {
      serverChunks = [];
    }
    drawLabels();
    renderChunks();
  } catch {
    /* transient */
  }
}

// Merge consecutive same-kind labels into content chunks. Boundary jitter
// between segments (and the ~1 s overlaps after a clock step) is under 1.5 s;
// a kind flip starts a new chunk. No gap check between same-kind labels:
// across a recorder restart the two eras' bounds are anchored independently
// (per-run mtime + NTP drift), so the wall-clock hole between them is
// downtime noise, not a content boundary — same kind either side sticks.
// Same rule as the chunk builder's mergeSameKind pass.
function groupChunks(labels) {
  const chunks = [];
  for (const l of labels) {
    const last = chunks[chunks.length - 1];
    if (last && last.kind === l.kind) {
      last.end = Math.max(last.end, l.end);
    } else {
      chunks.push({ start: l.start, end: l.end, kind: l.kind });
    }
  }
  return chunks;
}

// Transcript snippet for the row + tooltip. The server already slims each
// chunk to {start, end, kind, text?} — text is a ≤100-char excerpt; the
// per-segment arrays (seqs/kinds/scores) and the full transcript stay on
// disk. null when the chunk has none yet (unstable, unspeech, or still
// queued for TinyASR) — e.g. on the client-side fallback path.
function textExcerpt(c) {
  if (typeof c.text !== 'string') return null;
  const t = c.text.trim();
  return t || null;
}

function renderChunks() {
  const scrollTop = chunksWrap.scrollTop;
  chunksBody.innerHTML = '';
  const chunks = serverChunks.length
    ? serverChunks
    : win.segments.length
      ? groupChunks(labelsCache)
      : [];
  chunksCache = chunks;
  chunkRows = [];
  activeChunkIdx = -1;
  activeRow = null;
  chunksWrap.hidden = chunks.length === 0;
  let maxDur = 0;
  for (const c of chunks) maxDur = Math.max(maxDur, c.end - c.start);
  maxDur = maxDur || 1;
  for (const c of chunks) {
    const tr = document.createElement('tr');
    tr.tabIndex = 0;
    // Tooltip: the clipped transcript when the chunk has one (the full text
    // never reaches the browser), else the seek hint.
    const excerpt = textExcerpt(c);
    tr.title = excerpt ?? `Пусни от ${clockSec(c.start)}`;
    const start = document.createElement('td');
    start.textContent = clockSec(c.start);
    const end = document.createElement('td');
    end.textContent = clockSec(c.end);
    const kind = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'kind-badge ' + c.kind;
    badge.textContent = KIND_BG[c.kind] ?? c.kind;
    kind.appendChild(badge);
    const dur = document.createElement('td');
    dur.className = 'dur';
    const durCell = document.createElement('div');
    durCell.className = 'dur-cell';
    const durText = document.createElement('span');
    durText.className = 'dur-text';
    const d = c.end - c.start;
    durText.textContent = durClock(d);
    const bar = document.createElement('span');
    bar.className = 'dur-bar';
    const barFill = document.createElement('i');
    barFill.className = c.kind;
    barFill.style.width = ((d / maxDur) * 100).toFixed(1) + '%';
    bar.appendChild(barFill);
    durCell.append(durText, bar);
    dur.appendChild(durCell);
    const dl = document.createElement('td');
    dl.className = 'dl';
    if (c.wav) {
      const a = document.createElement('a');
      a.className = 'chunk-download';
      a.href = c.wav;
      a.download = downloadName(c);
      a.title = 'Изтегли WAV';
      a.setAttribute('aria-label', `Изтегли WAV ${clockSec(c.start)}–${clockSec(c.end)}`);
      a.textContent = '⬇';
      a.addEventListener('click', (e) => e.stopPropagation());
      a.addEventListener('keydown', (e) => e.stopPropagation());
      dl.appendChild(a);
    }
    tr.append(start, end, kind, dur, dl);
    const play = () => playChunk(c);
    tr.addEventListener('click', play);
    tr.addEventListener('keydown', (e) => {
      if (e.target !== tr) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        play();
      }
    });
    chunkRows.push({ tr, start: c.start, end: c.end });
    chunksBody.appendChild(tr);
    // BgGPT analysis row: title + summary under the chunk when available.
    if (typeof c.title === 'string' || typeof c.summary === 'string') {
      const ta = document.createElement('tr');
      ta.className = 'chunk-analysis';
      ta.title = 'Покажи/скрий обобщението';
      const td = document.createElement('td');
      td.colSpan = 5;
      const wrap = document.createElement('div');
      wrap.className = 'analysis-box';
      if (typeof c.title === 'string' && c.title.trim()) {
        const h = document.createElement('div');
        h.className = 'analysis-title';
        h.textContent = c.title.trim();
        wrap.appendChild(h);
      }
      if (typeof c.summary === 'string' && c.summary.trim()) {
        const p = document.createElement('div');
        p.className = 'analysis-summary';
        p.textContent = c.summary.trim();
        wrap.appendChild(p);
      }
      td.appendChild(wrap);
      ta.appendChild(td);
      ta.addEventListener('click', () => {
        ta.classList.toggle('open');
        if (ta.classList.contains('open')) expandedChunks.add(c.start);
        else expandedChunks.delete(c.start);
      });
      chunksBody.appendChild(ta);
    }
    if (excerpt) {
      // Transcript row under the chunk: two lines clamped, click expands.
      // Not part of chunkRows — the playhead highlight tracks base rows only.
      const tx = document.createElement('tr');
      tx.className = 'chunk-transcript';
      if (expandedChunks.has(c.start)) tx.classList.add('open');
      tx.title = 'Покажи/скрий текста';
      const td = document.createElement('td');
      td.colSpan = 5;
      const div = document.createElement('div');
      div.className = 'transcript-text';
      div.textContent = c.text;
      td.appendChild(div);
      tx.appendChild(td);
      tx.addEventListener('click', () => {
        tx.classList.toggle('open');
        if (tx.classList.contains('open')) expandedChunks.add(c.start);
        else expandedChunks.delete(c.start);
      });
      chunksBody.appendChild(tx);
    }
  }
  chunksWrap.scrollTop = scrollTop;
  updateActiveChunk();
}

// Index of the chunk covering wall-clock t (chunks are sorted, disjoint).
function findChunkIndex(t) {
  let lo = 0;
  let hi = chunksCache.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = chunksCache[mid];
    if (t < c.start) hi = mid - 1;
    else if (t >= c.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

// Highlight the chunk under the playhead while audio is playing. Only touches
// the DOM when the active chunk changes; the row is scrolled into view once
// per chunk (not on every 5 s label poll re-render).
function updateActiveChunk() {
  let idx = -1;
  const player = activePlayer();
  if (selectedId && chunksCache.length && !player.paused && !player.ended) {
    const t = currentWallTime();
    idx = findChunkIndex(t);
    if (idx < 0) {
      // Labels lag the live edge (segment settle + classifier + 5 s poll);
      // while playing in that unlabeled tail near live, keep the last known
      // chunk highlighted instead of blinking the marker off.
      const last = chunksCache[chunksCache.length - 1];
      if (t >= last.end && win.segments.length && win.to - t <= 60) {
        idx = chunksCache.length - 1;
      }
    }
  }
  if (idx === activeChunkIdx) return;
  if (activeRow) activeRow.classList.remove('playing');
  activeChunkIdx = idx;
  activeRow = idx >= 0 ? chunkRows[idx].tr : null;
  if (!activeRow) {
    lastScrolledKey = null;
    return;
  }
  activeRow.classList.add('playing');
  const key = chunkRows[idx].start;
  if (key !== lastScrolledKey) {
    lastScrolledKey = key;
    if (!chunksWrap.matches(':hover')) {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }
}

function activePlayer() {
  return playMode === 'wav' ? chunkAudio : audio;
}

function syncPlayIcon() {
  const player = activePlayer();
  const playing = !player.paused && !player.ended;
  iconPlay.style.display = playing ? 'none' : '';
  iconPause.style.display = playing ? '' : 'none';
}

// Stop WAV playback and return to the HLS/DVR mode. Returns true if it was
// actually in WAV mode.
function leaveWavMode() {
  if (playMode !== 'wav') return false;
  chunkAudio.pause();
  playMode = 'live';
  wavChunk = null;
  drawTimeline();
  drawLabels();
  return true;
}

function resetWavAudio() {
  chunkAudio.pause();
  chunkAudio.removeAttribute('src');
  chunkAudio.load();
  playMode = 'live';
  wavChunk = null;
  syncPlayIcon();
}

// A finished sealed chunk rolls into the next row of the chunk table: another
// WAV starts straight away; an active row hands off to the HLS/DVR timeline.
function advanceFromChunkAudio() {
  if (playMode !== 'wav' || !wavChunk) return false;
  const idx = chunksCache.findIndex(
    (c) => c.wav === wavChunk.wav && c.start === wavChunk.start
  );
  const next = idx >= 0 ? chunksCache[idx + 1] : null;
  if (!next) return false;
  if (!next.wav && !win.segments.length) return false;
  playChunk(next);
  return true;
}

function playChunk(chunk) {
  if (!selectedId) return;
  if (chunk.wav) {
    // Sealed chunk: the WAV replaced the source segments, so play it from
    // the dedicated element while keeping the HLS instance intact.
    playMode = 'wav';
    wavChunk = { start: chunk.start, end: chunk.end, kind: chunk.kind, wav: chunk.wav };
    audio.pause();
    const url = new URL(chunk.wav, location.href).href;
    if (chunkAudio.src !== url) {
      chunkAudio.src = chunk.wav;
      chunkAudio.load();
    } else {
      try {
        chunkAudio.currentTime = 0;
      } catch {
        /* metadata not loaded yet */
      }
    }
    tryPlay(chunkAudio);
    drawTimeline();
    drawLabels();
    updateHandle();
    updateActiveChunk();
    syncPlayIcon();
    return;
  }
  leaveWavMode();
  if (!win.segments.length) return;
  seekTo(chunk.start);
  tryPlay(audio);
  updateHandle();
}

function drawLabels() {
  tlLabels.innerHTML = '';
  if (playMode === 'wav' && wavChunk) {
    // Timeline is scoped to the playing chunk: one band for its kind.
    const div = document.createElement('div');
    div.className = 'band ' + wavChunk.kind;
    div.style.left = '0%';
    div.style.width = '100%';
    div.title = `${clock(wavChunk.start)}–${clock(wavChunk.end)} · ${KIND_BG[wavChunk.kind] ?? wavChunk.kind}`;
    tlLabels.appendChild(div);
    return;
  }
  if (!labelsCache.length || !win.segments.length) return;
  const runs = groupChunks(labelsCache);
  for (const r of runs) {
    const a = Math.max(r.start, win.from);
    const b = Math.min(r.end, win.to);
    if (b <= a) continue;
    const div = document.createElement('div');
    div.className = 'band ' + r.kind;
    div.style.left = posOf(a) * 100 + '%';
    div.style.width = Math.max(0.05, (posOf(b) - posOf(a)) * 100) + '%';
    div.title = `${clock(a)}–${clock(b)} · ${KIND_BG[r.kind] ?? r.kind}`;
    tlLabels.appendChild(div);
  }
}

// -------------------------------------------------------------- timeline ----

// The timeline covers the full retained recording window during live/DVR
// playback, or the currently playing sealed chunk's [start, end] span in WAV
// mode so the slider tracks and scrubs that chunk.
function timelineBounds() {
  if (playMode === 'wav' && wavChunk) {
    return { from: wavChunk.start, to: wavChunk.end };
  }
  return { from: win.from, to: win.to };
}

function posOf(t) {
  const { from, to } = timelineBounds();
  return to > from ? (t - from) / (to - from) : 0;
}

function timeOfPos(frac) {
  const { from, to } = timelineBounds();
  return from + frac * (to - from);
}

function drawTimeline() {
  const inWav = playMode === 'wav' && wavChunk;
  if (!inWav && !win.segments.length) {
    tlTicks.innerHTML = '';
    tlLeft.textContent = clock(win.from);
    tlRight.textContent = clock(win.to);
    updateHandle();
    return;
  }
  tlTicks.innerHTML = '';
  if (inWav) {
    // Quarter marks; the bar is the chunk's own duration, so minute ticks
    // from the recording window don't apply.
    for (const pct of [25, 50, 75]) {
      const tick = document.createElement('div');
      tick.className = 'tick';
      tick.style.left = pct + '%';
      tlTicks.appendChild(tick);
    }
    tlLeft.textContent = clockSec(wavChunk.start);
    tlRight.textContent = clockSec(wavChunk.end);
    updateHandle();
    return;
  }
  // ticks every 10 minutes
  const step = 600;
  let t = Math.ceil(win.from / step) * step;
  while (t <= win.to) {
    const tick = document.createElement('div');
    tick.className = 'tick';
    tick.style.left = posOf(t) * 100 + '%';
    const span = document.createElement('span');
    span.textContent = clock(t);
    tick.appendChild(span);
    tlTicks.appendChild(tick);
    t += step;
  }
  tlLeft.textContent = clock(win.segments[0].start);
  tlRight.textContent = 'сега';
  updateHandle();
}

// wall-clock (epoch s) of a media-timeline position resolved from the
// fragment list: the PDT of the fragment containing the position (after a
// DVR seek, or across a PDT discontinuity between recording eras, the first
// fragment's anchor can be minutes off the one that matters), or — when the
// position sits outside the list (hls.js slid the window under the playhead,
// or it sits in a hole between fragments) — extrapolated from the closest
// fragment below.
function wallAtMedia(ct) {
  if (ct > 1e9) return ct; // epoch-anchored timeline
  const frags = currentDetails()?.fragments ?? [];
  for (const f of frags) {
    if (
      Number.isFinite(f.programDateTime) &&
      ct >= f.start &&
      ct < f.start + f.duration
    ) {
      return f.programDateTime / 1000 + (ct - f.start);
    }
  }
  let best = null;
  for (const f of frags) {
    if (
      Number.isFinite(f.programDateTime) &&
      f.start + f.duration <= ct &&
      (best === null || f.start > best.start)
    ) {
      best = f;
    }
  }
  if (best) {
    return best.programDateTime / 1000 + (ct - (best.start + best.duration));
  }
  return wallAnchor + ct;
}

// wall-clock (epoch s) corresponding to a media-timeline position. Prefers
// the seek anchor (exact under 1× playback, immune to fragment renumbering);
// falls back to the fragment list before the first seek.
function wallTimeAt(ct) {
  if (ct > 1e9) return ct;
  if (wallOrigin) return wallOrigin.wall + (ct - wallOrigin.ct);
  return wallAtMedia(ct);
}

function setWallOrigin(ct) {
  wallOrigin = { ct, wall: wallAtMedia(ct) };
}

function currentWallTime() {
  if (playMode === 'wav' && wavChunk) {
    const ct = Number.isFinite(chunkAudio.currentTime) ? chunkAudio.currentTime : 0;
    return Math.max(wavChunk.start, Math.min(wavChunk.end, wavChunk.start + ct));
  }
  return wallTimeAt(audio.currentTime);
}

function wavPlaybackFrac() {
  const dur = chunkAudio.duration;
  if (Number.isFinite(dur) && dur > 0 && Number.isFinite(chunkAudio.currentTime)) {
    return Math.max(0, Math.min(1, chunkAudio.currentTime / dur));
  }
  return Math.max(0, Math.min(1, posOf(currentWallTime())));
}

function updateHandle() {
  const inWav = playMode === 'wav' && wavChunk;
  if (!inWav && !win.segments.length) {
    btnLive.classList.remove('at-live');
    return;
  }
  const t = dragging && dragT != null ? dragT : currentWallTime();
  const frac = dragging && dragT != null
    ? Math.max(0, Math.min(1, posOf(dragT)))
    : inWav
      ? wavPlaybackFrac()
      : Math.max(0, Math.min(1, posOf(t)));
  tlHandle.style.left = frac * 100 + '%';
  tlFill.style.width = frac * 100 + '%';
  tlCursorTime.textContent = clockSec(t);

  // LIVE button state — anchored to the server's live edge (win.to), not
  // hls.js internals: liveSyncPosition can read stale right after a seek.
  // 30 s mirrors hls.js's own "yank back to live" threshold.
  btnLive.classList.toggle(
    'at-live',
    playMode === 'live' && win.segments.length > 0 && win.to - currentWallTime() < 30
  );
}

function currentDetails() {
  return (
    hls?.levels?.[hls.currentLevel]?.details ?? hls?.levels?.[0]?.details ?? null
  );
}


let lastCt = 0;

function rafLoop() {
  // WAV mode drives the wall clock from chunkAudio; don't feed that time into
  // the HLS seek anchor.
  if (playMode !== 'wav') {
    const ct = audio.currentTime;
    // hls.js can yank the playhead elsewhere mid-watch (synchronizeToLiveEdge,
    // buffer starvation, media recovery). seekTo/goLive re-anchor on their
    // own; any other jump means the playhead moved somewhere wallOrigin
    // doesn't know about — re-anchor from the fragment list.
    if (wallOrigin && Math.abs(ct - lastCt) > 2.5) setWallOrigin(ct);
    lastCt = ct;
  }
  updateHandle();
  updateActiveChunk();
  requestAnimationFrame(rafLoop);
}

// ------------------------------------------------------------------ seeking --

// wall-clock (epoch s) of media time 0, from the first fragment's PDT
function refreshWallAnchor() {
  // wallAnchor is the fallback for when the playhead sits outside the known
  // fragment list: anchor it to the first fragment's PDT so media time and
  // wall time line up at the head of the playlist.
  const frags = currentDetails()?.fragments;
  if (frags?.length && Number.isFinite(frags[0].programDateTime)) {
    wallAnchor = frags[0].programDateTime / 1000 - frags[0].start;
  }
}

function seekTo(t) {
  leaveWavMode();
  if (!selectedId || !win.segments.length) return;
  t = Math.max(win.from + 0.5, Math.min(win.to - 1, t));

  if (!hls) {
    // native HLS fallback: nothing smarter than the element itself
    audio.currentTime = t;
    return;
  }

  const v = audio;
  refreshWallAnchor();

  if (v.currentTime > 1e9) {
    // epoch-anchored timeline: seek directly
    v.currentTime = t;
    wallOrigin = { ct: t, wall: t };
    return;
  }

  // Media-timeline coordinate: find the fragment whose PDT window covers t,
  // then map to that fragment's media position.
  const frags = currentDetails()?.fragments ?? [];

  // Cap at the end of the last fragment hls.js knows about: the playlist can
  // lag win.to by ~10 s (refresh interval), and seeking past the last known
  // fragment stalls playback until the next refresh.
  const last = frags[frags.length - 1];
  if (last && Number.isFinite(last.programDateTime)) {
    t = Math.min(t, last.programDateTime / 1000 + last.duration - 1);
  }

  const frag = frags.find((f) => {
    if (!Number.isFinite(f.programDateTime)) return false;
    const ws = f.programDateTime / 1000;
    return t >= ws && t < ws + f.duration;
  });
  if (frag) {
    v.currentTime = frag.start + (t - frag.programDateTime / 1000);
    wallOrigin = { ct: v.currentTime, wall: t };
    return;
  }
  if (wallAnchor) {
    v.currentTime = Math.max(0, t - wallAnchor);
    wallOrigin = { ct: v.currentTime, wall: t };
  }
}

function goLive() {
  leaveWavMode();
  if (!win.segments.length) {
    hls?.startLoad();
    tryPlay(audio);
    return;
  }
  if (!hls) {
    tryPlay(audio);
    return;
  }
  // 14 s behind the server's edge: inside the DVR window, close enough for
  // the badge to read "at live", but with buffer ahead of the playhead.
  const target = Math.max(win.to - 14, win.from + 0.5);

  const lastEnd = () => {
    const frags = currentDetails()?.fragments ?? [];
    const last = frags[frags.length - 1];
    return last && Number.isFinite(last.programDateTime)
      ? last.programDateTime / 1000 + last.duration
      : null;
  };

  // Fast path: the target already has a full refresh cycle (~10 s) of known
  // buffer ahead of it — jump straight away.
  const le = lastEnd();
  if (le != null && target <= le - 15) {
    seekTo(target);
    tryPlay(audio);
    return;
  }

  // Otherwise hls.js's fragment list is too close to (or behind) the target:
  // seeking there would starve at the fragment boundary until the next
  // refresh. Force a fresh playlist load and jump as soon as it arrives.
  let tries = 0;
  const onLoaded = () => {
    const l = lastEnd();
    if ((l != null && target <= l) || ++tries >= 3) {
      hls.off(Hls.Events.LEVEL_UPDATED, onLoaded);
      seekTo(target);
    }
  };
  hls.on(Hls.Events.LEVEL_UPDATED, onLoaded);
  hls.stopLoad();
  hls.startLoad();
  tryPlay(audio);
}


// -------------------------------------------------------------------- drag --

let dragT = null;

function timelineAvailable() {
  return (playMode === 'wav' && wavChunk) || win.segments.length > 0;
}

function dragTimeFromEvent(e) {
  const rect = timeline.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  return timeOfPos(frac);
}

// Seek within the playing WAV; the slider is scoped to the chunk's [start,
// end] while in WAV mode, so map that fraction onto the audio's duration.
function seekWavToTime(t) {
  if (playMode !== 'wav' || !wavChunk) return;
  const frac = Math.max(0, Math.min(1, posOf(t)));
  const span = wavChunk.end - wavChunk.start;
  const dur = Number.isFinite(chunkAudio.duration) && chunkAudio.duration > 0
    ? chunkAudio.duration
    : span;
  try {
    chunkAudio.currentTime = frac * dur;
  } catch {
    /* metadata not loaded yet */
  }
}

timeline.addEventListener('pointerdown', (e) => {
  if (!timelineAvailable()) return;
  dragging = true;
  dragT = dragTimeFromEvent(e);
  try {
    timeline.setPointerCapture(e.pointerId);
  } catch {
    /* pointer already released */
  }
  tlCursor.style.display = '';
  tlCursor.style.left = posOf(dragT) * 100 + '%';
  updateHandle();
});

timeline.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  dragT = dragTimeFromEvent(e);
  tlCursor.style.left = posOf(dragT) * 100 + '%';
  updateHandle();
});

timeline.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  const t = dragTimeFromEvent(e);
  dragging = false;
  tlCursor.style.display = 'none';
  dragT = null;
  if (playMode === 'wav' && wavChunk) seekWavToTime(t);
  else seekTo(t);
  updateHandle();
});

timeline.addEventListener('pointercancel', () => {
  dragging = false;
  dragT = null;
  tlCursor.style.display = 'none';
});

// ---------------------------------------------------------------- selection --

async function select(id) {
  selectedId = id;
  history.replaceState(null, '', '/?station=' + encodeURIComponent(id));
  renderStationList();
  updateNowPlaying();
  const st = stationsCache.find((s) => s.id === id);
  $('#np-label').textContent = st ? st.label : id;
  btnPlay.disabled = false;

  if (hls) {
    hls.destroy();
    hls = null;
  }
  resetWavAudio();
  if (emptyPlaylistNudge) {
    clearInterval(emptyPlaylistNudge);
    emptyPlaylistNudge = null;
  }
  wallAnchor = 0;
  wallOrigin = null;
  win = { from: 0, to: 0, liveAt: 0, segments: [] };
  labelsCache = [];
  serverChunks = [];
  drawTimeline();
  drawLabels();
  renderChunks();

  await loadSegments();
  await loadLabels();

  if (!win.segments.length) {
    setStage(`няма запис още за „${st?.label ?? id}“ — чакаме първите сегменти…`);
  } else {
    setStage('');
  }

  if (!window.Hls || !Hls.isSupported()) {
    audio.src = `/hls/${id}/playlist.m3u8`;
    tryPlay(audio);
    return;
  }

  hls = new Hls({
    // Keep the steady-state gap to the server's live edge small enough that
    // the LIVE badge's 20 s threshold reads "at live" during normal playback
    // (playlist only contains settled segments, so a small cushion is safe).
    liveSyncDuration: 8,
    // Without this, hls.js snaps the playhead back to the live edge whenever
    // it falls more than liveMaxLatencyDurationCount * targetduration (30 s)
    // behind — which would undo every DVR seek. The LIVE button is the way
    // back to the edge. 14400 = retentionSec: the grace must span the whole
    // DVR grid, or every row older than 2 h gets yanked to the live edge
    // on click (synchronizeToLiveEdge, "too far from the end of live
    // sliding playlist").
    liveMaxLatencyDuration: 14400,
    backBufferLength: 600,
    manifestLoadingTimeOut: 10000,
  });
  hls.attachMedia(audio);
  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    hls.loadSource(`/hls/${id}/playlist.m3u8`);
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (win.segments.length) setStage('');
    if (playMode === 'live') tryPlay(audio);
  });
  hls.on(Hls.Events.LEVEL_UPDATED, () => {
    refreshWallAnchor();
    if (win.segments.length) setStage('');
  });
  hls.on(Hls.Events.ERROR, (_evt, data) => {
    if (!data.fatal) return;
    console.warn('[hls]', data.type, data.details);
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      hls.startLoad();
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      hls.recoverMediaError();
    }
  });

  // An empty playlist (station just started, no settled segments yet) can
  // leave hls.js with nothing to load — nudge it until fragments appear.
  emptyPlaylistNudge = setInterval(() => {
    if (!hls) return clearInterval(emptyPlaylistNudge);
    const frags = currentDetails()?.fragments;
    if (frags && frags.length > 0) {
      clearInterval(emptyPlaylistNudge);
      emptyPlaylistNudge = null;
      if (win.segments.length) setStage('');
    } else {
      hls.startLoad();
    }
  }, 5000);

  // once segments start arriving while we were empty, begin playback
  if (pollSegmentsTimer == null) startPolling();
}

let emptyPlaylistNudge = null;


// ------------------------------------------------------------------- events --

btnPlay.addEventListener('click', () => {
  const player = activePlayer();
  if (player.paused) tryPlay(player);
  else player.pause();
});

btnLive.addEventListener('click', goLive);

volume.addEventListener('input', () => {
  const v = parseFloat(volume.value);
  audio.volume = v;
  chunkAudio.volume = v;
});

for (const el of [audio, chunkAudio]) {
  el.addEventListener('play', () => {
    syncPlayIcon();
    updateActiveChunk();
  });
  el.addEventListener('pause', () => {
    syncPlayIcon();
    updateActiveChunk();
  });
  el.addEventListener('ended', () => {
    if (el === chunkAudio && advanceFromChunkAudio()) return;
    syncPlayIcon();
    updateActiveChunk();
  });
}

// ----------------------------------------------------------------- polling --

function startPolling() {
  pollStationsTimer = setInterval(loadStations, 5000);
  pollSegmentsTimer = setInterval(loadSegments, 5000);
  pollLabelsTimer = setInterval(loadLabels, 5000);
}

// -------------------------------------------------------------------- start --

async function init() {
  await loadStations();
  startPolling();
  rafLoop();

  // deep link: /?station=<id> auto-selects a station
  const param = new URLSearchParams(location.search).get('station');
  if (param && stationsCache.some((s) => s.id === param)) {
    select(param);
  }
}

init();
