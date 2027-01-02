// Time-shifted radio server.
//
// For every station in stations.json, a supervised ffmpeg process records the
// live stream into fixed-length MPEG-TS segments (copy, no transcoding).
// A reaper deletes segments older than the retention window (1 h by default).
// Each settled segment is classified speech/music/other by YAMNet (ONNX) and
// the label lands in a JSON sidecar next to the segment, so the UI can draw a
// content band under the timeline. An HTTP server exposes:
//   GET /api/stations                    - list + live status of every station
//   GET /api/stations/:id/segments       - the recorded window (for the timeline)
//   GET /api/stations/:id/labels         - speech/music bands (sidecar scan)
//   GET /hls/:id/playlist.m3u8           - sliding playlist over the window
//   GET /hls/:id/seg_NNNNNN.ts           - the segments themselves
//   /...                                 - the web UI
//
// Segment wall-clock boundaries are normalized per recording run: a segment
// ends when ffmpeg finished writing it, and a run's segments are laid out
// back-to-back at their nominal duration so NTP clock steps cannot punch
// holes into the timeline.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createSttQueue } from './lib/stt-queue.mjs';
import { createBggptQueue } from './lib/bggpt-queue.mjs';
import { CHUNK_JSON_RE } from './lib/chunks.mjs';
import {
  SEG_JSON,
  deleteSegmentFile,
  sidecarOf,
  listSegments,
  segmentBounds,
  settledInWindow,
} from './lib/segments.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const stations = JSON.parse(fs.readFileSync(path.join(ROOT, 'stations.json'), 'utf8'));

const PORT = config.port ?? 8787;
const RETENTION = config.retentionSec ?? 3600; // seconds
const SEGMENT = config.segmentSec ?? 10; // seconds
const BUFFER_DIR = path.join(ROOT, config.bufferDir ?? 'buffer');
const WEB_DIR = path.join(ROOT, config.webDir ?? 'web');
const SETTLE_MS = 2000; // segment untouched this long counts as complete
const REAPER_INTERVAL_MS = 15_000;

// Segment geometry knobs handed to lib/segments.mjs (see there for why the
// bounds are normalized rather than read off raw mtimes).
const BOUNDS = { segmentSec: SEGMENT, settleMs: SETTLE_MS };
const boundsOf = (segs, now) => segmentBounds(segs, { ...BOUNDS, now });
const settledOf = (bounds, now) =>
  settledInWindow(bounds, { ...BOUNDS, now, retentionSec: RETENTION });

// classifier tuning
const MODEL_DIR = path.join(ROOT, config.modelDir ?? 'models');
const LABEL_WORKERS = config.labelWorkers ?? 2;
const LABEL_RETRIES = 3;
const SR = 16000; // YAMNet sample rate
const YW = 16000; // 1 s input window
const YH = 7680; // 0.48 s hop between windows (YAMNet's native hop)
const MAX_WINDOWS = 1500; // ~6 min of audio per segment, then subsample

function log(rec, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${rec.station.label}: ${msg}`);
}

// ----------------------------------------------------------------- playlist --

function buildPlaylist(bounds, now) {
  const use = settledOf(bounds, now);
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  if (use.length > 0) {
    lines.push(`#EXT-X-TARGETDURATION:${SEGMENT}`);
    // MEDIA-SEQUENCE must track the window head. hls.js numbers fragments as
    // MS + index, and mergeDetails diffs old vs new fragments by SN — with a
    // frozen MS every slide re-keys the same SNs onto different URIs, which
    // raises a playlist parsing error per update (escalated to fatal by the
    // single-level error controller) and starves fragment scheduling.
    // Within an ffmpeg era disk seqs are contiguous, so MS advances by one
    // per slide; an era restart jumps it — the DISCONTINUITY tag covers the
    // timeline and the player recovers from the one mismatched slide.
    lines.push(`#EXT-X-MEDIA-SEQUENCE:${use[0].seq}`);
    let prev = null;
    for (const s of use) {
      // A seq jump means a new ffmpeg run: its stream timestamps restarted,
      // so tell the player not to reuse the previous era's timeline.
      if (prev && s.seq !== prev.seq + 1) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.start).toISOString()}`);
      lines.push(`#EXTINF:${s.dur.toFixed(3)},`);
      lines.push(s.name);
      prev = s;
    }
  }
  return lines.join('\n') + '\n';
}

