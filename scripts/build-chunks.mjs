#!/usr/bin/env node
// Chunk builder.
//
// Reads the classification sidecars (buffer/<id>/seg_NNNNNN.json) and folds
// consecutive same-kind segments into content chunks, one file per chunk:
//
//   buffer/<id>/chunks/chunk_<start>.json
//
//   { station, id, start, end, kind, duration,
//     seqs:  [24442, 24443, …],
//     kinds: ["speech", "speech", …],
//     scores: [[speech, music, other], …] }   // positional with seqs/kinds
//     text:  "…" }          // transcript — stable speech chunks only (TinyASR)
//
// Stable speech chunks are transcribed in-pass: a chunk whose seqs are
// unchanged from the previous pass has stopped growing; its segments are
// concatenated to a 16 kHz WAV with ffmpeg and run through `tinyasr
// transcribe`, and the text lands on the chunk JSON (carried across rewrites).
// See the stt section for the budget and robustness details.
//
// Bounds come from the segment files, not from the sidecars: a sidecar's
// start/end is stamped when the segment is classified and goes stale after an
// NTP re-anchor (neighbours drift up to ~9 s apart), so lib/segments.mjs
// re-derives them exactly like /api/stations/:id/labels does.
//
// Usage:
//   node scripts/build-chunks.mjs                     # every station
//   node scripts/build-chunks.mjs --station bbc       # one station (server mode)
//   node scripts/build-chunks.mjs --dry-run           # print, write nothing
//   node scripts/build-chunks.mjs --no-stt            # chunks, no transcription
//
// server.js spawns this per station, sequentially, every config.chunkSec.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SEG_JSON,
  listSegments,
  segmentBounds,
  settledInWindow,
} from '../lib/segments.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const config = JSON.parse(await fsp.readFile(path.join(ROOT, 'config.json'), 'utf8'));
const stations = JSON.parse(await fsp.readFile(path.join(ROOT, 'stations.json'), 'utf8'));

const RETENTION = config.retentionSec ?? 3600;
const SEGMENT = config.segmentSec ?? 10;
const SETTLE_MS = config.settleMs ?? 2000;
const BUFFER_DIR = path.join(ROOT, config.bufferDir ?? 'buffer');
const CHUNKS_SUBDIR = 'chunks';

const GAP_SEC = 1.5; // two labels closer than this belong to the same chunk
const MIN_CHUNK_SEC = 30; // shorter runs are absorbed by their neighbour

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const NO_STT = argv.includes('--no-stt');
const stationFlag = (() => {
  const i = argv.indexOf('--station');
  return i >= 0 ? argv[i + 1] : null;
})();

const ms = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------ grouping --

// Consecutive segments of the same kind merge; a gap larger than GAP_SEC (or a
// kind flip) starts a new chunk. Overlaps are fine — sidecar bounds jitter.
function groupRuns(items) {
  const runs = [];
  for (const it of items) {
    const last = runs[runs.length - 1];
    if (last && last.kind === it.kind && it.start <= last.end + GAP_SEC) {
      last.end = Math.max(last.end, it.end);
      last.items.push(it);
    } else {
      runs.push({ kind: it.kind, start: it.start, end: it.end, items: [it] });
    }
  }
  return runs;
}

// Chunks cover the whole buffer, so a sub-MIN_CHUNK_SEC run cannot simply be
// dropped (that would leave a hole): it is folded into its longer neighbour,
// which keeps its own kind and stretches over the short run. A run with no
// long enough neighbour stays — better a short chunk than a lost span.
function absorbShort(runs) {
  let out = runs;
  for (;;) {
    const i = out.findIndex((r) => r.end - r.start < MIN_CHUNK_SEC);
    if (i < 0 || out.length === 1) return out;
    const short = out[i];
    const prev = out[i - 1];
    const next = out[i + 1];
    const into =
      prev && (!next || prev.end - prev.start >= next.end - next.start) ? prev : next;
    if (!into) return out; // single run, nowhere to fold
    into.start = Math.min(into.start, short.start);
    into.end = Math.max(into.end, short.end);
    into.items.push(...short.items);
    out = out.filter((_, j) => j !== i);
  }
}

