// Time-shifted radio server.
//
// For every station in stations.json, a supervised ffmpeg process records the
// live stream into fixed-length MPEG-TS segments (copy, no transcoding).
// A reaper deletes segments older than the retention window (1 h by default).
// An HTTP server exposes:
//   GET /api/stations                    - list + live status of every station
//   GET /api/stations/:id/segments       - the recorded window (for the timeline)
//   GET /hls/:id/playlist.m3u8           - sliding playlist over the window
//   GET /hls/:id/seg_NNNNNN.ts           - the segments themselves
//   /...                                 - the web UI
//
// Segment wall-clock boundaries are derived from file mtimes: a segment ends
// when ffmpeg finished writing it, and starts where the previous one ended.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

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

const SEG_NAME = /^seg_(\d+)\.ts$/;

function log(rec, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${rec.station.label}: ${msg}`);
}

// ---------------------------------------------------------------- segments --

async function listSegments(rec) {
  let entries;
  try {
    entries = await fsp.readdir(rec.dir);
  } catch {
    return [];
  }
  const segs = [];
  for (const name of entries) {
    const m = SEG_NAME.exec(name);
    if (!m) continue;
    let st;
    try {
      st = await fsp.stat(path.join(rec.dir, name));
    } catch {
      continue; // vanished mid-scan
    }
    segs.push({ name, seq: Number(m[1]), size: st.size, mtime: st.mtimeMs });
  }
  segs.sort((a, b) => a.seq - b.seq);
  return segs;
}

// Wall-clock boundaries per segment. `end` = mtime (when ffmpeg closed it),
// `start` = mtime of the previous segment (segments are written back-to-back).
// A stream outage shows up as one long segment covering the gap, which keeps
// the playlist continuous.
function segmentBounds(segs) {
  return segs.map((s, i) => {
    const end = s.mtime;
    const start = i === 0 ? end - SEGMENT * 1000 : segs[i - 1].mtime;
    return { ...s, start, end, dur: Math.max(0.25, (end - start) / 1000) };
  });
}

function settledInWindow(bounds, now) {
  const from = now - RETENTION * 1000;
  return bounds.filter((s) => s.size > 0 && now - s.end >= SETTLE_MS && s.end > from);
}

// ----------------------------------------------------------------- playlist --

function buildPlaylist(bounds, now) {
  const use = settledInWindow(bounds, now);
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  if (use.length > 0) {
    const maxDur = Math.max(...use.map((s) => s.dur));
    lines.push(`#EXT-X-TARGETDURATION:${Math.ceil(maxDur)}`);
    lines.push(`#EXT-X-MEDIA-SEQUENCE:${use[0].seq}`);
    for (const s of use) {
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.start).toISOString()}`);
      lines.push(`#EXTINF:${s.dur.toFixed(3)},`);
      lines.push(s.name);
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
    '-i', station.url,
    '-c', 'copy',
    '-f', 'segment',
    '-segment_format', 'mpegts',
    '-segment_time', String(SEGMENT),
    '-reset_timestamps', '1',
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

// ------------------------------------------------- reaper + recorded span ---

async function reap(rec) {
  const now = Date.now();
  const segs = await listSegments(rec);
  const cutoff = now - (RETENTION + 2 * SEGMENT) * 1000;
  for (const s of segs) {
    if (s.mtime < cutoff) {
      await fsp.unlink(path.join(rec.dir, s.name)).catch(() => {});
    }
  }
  // recorded span = first settled segment start .. last settled segment end
  const settled = settledInWindow(segmentBounds(segs), now);
  rec.recordedSec =
    settled.length > 0
      ? Math.min(RETENTION, (settled[settled.length - 1].end - settled[0].start) / 1000)
      : 0;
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
    const bounds = settledInWindow(segmentBounds(await listSegments(rec)), now);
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

  // GET /hls/:id/playlist.m3u8
  if ((m = /^\/hls\/([^/]+)\/playlist\.m3u8$/.exec(p))) {
    const rec = recs.get(decodeURIComponent(m[1]));
    if (!rec) return sendText(res, 'unknown station', 'text/plain', 404);
    const bounds = segmentBounds(await listSegments(rec));
    return sendText(res, buildPlaylist(bounds, Date.now()), 'application/vnd.apple.mpegurl');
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

stations.forEach((station, i) => {
  initRecorder(station, i * 400).catch((err) => console.error(`[init] ${station.id}:`, err));
});

const reaperTimer = setInterval(() => {
  for (const rec of recs.values()) reap(rec).catch(() => {});
}, REAPER_INTERVAL_MS);

function shutdown() {
  console.log('shutting down...');
  clearInterval(reaperTimer);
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