// ----------------------------------------------------------------- recorder --

const recs = new Map(); // station id -> rec

function spawnFfmpeg(rec) {
  const { station } = rec;
  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    // HTTP(S) stream resilience: ffmpeg-level reconnect on top of the supervisor
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    // Bound blocking IO: without a read timeout a half-open connection (stream
    // server stops sending without closing the socket) leaves ffmpeg blocked
    // forever. The supervisor only restarts on process exit, so the station
    // silently stops producing segments while still looking "recording".
    // 15 s of silence turns into an IO error, which triggers reconnect/exit.
    '-rw_timeout', '15000000',
    '-i', station.url,
    '-c', 'copy',
    '-f', 'segment',
    '-segment_format', 'mpegts',
    '-segment_time', String(SEGMENT),
    // Do NOT pass -reset_timestamps 1: it makes every segment start at the
    // same PTS (1.4 s). hls.js then collapses newly appended fragments onto
    // the previous fragment's timeline on live playlist updates (MP3
    // stations in particular: startPTS stays identical -> duration 0,
    // bufferAppendNoProgress, playback stalls at the segment boundary).
    // Keep timestamps continuous across segments; recorder restarts get an
    // #EXT-X-DISCONTINUITY tag in buildPlaylist instead.
    // The segment muxer restarts numbering at 0 on every ffmpeg launch, which
    // would overwrite survivors of the previous run (and confuse the reaper /
    // label sidecars). Start from epoch-seconds mod 100k: always ahead of any
    // segment written in the last 100k s, tiny enough for playlists/UI.
    '-segment_start_number', String(Math.floor(Date.now() / 1000) % 100000),
    path.join(rec.dir, 'seg_%06d.ts'),
  ];

  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  rec.child = child;
  rec.state = 'recording';
  rec.startedAt = Date.now();
  log(rec, `started (pid ${child.pid})`);

  let tail = [];
  child.stderr.on('data', (d) => {
    for (const line of String(d).split('\n')) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 8) tail.shift();
      rec.lastError = tail[tail.length - 1];
      log(rec, line);
    }
  });
  child.on('error', (err) => {
    rec.lastError = `spawn: ${err.message}`;
    log(rec, `spawn error: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    if (rec.child !== child) return; // superseded by a manual restart
    rec.child = null;
    if (rec.stopWanted) {
      rec.state = 'stopped';
      log(rec, 'stopped');
      return;
    }
    const uptime = Date.now() - rec.startedAt;
    // A run longer than 2 min is considered healthy: reset the backoff.
    rec.backoff = uptime > 120_000 ? 1000 : Math.min(30_000, (rec.backoff || 1000) * 2);
    rec.state = 'restarting';
    log(rec, `exited (${signal ?? code}), restart in ${rec.backoff / 1000}s`);
    rec.restartTimer = setTimeout(() => spawnFfmpeg(rec), rec.backoff);
  });
}

function restartRecorder(rec) {
  clearTimeout(rec.restartTimer);
  if (rec.child) {
    rec.child.removeAllListeners('exit');
    rec.child.kill('SIGTERM');
    rec.child = null;
  }
  rec.stopWanted = false;
  spawnFfmpeg(rec);
}

async function initRecorder(station, delayMs) {
  const dir = path.join(BUFFER_DIR, station.id);
  await fsp.mkdir(dir, { recursive: true });
  const rec = {
    station,
    dir,
    child: null,
    restartTimer: null,
    state: 'starting',
    backoff: 1000,
    startedAt: 0,
    lastError: null,
    recordedSec: 0,
    stopWanted: false,
  };
  recs.set(station.id, rec);
  rec.restartTimer = setTimeout(() => spawnFfmpeg(rec), delayMs);
}

// ----------------------------------------------------------------- reaper --
// also feeds the classification queue and cleans sidecars

// Sealed chunks replace their source segments (which are deleted), so
// counting only the remaining seg_*.ts files makes recordedSec drop back to
// the current unsealed tail. Include chunk JSON spans in the retained
// recording span alongside settled source segments.
async function chunkSpan(chunksDir, fromMs) {
  let names;
  try {
    names = await fsp.readdir(chunksDir);
  } catch {
    return null;
  }
  let first = Infinity;
  let last = -Infinity;
  await Promise.all(
    names.map(async (name) => {
      if (!CHUNK_JSON_RE.test(name)) return;
      let obj;
      try {
        obj = JSON.parse(await fsp.readFile(path.join(chunksDir, name), 'utf8'));
      } catch {
        return; // mid-write or corrupt — picked up on the next pass
      }
      if (typeof obj.start !== 'number' || typeof obj.end !== 'number') return;
      const start = obj.start * 1000;
      const end = obj.end * 1000;
      if (!(end > start) || end <= fromMs) return;
      if (start < first) first = start;
      if (end > last) last = end;
    })
  );
  return first < last ? { start: first, end: last } : null;
}

async function reap(rec) {
  const now = Date.now();
  const { segs, labeled } = await listSegments(rec.dir);
  const cutoff = now - (RETENTION + 2 * SEGMENT) * 1000;
  for (const s of segs) {
    if (s.mtime < cutoff) {
      const side = sidecarOf(s.name);
      await deleteSegmentFile(path.join(rec.dir, s.name));
      await deleteSegmentFile(path.join(rec.dir, side));
    }
  }
  // recorded span = earliest retained settled segment or chunk start .. latest
  // settled segment or chunk end
  const settled = settledOf(boundsOf(segs, now), now);
  const chunks = await chunkSpan(path.join(rec.dir, 'chunks'), now - RETENTION * 1000);
  let first = settled.length > 0 ? settled[0].start : Infinity;
  let last = settled.length > 0 ? settled[settled.length - 1].end : -Infinity;
  if (chunks) {
    if (chunks.start < first) first = chunks.start;
    if (chunks.end > last) last = chunks.end;
  }
  rec.recordedSec =
    first < last ? Math.min(RETENTION, Math.max(0, (last - first) / 1000)) : 0;
  if (classifier) {
    for (const s of settled) enqueueSegment(rec, s, labeled);
  }
}

// ------------------------------------------------------------ classifier ---
//
// YAMNet (AudioSet CNN, 521 classes) via onnxruntime-node. Each 10 s segment
// is decoded to 16 kHz mono PCM and run through 1 s windows at 0.48 s hop;
// the per-class scores are averaged and folded into three groups.

// AudioSet class grouping: explicit speech names first, then music keywords,
// everything else (silence, noise, jingles, animals, …) is "other".
const SPEECH_RE =
  /^(Speech|Child speech|Conversation|Narration|Monologue|Speech synthesizer|Shout|Children shouting|Whispering|Hubbub, speech|Male speech|Female speech|Lecture|Speech\b)/;
const MUSIC_KW = [
  'music', 'musical', 'singing', 'song', 'rapping', 'hip hop', 'rock', 'metal',
  'punk', 'jazz', 'disco', 'funk', 'reggae', 'country', 'swing music', 'blues',
  'soul', 'folk', 'opera', 'classical', 'techno', 'trance', 'house music',
  'salsa', 'bluegrass', 'gospel', 'carnatic', 'bollywood', 'ambient', 'new-age',
  'electronica', 'dance music', 'a capella', 'beatbox', 'yodel', 'karaoke',
  'vocal', 'instrument', 'guitar', 'piano', 'drum', 'trumpet', 'saxophone',
  'violin', 'cello', 'flute', 'organ', 'accordion', 'harp', 'banjo', 'ukulele',
  'sitar', 'tuba', 'trombone', 'clarinet', 'harmonica', 'vibraphone',
  'bagpipes', 'xylophone', 'marimba', 'bowed string', 'plucked string', 'brass',
  'wind instrument', 'keyboard (musical)', 'synthesizer', 'chorus',
];
const MUSIC_NOT = /vocalization|bird song|bird call/;

function buildGroups(names) {
  const speech = [];
  const music = [];
  const other = [];
  names.forEach((name, i) => {
    if (name == null) other.push(i);
    else if (SPEECH_RE.test(name)) speech.push(i);
    else if (!MUSIC_NOT.test(name) && MUSIC_KW.some((k) => name.toLowerCase().includes(k)))
      music.push(i);
    else other.push(i);
  });
  return { speech, music, other };
}

let classifier = null; // { ort, session, groups, n }

async function initClassifier() {
  let mapText;
  try {
    mapText = await fsp.readFile(path.join(MODEL_DIR, 'yamnet_class_map.csv'), 'utf8');
  } catch {
    console.log('[classifier] disabled: class map missing (run ./fetch-model.sh)');
    return;
  }
  const names = [];
  for (const line of mapText.split('\n').slice(1)) {
    const t = line.trim();
    if (!t) continue;
    const m = /^(\d+),([^,]+),([\s\S]+)$/.exec(t);
    if (!m) continue;
    names[Number(m[1])] = m[3].replace(/^"|"$/g, '');
  }
  try {
    const ort = await import('onnxruntime-node');
    // One thread per session: the label loops already overlap ffmpeg decode
    // and inference, and ORT's default thread pool oversubscribes the CPU
    // (and spins while busy) on small hosts.
    const session = await ort.InferenceSession.create(path.join(MODEL_DIR, 'yamnet.onnx'), {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    classifier = { ort, session, groups: buildGroups(names), n: names.length };
    const g = classifier.groups;
    console.log(
      `[classifier] yamnet ready: ${g.speech.length} speech / ${g.music.length} music / ${g.other.length} other classes`
    );
  } catch (err) {
    console.log(`[classifier] disabled: ${err.message}`);
  }
}

// Decode a segment file to 16 kHz mono float PCM via ffmpeg.
function decodePcm(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', file,
       '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let total = 0;
    let errTail = '';
    const MAX = 96 * 1024 * 1024; // ~50 min of 16 kHz mono s16
    child.stdout.on('data', (d) => {
      if (total + d.length > MAX) {
        chunks.length = 0;
        chunks.push(d.subarray(0, Math.max(0, MAX - total)));
        total = MAX;
        child.kill('SIGKILL');
      } else {
        chunks.push(d);
        total += d.length;
      }
    });
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-500);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && code !== null) {
        return reject(new Error(`ffmpeg exited ${code}: ${errTail.trim()}`));
      }
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 2);
      const pcm = new Float32Array(n);
      for (let i = 0; i < n; i++) pcm[i] = buf.readInt16LE(i * 2) / 32768;
      resolve(pcm);
    });
  });
}

// Classify one segment file -> { kind, scores: [speech, music, other] }.
async function classifyFile(file) {
  const { ort, session, groups, n } = classifier;
  const pcm = await decodePcm(file);

  const offsets = [];
  for (let off = 0; off + YW <= pcm.length; off += YH) offsets.push(off);
  if (offsets.length === 0) offsets.push(0); // sub-second segment: zero-pad
  const stride = Math.max(1, Math.ceil(offsets.length / MAX_WINDOWS));

  const acc = new Float64Array(n);
  let wins = 0;
  for (let i = 0; i < offsets.length; i += stride) {
    const off = offsets[i];
    const win = new Float32Array(YW);
    win.set(pcm.subarray(off, Math.min(pcm.length, off + YW)));
    const out = await session.run({ waveform: new ort.Tensor('float32', win, [YW]) });
    const scores = out[session.outputNames[0]];
    const dims = scores.dims;
    const rows = dims.length > 1 ? dims[0] : 1;
    const per = dims.length > 1 ? dims[1] : dims[0];
    for (let w = 0; w < rows; w++) {
      for (let c = 0; c < per && c < n; c++) acc[c] += scores.data[w * per + c];
    }
    wins += rows;
  }

  const inv = 1 / Math.max(1, wins);
  let sp = 0;
  let mu = 0;
  let total = 0;
  for (let c = 0; c < n; c++) {
    acc[c] *= inv;
    total += acc[c];
  }
  for (const c of groups.speech) sp += acc[c];
  for (const c of groups.music) mu += acc[c];
  const ot = Math.max(0, total - sp - mu);

  const kind = sp >= mu && sp >= ot ? 'speech' : mu >= ot ? 'music' : 'other';
  return { kind, scores: [sp, mu, ot].map((v) => +v.toFixed(3)) };
}

// ---------------------------------------------------------- label pipeline --

const labelQueue = [];
const labelQueued = new Set();
const labelAttempts = new Map();

const queueKey = (rec, name) => `${rec.station.id}/${name}`;

function enqueueSegment(rec, seg, labeledSeqs) {
  if (labeledSeqs.has(seg.seq)) return;
  const key = queueKey(rec, seg.name);
  if (labelQueued.has(key)) return;
  labelQueued.add(key);
  labelQueue.push({ rec, seg });
}

async function labelLoop() {
  for (;;) {
    const item = labelQueue.shift();
    if (!item) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const { rec, seg } = item;
    const key = queueKey(rec, seg.name);
    labelQueued.delete(key);
    const tsPath = path.join(rec.dir, seg.name);
    try {
      await fsp.access(tsPath); // segment reaped while queued?
      const { kind, scores } = await classifyFile(tsPath);
      await fsp.writeFile(
        path.join(rec.dir, sidecarOf(seg.name)),
        JSON.stringify({ start: seg.start / 1000, end: seg.end / 1000, kind, scores })
      );
      labelAttempts.delete(key);
    } catch (err) {
      if (err.code === 'ENOENT') {
        labelAttempts.delete(key); // reaped — nothing to do
      } else {
        const n = (labelAttempts.get(key) ?? 0) + 1;
        if (n <= LABEL_RETRIES) {
          labelAttempts.set(key, n);
          labelQueued.add(key);
          labelQueue.push(item);
        } else {
          labelAttempts.delete(key);
          console.log(
            `[classifier] ${rec.station.label} ${seg.name}: failed after ${n} tries: ${err.message}`
          );
        }
      }
    }
  }
}

// Queue everything already on disk at startup (the timeline fills left to
// right; sidecars make restarts cheap — labeled segments are never re-run).
async function backfillLabels() {
  if (!classifier) return;
  const now = Date.now();
  let total = 0;
  for (const rec of recs.values()) {
    const { segs, labeled } = await listSegments(rec.dir);
    let n = 0;
    for (const s of settledOf(boundsOf(segs, now), now)) {
      enqueueSegment(rec, s, labeled);
      n++;
    }
    total += n;
    console.log(`[classifier] backfill ${rec.station.id}: ${segs.length} segs, ${n} queued`);
  }
  console.log(`[classifier] backfill done: ${total} segments queued`);
}

// --------------------------------------------------------------------- http --

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJSON(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, text, type, status = 200) {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function send404(res) {
  sendText(res, 'not found', 'text/plain; charset=utf-8', 404);
}

async function sendStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) return send404(res);
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return send404(res);
  }
  if (!st.isFile()) return send404(res);
  const type = MIME[path.extname(file)] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'content-length': st.size });
  fs.createReadStream(file).pipe(res);
}

function stationsStatus(now) {
  return stations.map((station) => {
    const rec = recs.get(station.id);
    return {
      id: station.id,
      label: station.label,
      url: station.url,
      state: rec?.state ?? 'stopped',
      pid: rec?.child?.pid ?? null,
      recordedSec: rec ? Math.round(rec.recordedSec) : 0,
      retentionSec: RETENTION,
      window: { from: (now - RETENTION * 1000) / 1000, to: now / 1000 },
      lastError: rec?.lastError ?? null,
    };
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const p = url.pathname;
  let m;

  // GET /api/stations
  if (p === '/api/stations') {
    return sendJSON(res, stationsStatus(Date.now()));
  }

  // GET /api/stations/:id/segments
  if ((m = /^\/api\/stations\/([^/]+)\/segments$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return sendJSON(res, { error: 'unknown station' }, 404);
    const now = Date.now();
    const { segs } = await listSegments(rec.dir);
    const bounds = settledOf(boundsOf(segs, now), now);
    return sendJSON(res, {
      id: rec.station.id,
      from: (now - RETENTION * 1000) / 1000,
      to: now / 1000,
      liveAt: now / 1000,
      segments: bounds.map((s) => ({
        seq: s.seq,
        url: `/hls/${rec.station.id}/${s.name}`,
        start: s.start / 1000,
        end: s.end / 1000,
      })),
    });
  }

  // GET /api/stations/:id/labels
  if ((m = /^\/api\/stations\/([^/]+)\/labels$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return sendJSON(res, { error: 'unknown station' }, 404);
    const now = Date.now();
    const from = now - RETENTION * 1000;
    const { segs } = await listSegments(rec.dir);
    const boundBySeq = new Map(
      boundsOf(segs, now).map((s) => [s.seq, s])
    );
    const labels = [];
    let entries = [];
    try {
      entries = await fsp.readdir(rec.dir);
    } catch {
      /* no buffer dir yet */
    }
    const sidecars = [];
    for (const name of entries) {
      const jm = SEG_JSON.exec(name);
      if (!jm) continue;
      const seq = Number(jm[1]);
      // Sidecar start/end are written when the segment is classified and can
      // be stale after later NTP re-anchoring; always serve the current
      // normalized bounds from the segment itself.
      const bound = boundBySeq.get(seq);
      if (!bound || bound.end < from) continue;
      sidecars.push({ name, seq, bound });
    }
    // Read in parallel for the same reason listSegments stats in parallel.
    const parsed = await Promise.all(
      sidecars.map(async ({ name, seq, bound }) => {
        let obj;
        try {
          obj = JSON.parse(await fsp.readFile(path.join(rec.dir, name), 'utf8'));
        } catch {
          return null; // mid-write or corrupt — skip until next poll
        }
        return {
          seq,
          start: bound.start / 1000,
          end: bound.end / 1000,
          kind: obj.kind === 'speech' || obj.kind === 'music' ? obj.kind : 'other',
        };
      })
    );
    for (const l of parsed) if (l) labels.push(l);
    labels.sort((a, b) => a.start - b.start);
    return sendJSON(res, {
      id: rec.station.id,
      from: from / 1000,
      to: now / 1000,
      labels,
    });
  }

  // GET /api/stations/:id/chunks
  // Serves the chunk files scripts/build-chunks.mjs writes into
  // buffer/<id>/chunks/. Stale at worst by one chunkSec pass; the file list
  // is small (tens of entries) so it is read per request, not cached.
  // Slimmed for the web client: the heavy per-segment arrays (seqs/kinds/
  // scores) and the full transcript stay on disk — the browser only needs
  // start/end/kind, the BgGPT title/summary (when analyzed), a 100-char text
  // excerpt and the sealed WAV URL.
  if ((m = /^\/api\/stations\/([^/]+)\/chunks$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return sendJSON(res, { error: 'unknown station' }, 404);
    const now = Date.now();
    let entries = [];
    try {
      entries = await fsp.readdir(path.join(rec.dir, 'chunks'));
    } catch {
      /* no chunks yet (script never ran / fresh buffer) */
    }
    const chunks = [];
    for (const name of entries) {
      if (!/^chunk_.*\.json$/.test(name)) continue;
      let c;
      try {
        c = JSON.parse(await fsp.readFile(path.join(rec.dir, 'chunks', name), 'utf8'));
      } catch {
        continue; // mid-write (the .tmp+rename dance makes this rare)
      }
      const slim = { start: c.start, end: c.end, kind: c.kind };
      if (typeof c.title === 'string' && c.title.trim()) slim.title = c.title.trim();
      if (typeof c.summary === 'string' && c.summary.trim()) slim.summary = c.summary.trim();
      if (typeof c.text === 'string' && c.text.trim()) {
        const t = c.text.replace(/\s+/g, ' ').trim();
        slim.text = t.length > 100 ? `${t.slice(0, 100)}…` : t;
      }
      if (typeof c.wav === 'string' && /^chunk_\d+(?:-\d+)?\.wav$/.test(c.wav)) {
        slim.wav = `/chunks/${encodeURIComponent(rec.station.id)}/${c.wav}`;
      }
      chunks.push(slim);
    }
    chunks.sort((a, b) => a.start - b.start);
    return sendJSON(res, {
      id: rec.station.id,
      from: (now - RETENTION * 1000) / 1000,
      to: now / 1000,
      chunks,
    });
  }

  // GET /hls/:id/playlist.m3u8
  if ((m = /^\/hls\/([^/]+)\/playlist\.m3u8$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return sendText(res, 'unknown station', 'text/plain', 404);
    const now = Date.now();
    const { segs } = await listSegments(rec.dir);
    const bounds = boundsOf(segs, now);
    return sendText(res, buildPlaylist(bounds, now), 'application/vnd.apple.mpegurl');
  }

  // GET /hls/:id/seg_NNNNNN.ts
  if ((m = /^\/hls\/([^/]+)\/(seg_\d+\.ts)$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return send404(res);
    const file = path.join(rec.dir, m[2]);
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      return send404(res);
    }
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'content-length': st.size,
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
    return;
  }

  // GET /chunks/:id/chunk_NNNNNN.wav — sealed chunk audio
  if ((m = /^\/chunks\/([^/]+)\/(chunk_\d+(?:-\d+)?\.wav)$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return send404(res);
    const file = path.join(rec.dir, 'chunks', m[2]);
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      return send404(res);
    }
    if (!st.isFile()) return send404(res);
    const headers = {
      'content-type': 'audio/wav',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range) {
      const rm = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let bad = !rm || (rm[1] === '' && rm[2] === '');
      if (!bad) {
        if (rm[1] === '') {
          const n = Number(rm[2]);
          if (!Number.isFinite(n) || n <= 0) bad = true;
          else {
            start = Math.max(0, st.size - n);
            end = st.size - 1;
          }
        } else {
          start = Number(rm[1]);
          end = rm[2] === '' ? st.size - 1 : Number(rm[2]);
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
            bad = true;
          } else {
            end = Math.min(end, st.size - 1);
          }
        }
      }
      if (bad) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['content-length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }

  // static web UI
  if (req.method === 'GET' || req.method === 'HEAD') return sendStatic(res, p);

  return send404(res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[http]', err);
    if (!res.headersSent) sendJSON(res, { error: String(err) }, 500);
    else res.end();
  });
});

// -------------------------------------------------------------------- start --

server.listen(PORT, () => {
  console.log(`radio player listening on http://localhost:${PORT}`);
  console.log(`retention ${RETENTION}s, segment ${SEGMENT}s, ${stations.length} stations`);
});

const reaperTimer = setInterval(() => {
  for (const rec of recs.values()) reap(rec).catch(() => {});
}, REAPER_INTERVAL_MS);

// ------------------------------------------------------------------- chunks --

// The chunk job is scripts/build-chunks.mjs, spawned once per station in
// stations.json order, sequentially, every CHUNK_INTERVAL_MS. Sequential
// because a pass without transcription is cheap (<1 s: sidecar reads + a few
// small writes) and one process at a time keeps the I/O off the reaper's
// back; a per-station child also means a corrupt sidecar flood fails one
// station, not the tick.
const CHUNK_SCRIPT = path.join(ROOT, 'scripts', 'build-chunks.mjs');
const CHUNK_INTERVAL_MS = (config.chunkSec ?? 30) * 1000;
// Headroom for WAV creation (wavMaxAudioSec per pass, one oversized chunk,
// 60 s in-pass guard). Transcription runs in the separate background queue.
const CHUNK_TIMEOUT_MS = 120_000; // a wedged child must not stall the chain

// Background transcription queue: scans sealed speech chunks without text
// across all stations, newest first, and runs a pool of TinyASR children.
// By default the pool matches the available CPUs (workers × threads).
const sttQueue = createSttQueue({
  root: ROOT,
  stations,
  bufferDir: BUFFER_DIR,
  retentionSec: RETENTION,
  threads: config.sttThreads ?? 1,
  workers: config.sttWorkers,
});

// Background BgGPT analysis queue: scans sealed speech chunks that have a
// transcript but no title/summary yet, newest first, one API request at a
// time (paced for the 20 req/min ceiling), and persists `title`/`summary`
// back into the chunk JSON.
const bggptQueue = createBggptQueue({
  root: ROOT,
  stations,
  bufferDir: BUFFER_DIR,
  retentionSec: RETENTION,
  apiKey: config.bggpt?.apiKey || process.env.BGGPT_API_KEY || '',
  model: config.bggpt?.model,
  baseUrl: config.bggpt?.baseUrl,
});

let chunkChild = null;
let chunkRunning = false;
let chunkStopped = false;

// Each chunk child gets its own process group so a timed-out/shutdown pass
// takes its ffmpeg descendants with it — killing only the node child would
// orphan a long WAV-build ffmpeg that keeps burning CPU.
function killChunkTree(child, sig) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    /* group already gone */
  }
  try {
    child.kill(sig);
  } catch {
    /* already gone */
  }
}