// absorbShort stretches a neighbour over a folded short run but never looks
// at what the stretched run now touches: a passage interrupted by a few
// 10 s jingle labels comes back as several adjacent same-kind chunks. And
// groupRuns splits on gaps > GAP_SEC — which after a recorder restart is the
// downtime hole plus per-run mtime anchoring: segmentBounds anchors each run
// at its own last settled segment, so the wall-clock distance between two
// eras means nothing (an NTP step skews it further). Two same-kind runs
// either side of such a hole are one passage with a gap in it — stick them
// together regardless of the gap; only a kind flip is a real boundary.
// Merging only ever grows runs, so absorbShort's fixed point stays fixed —
// one pass is enough.
function mergeSameKind(runs) {
  const out = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.kind === r.kind) {
      last.end = Math.max(last.end, r.end);
      last.items.push(...r.items);
    } else {
      out.push(r);
    }
  }
  return out;
}

// --------------------------------------------------------------------- stt --

// Stable speech chunks get transcribed with TinyASR (uv tool binding of
// dkaraush/tinyasr: `tinyasr transcribe <wav> --model <pack> --json`).
// Stability is free: the write loop below already reads each chunk's file from
// the previous pass, so "seqs unchanged" means the chunk stopped growing.
// Text on a stable chunk carries forward; a grown chunk (seqs changed) drops
// its text and is transcribed again once it settles.
//
// Audio: ffmpeg concat demuxer over the chunk's seg_*.ts → 16 kHz mono WAV.
// `-fflags +genpts` bridges recorder-restart holes (verified against a 50-min
// chunk straddling a restart). Budget: STT_MAX_AUDIO_SEC of audio per station
// pass, oldest first, so the 4 h backlog drains gradually inside the server's
// CHUNK_TIMEOUT_MS instead of stalling the chain. Measured on this box:
// ~15× realtime (bg pack) to ~30× realtime (en pack), threads=4.

const PACK_BY_LANG = { bg: 'bg-sr-hr-bs-sl-mk', en: 'en-es-it-pt' };
const STT_LANG_FALLBACK = 'bg';
const STT_THREADS = 4; // measured: identical text to 8, half the cores left for the recorders
const STT_MAX_AUDIO_SEC = config.sttMaxAudioSec ?? 480; // per station pass
const STT_MAX_CHUNKS = config.sttMaxChunks ?? 3;
const STT_HARD_CHUNK_SEC = config.sttHardChunkSec ?? 1800; // lone oversized-chunk cap
const STT_CALL_TIMEOUT_MS = 95_000; // a wedged tinyasr must not eat the child's whole timeout

let tinyAsrBin; // memoized across stations in one run: string | false

function resolveTinyAsr() {
  if (tinyAsrBin !== undefined) return tinyAsrBin;
  const candidates = [];
  if (process.env.TINYASR_BIN) candidates.push(process.env.TINYASR_BIN);
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'tinyasr'), 'tinyasr');
  tinyAsrBin = false;
  for (const bin of candidates) {
    const r = spawnSync(bin, ['transcribe', '--help'], { stdio: 'ignore', timeout: 10_000 });
    if (r.status === 0) {
      tinyAsrBin = bin;
      break;
    }
  }
  return tinyAsrBin;
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    // String decoding per data event — raw Buffer concat decodes each event
    // on its own, so a multi-byte char (Cyrillic) split across events would
    // turn into U+FFFD.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${err.message ?? err}` });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function sameSeqs(a, b) {
  return (
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
  );
}

// Chunk audio → 16 kHz mono WAV via the concat demuxer. null when a segment
// file is gone (reaped mid-pass) or ffmpeg rejects the concatenation.
async function chunkWav(station, seqs, tmpDir) {
  const dir = path.join(BUFFER_DIR, station.id);
  const lines = [];
  for (const seq of seqs) {
    const file = path.join(dir, `seg_${String(seq).padStart(6, '0')}.ts`);
    try {
      await fsp.access(file);
    } catch {
      return null;
    }
    lines.push(`file '${file}'`);
  }
  const list = path.join(tmpDir, `${station.id}.txt`);
  // Unique per chunk: the tmpDir is shared by the whole STT pass. And ffmpeg
  // needs -y — without it, an existing output file triggers the overwrite
  // prompt, the ignored stdin answers EOF, and ffmpeg exits 0 *without
  // writing*: the previous chunk's WAV survives and every later chunk in the
  // pass gets the previous chunk's transcript.
  const wav = path.join(tmpDir, `${station.id}-${seqs[0]}.wav`);
  await fsp.writeFile(list, `${lines.join('\n')}\n`);
  const r = await run(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+genpts',
      '-f', 'concat', '-safe', '0',
      '-i', list, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav,
    ],
    60_000
  );
  return r.code === 0 ? wav : null;
}

