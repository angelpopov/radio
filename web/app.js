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
const volume = $('#volume');

let hls = null;
let selectedId = null;
let stationsCache = [];
let win = { from: 0, to: 0, liveAt: 0, segments: [] }; // epoch seconds
let labelsCache = []; // [{seq, start, end, kind}] epoch seconds
let dragging = false;
let pollStationsTimer = null;
let pollSegmentsTimer = null;
let pollLabelsTimer = null;

// wall-clock (epoch s) that corresponds to media time 0 in the hls.js
// timeline; derived from the first fragment's program date time. Fallback
// only — currentWallTime() prefers the fragment actually under the
// playhead, because PDT jumps between recording eras make per-fragment
// anchors disagree with the first fragment's.
let wallAnchor = 0;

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
    const res = await fetch(`/api/stations/${selectedId}/labels`);
    const data = await res.json();
    labelsCache = data.labels ?? [];
    drawLabels();
  } catch {
    /* transient */
  }
}

function drawLabels() {
  tlLabels.innerHTML = '';
  if (!labelsCache.length || !win.segments.length) return;
  // merge adjacent same-kind labels into runs before drawing
  const runs = [];
  for (const l of labelsCache) {
    const last = runs[runs.length - 1];
    if (last && last.kind === l.kind && Math.abs(last.end - l.start) < 0.5) {
      last.end = l.end;
    } else {
      runs.push({ ...l });
    }
  }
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

function posOf(t) {
  return (t - win.from) / (win.to - win.from);
}

function timeOfPos(frac) {
  return win.from + frac * (win.to - win.from);
}

function drawTimeline() {
  if (!win.segments.length) {
    tlTicks.innerHTML = '';
    tlLeft.textContent = clock(win.from);
    tlRight.textContent = clock(win.to);
    return;
  }
  // ticks every 10 minutes
  tlTicks.innerHTML = '';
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

// wall-clock (epoch s) of the fragment under the playhead, or null when the
// playhead sits outside the known fragment list (e.g. buffered ahead while
// level details still describe an older playlist).
function playheadAnchor() {
  const v = audio;
  const frags = currentDetails()?.fragments ?? [];
  for (const f of frags) {
    if (
      Number.isFinite(f.programDateTime) &&
      v.currentTime >= f.start &&
      v.currentTime < f.start + f.duration
    ) {
      return f.programDateTime / 1000 - f.start;
    }
  }
  return null;
}

function currentWallTime() {
  const v = audio;
  // Media-timeline coordinate: fragment.programDateTime anchors media time 0
  // to wall clock. (Epoch-anchored timelines report > 1e9.) Prefer the
  // fragment actually containing the playhead: after a DVR seek (or across a
  // PDT discontinuity between recording eras) the first fragment's anchor can
  // be minutes off the one that matters.
  if (v.currentTime > 1e9) return v.currentTime;
  const anchor = playheadAnchor();
  return (anchor ?? wallAnchor) + v.currentTime;
}

function updateHandle() {
  if (!win.segments.length) return;
  const t = dragging && dragT != null ? dragT : currentWallTime();
  const frac = Math.max(0, Math.min(1, posOf(t)));
  tlHandle.style.left = frac * 100 + '%';
  tlFill.style.width = frac * 100 + '%';
  tlCursorTime.textContent = clockSec(t);

  // LIVE button state — anchored to the server's live edge (win.to), not
  // hls.js internals: liveSyncPosition can read stale right after a seek.
  // 30 s mirrors hls.js's own "yank back to live" threshold.
  btnLive.classList.toggle(
    'at-live',
    win.segments.length > 0 && win.to - currentWallTime() < 30
  );
}

function currentDetails() {
  return (
    hls?.levels?.[hls.currentLevel]?.details ?? hls?.levels?.[0]?.details ?? null
  );
}


function rafLoop() {
  updateHandle();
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
    return;
  }
  if (wallAnchor) {
    v.currentTime = Math.max(0, t - wallAnchor);
  }
}

function goLive() {
  if (!win.segments.length) {
    hls?.startLoad();
    audio.play().catch(() => {});
    return;
  }
  if (!hls) {
    audio.play().catch(() => {});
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
    audio.play().catch(() => {});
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
  audio.play().catch(() => {});
}


// -------------------------------------------------------------------- drag --

let dragT = null;

function dragTimeFromEvent(e) {
  const rect = timeline.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  return timeOfPos(frac);
}

timeline.addEventListener('pointerdown', (e) => {
  if (!win.segments.length) return;
  dragging = true;
  dragT = dragTimeFromEvent(e);
  timeline.setPointerCapture(e.pointerId);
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
  dragging = false;
  tlCursor.style.display = 'none';
  const t = dragTimeFromEvent(e);
  dragT = null;
  seekTo(t);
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
  if (emptyPlaylistNudge) {
    clearInterval(emptyPlaylistNudge);
    emptyPlaylistNudge = null;
  }
  wallAnchor = 0;
  win = { from: 0, to: 0, liveAt: 0, segments: [] };
  labelsCache = [];
  drawTimeline();
  drawLabels();

  await loadSegments();
  await loadLabels();

  if (!win.segments.length) {
    setStage(`няма запис още за „${st?.label ?? id}“ — чакаме първите сегменти…`);
  } else {
    setStage('');
  }

  if (!window.Hls || !Hls.isSupported()) {
    audio.src = `/hls/${id}/playlist.m3u8`;
    audio.play().catch(() => {});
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
    // back to the edge.
    liveMaxLatencyDuration: 7200,
    backBufferLength: 600,
    manifestLoadingTimeOut: 10000,
  });
  hls.attachMedia(audio);
  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    hls.loadSource(`/hls/${id}/playlist.m3u8`);
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (win.segments.length) setStage('');
    audio.play().catch(() => {});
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
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
});

btnLive.addEventListener('click', goLive);

volume.addEventListener('input', () => {
  audio.volume = parseFloat(volume.value);
});

audio.addEventListener('play', () => {
  iconPlay.style.display = 'none';
  iconPause.style.display = '';
});
audio.addEventListener('pause', () => {
  iconPlay.style.display = '';
  iconPause.style.display = 'none';
});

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