function runChunkStation(id) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHUNK_SCRIPT, '--station', id], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    chunkChild = child;
    let errTail = '';
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-500);
    });
    const finish = () => {
      clearTimeout(killTimer);
      if (chunkChild === child) chunkChild = null;
      resolve();
    };
    const killTimer = setTimeout(() => killChunkTree(child, 'SIGKILL'), CHUNK_TIMEOUT_MS);
    child.on('error', (err) => {
      console.log(`[chunks] ${id}: spawn: ${err.message}`);
      finish();
    });
    child.on('exit', (code, sig) => {
      if (code !== 0) {
        console.log(`[chunks] ${id}: exited ${sig ?? code}: ${errTail.trim()}`);
      }
      // Sweep any descendant that outlived the builder (e.g. ffmpeg killed
      // mid-WAV build).
      killChunkTree(child, 'SIGKILL');
      finish();
    });
  });
}

async function chunkJob() {
  if (chunkRunning || chunkStopped) return; // overran a tick — skip, don't queue
  chunkRunning = true;
  try {
    for (const station of stations) {
      if (chunkStopped) break;
      await runChunkStation(station.id);
      if (!chunkStopped) {
        sttQueue.kick();
        bggptQueue.kick();
      }
    }
  } finally {
    chunkRunning = false;
  }
}