// One chunk → transcript. Resolves to the text — possibly empty: exit 0 with
// no VAD speech is a final verdict, not a failure — or null on any failure
// (retry on a later pass; the chunk stays stable).
async function transcribeChunk(bin, station, wav) {
  const lang = station.lang ?? STT_LANG_FALLBACK;
  const pack = PACK_BY_LANG[lang] ?? PACK_BY_LANG[STT_LANG_FALLBACK];
  const r = await run(
    bin,
    [
      'transcribe', wav, '--model', pack, '--language', lang,
      '--threads', String(STT_THREADS), '--json',
    ],
    STT_CALL_TIMEOUT_MS
  );
  if (r.code !== 0) {
    const tail = r.stderr.trim().split('\n').slice(-2).join(' | ').slice(0, 300);
    console.error(`[chunks] ${station.id}: tinyasr failed: ${tail || `exit ${r.code}`}`);
    return null;
  }
  try {
    const out = JSON.parse(r.stdout);
    return typeof out.text === 'string' ? out.text.trim() : null;
  } catch {
    console.error(`[chunks] ${station.id}: tinyasr output is not JSON`);
    return null;
  }
}

// Transcribe as many stable candidates as the budget allows. Mutates
// chunk.text in place. Candidates arrive oldest-first (chunk sort order).
async function sttPass(station, candidates) {
  const none = { done: 0, audioSec: 0, ms: 0 };
  if (candidates.length === 0) return none;
  const bin = resolveTinyAsr();
  if (!bin) {
    console.error(`[chunks] ${station.id}: tinyasr not found (PATH / ~/.local/bin) — labels only`);
    return none;
  }
  const t0 = Date.now();
  let done = 0;
  let audioSec = 0;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tinyasr-'));
  try {
    for (const { chunk } of candidates) {
      if (done >= STT_MAX_CHUNKS) break;
      const fits = audioSec + chunk.duration <= STT_MAX_AUDIO_SEC;
      // A single chunk bigger than the whole budget still gets its turn when
      // it's the only thing on deck — up to the hard cap; beyond that it waits
      // (or never: an absurdly long chunk simply stays untranscribed).
      const lone = audioSec === 0 && chunk.duration <= STT_HARD_CHUNK_SEC;
      if (!fits && !lone) continue;
      const wav = await chunkWav(station, chunk.seqs, tmpDir);
      if (!wav) {
        console.error(
          `[chunks] ${station.id}: no wav for chunk_${Math.round(chunk.start)} (missing segs?)`
        );
        continue;
      }
      const text = await transcribeChunk(bin, station, wav);
      if (text === null) continue;
      chunk.text = text;
      done++;
      audioSec += chunk.duration;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  return { done, audioSec: Math.round(audioSec), ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- build --

async function readLabels(dir, boundBySeq, fromSec) {
  const items = [];
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return items; // no buffer dir yet
  }
  for (const name of entries) {
    const jm = SEG_JSON.exec(name);
    if (!jm) continue;
    const seq = Number(jm[1]);
    const bound = boundBySeq.get(seq);
    let obj;
    try {
      obj = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
    } catch {
      continue; // mid-write or corrupt — picked up on the next pass
    }
    // Prefer the normalized bounds; fall back to the sidecar's own only when
    // the segment file itself is gone (reaped mid-classification).
    const start = bound ? bound.start / 1000 : obj.start;
    const end = bound ? bound.end / 1000 : obj.end;
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (bound && end < fromSec) continue; // outside the retention window
    items.push({
      seq,
      start: ms(start),
      end: ms(end),
      kind: obj.kind === 'speech' || obj.kind === 'music' ? obj.kind : 'other',
      scores: Array.isArray(obj.scores) ? obj.scores : [0, 0, 0],
    });
  }
  items.sort((a, b) => a.start - b.start || a.seq - b.seq);
  return items;
}

async function buildStation(station, index) {
  const dir = path.join(BUFFER_DIR, station.id);
  const chunksDir = path.join(dir, CHUNKS_SUBDIR);
  const now = Date.now();
  const from = now - RETENTION * 1000;

  const { segs } = await listSegments(dir);
  const bounds = segmentBounds(segs, { segmentSec: SEGMENT, settleMs: SETTLE_MS, now });
  const boundBySeq = new Map(bounds.map((s) => [s.seq, s]));
  // Sanity anchor for the log: the settled window the labels band would show.
  const settled = settledInWindow(bounds, {
    now,
    retentionSec: RETENTION,
    settleMs: SETTLE_MS,
  });

  const items = await readLabels(dir, boundBySeq, from / 1000);
  const runs = mergeSameKind(absorbShort(groupRuns(items)));

  const chunks = runs.map((r) => {
    r.items.sort((a, b) => a.start - b.start || a.seq - b.seq);
    return {
      station: station.id,
      id: index + 1,
      start: ms(r.start),
      end: ms(r.end),
      kind: r.kind,
      duration: ms(r.end - r.start),
      seqs: r.items.map((i) => i.seq),
      kinds: r.items.map((i) => i.kind),
      scores: r.items.map((i) => i.scores),
    };
  });
  chunks.sort((a, b) => a.start - b.start);

  const stats = {
    chunks: chunks.length,
    segments: items.length,
    settled: settled.length,
    written: 0,
    pruned: 0,
    stt: 0,
    sttAudioSec: 0,
    sttMs: 0,
  };

  if (DRY_RUN) {
    console.log(JSON.stringify({ station: station.id, stats, chunks }, null, 2));
    return stats;
  }

  await fsp.mkdir(chunksDir, { recursive: true });

  // Names first: the prev-file read (carry + stability) and the write loop
  // below work off the same names.
  const names = [];
  const used = new Set();
  for (const chunk of chunks) {
    let name = `chunk_${Math.round(chunk.start)}.json`;
    if (used.has(name)) name = `chunk_${Math.round(chunk.start)}-${chunk.seqs[0]}.json`;
    used.add(name);
    names.push(name);
  }

  // Read each chunk's previous file once: carry text forward when seqs are
  // unchanged, and collect stable text-less speech chunks as STT candidates.
  const prevs = new Array(chunks.length).fill(null);
  const candidates = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    try {
      prevs[i] = await fsp.readFile(path.join(chunksDir, names[i]), 'utf8');
    } catch {
      continue; // new chunk
    }
    let prevObj = null;
    try {
      prevObj = JSON.parse(prevs[i]);
    } catch {
      continue; // mid-write or corrupt — treated as new
    }
    if (!sameSeqs(prevObj.seqs, chunk.seqs)) continue; // grew/changed → unstable
    if (typeof prevObj.text === 'string') {
      chunk.text = prevObj.text; // carry forward (an empty string counts: VAD found nothing, final)
    } else if (chunk.kind === 'speech') {
      candidates.push({ chunk });
    }
  }

  if (!NO_STT) {
    const stt = await sttPass(station, candidates);
    stats.stt = stt.done;
    stats.sttAudioSec = stt.audioSec;
    stats.sttMs = stt.ms;
  }

  // Write-then-prune: every chunk is (re)written atomically first and only
  // afterwards are the leftovers removed, so a pass killed mid-run can never
  // empty the directory the server serves from.
  const kept = new Set();
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const name = names[i];
    const text = JSON.stringify(chunk);
    const file = path.join(chunksDir, name);
    // Identical content → leave the file alone (no mtime churn, no rewrite).
    if (prevs[i] === text) {
      kept.add(name);
      continue;
    }
    await fsp.writeFile(file + '.tmp', text);
    await fsp.rename(file + '.tmp', file);
    kept.add(name);
    stats.written++;
  }

  let entries = [];
  try {
    entries = await fsp.readdir(chunksDir);
  } catch {
    /* just created */
  }
  for (const name of entries) {
    if (!/^chunk_\d+(-\d+)?\.json$/.test(name) || kept.has(name)) continue;
    await fsp.unlink(path.join(chunksDir, name)).catch(() => {});
    stats.pruned++;
  }

  return stats;
}

// ------------------------------------------------------------------ main --

const selected = stationFlag
  ? stations.filter((s) => s.id === stationFlag)
  : stations;

if (stationFlag && selected.length === 0) {
  console.error(`[chunks] unknown station: ${stationFlag}`);
  process.exitCode = 2;
  process.exit(2);
}

const t0 = Date.now();
for (const station of selected) {
  const index = stations.indexOf(station);
  try {
    const s = await buildStation(station, index);
    if (DRY_RUN) continue;
    // Silent when nothing moved: nine stations every 30 s would otherwise
    // bury server.log.
    if (s.written || s.pruned || s.stt) {
      console.log(
        `[chunks] ${station.id}: ${s.chunks} chunks from ${s.segments} labels, ` +
          `${s.written} written, ${s.pruned} pruned` +
          (s.stt ? `, ${s.stt} transcribed (${s.sttAudioSec}s audio, ${s.sttMs} ms)` : '') +
          ` (${Date.now() - t0} ms)`
      );
    }
  } catch (err) {
    console.error(`[chunks] ${station.id}: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}