const chunkTimer = setInterval(chunkJob, CHUNK_INTERVAL_MS);
sttQueue.kick(); // drain any pre-existing transcript backlog without waiting for the builder
bggptQueue.kick(); // …and any pre-existing analysis backlog
chunkJob(); // first pass at boot — don't make the user wait a full interval

// initRecorder promises resolve only after each mkdir (IO) completes — the
// classifier chain can win the microtask race against them, so backfill must
// wait for the recorders to register before scanning the buffer.
const recorderInits = stations.map((station, i) =>
  initRecorder(station, i * 400).catch((err) => console.error(`[init] ${station.id}:`, err))
);

initClassifier().then(async () => {
  for (let i = 0; i < LABEL_WORKERS; i++) labelLoop();
  await Promise.allSettled(recorderInits);
  await backfillLabels().catch((err) => console.error('[classifier] backfill:', err));
});

function shutdown() {
  console.log('shutting down...');
  clearInterval(reaperTimer);
  chunkStopped = true; // stop the chain before it spawns the next station
  clearInterval(chunkTimer);
  sttQueue.stop();
  bggptQueue.stop();
  if (chunkChild) killChunkTree(chunkChild, 'SIGTERM');
  for (const rec of recs.values()) {
    rec.stopWanted = true;
    clearTimeout(rec.restartTimer);
    if (rec.child) rec.child.kill('SIGTERM');
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
