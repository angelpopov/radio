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
//     text:  "…",           // transcript — added by the background STT queue
//     wav:   "chunk_….wav" } // set once the chunk is sealed
//
// Completed chunks are sealed: a WAV made by concatenating the chunk's
// segments is written next to the JSON, then the source seg_*.ts/.json files
// are deleted (the WAV replaces them for this span). Sealed chunks are
// preserved from their JSON/WAV on later passes and follow retentionSec with
// everything else. Speech chunks are written as
// 16 kHz mono WAV (TinyASR input); music chunks as 48 kHz stereo; other chunks
// preserve the source sample rate and channels.
//
// Bounds come from the segment files, not from the sidecars: a sidecar's
// start/end is stamped when the segment is classified and goes stale after an
// NTP re-anchor (neighbours drift up to ~9 s apart), so lib/segments.mjs
// re-derives them exactly like /api/stations/:id/labels does.
//
// Transcription is not done here; server.js runs a separate background STT
// queue over sealed speech chunks without text.
//
// Usage:
//   node scripts/build-chunks.mjs                     # every station
//   node scripts/build-chunks.mjs --station bbc       # one station (server mode)
//   node scripts/build-chunks.mjs --dry-run           # print, write nothing
//
// server.js spawns this per station, sequentially, every config.chunkSec.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CHUNK_JSON_RE,
  CHUNK_JSON_TMP_RE,
  CHUNK_TMP_RE,
  CHUNK_WAV_RE,
  sameSeqs,
  withChunkLock,
  writeFileAtomic,
} from '../lib/chunks.mjs';
import {
  SEG_JSON,
  deleteSegmentFile,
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
const MAX_SPEECH_SEC = 20 * 60; // split continuous speech runs longer than this

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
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

// Continuous speech on a talk station can span the whole retention window.
// Cap each speech chunk at MAX_SPEECH_SEC by cutting the run at a segment
// boundary, keeping every piece within the limit (music/other stay whole).
// A full piece is final by construction (new segments only append at the
// end); marking it `capped` lets the builder seal it on its first pass
// instead of waiting for identical seqs. That also breaks the sliding-window
// deadlock: on a speech-only station the oldest segment disappears from the
// retention window every tick, so a relative run would never repeat its seqs.
// Sorting here is safe: the active-chunk mapping sorts items anyway.
function splitLongSpeech(runs) {
  const out = [];
  for (const r of runs) {
    if (r.kind !== 'speech' || r.end - r.start <= MAX_SPEECH_SEC) {
      out.push(r);
      continue;
    }
    const items = [...r.items].sort((a, b) => a.start - b.start || a.seq - b.seq);
    const push = (piece) => {
      if (piece.end - piece.start >= MAX_SPEECH_SEC - SEGMENT) piece.capped = true;
      out.push(piece);
    };
    let cur = null;
    for (const it of items) {
      if (cur && it.end - cur.start > MAX_SPEECH_SEC) {
        push(cur);
        cur = null;
      }
      if (!cur) {
        cur = { kind: r.kind, start: it.start, end: it.end, items: [it] };
      } else {
        cur.end = Math.max(cur.end, it.end);
        cur.items.push(it);
      }
    }
    if (cur) push(cur);
  }
  return out;
}

// ---------------------------------------------------------------- wav --

// Audio: ffmpeg concat demuxer over the chunk's seg_*.ts. Completed chunks get
// a persisted WAV next to the JSON; speech is 16 kHz mono (TinyASR input),
// music/other keep the source sample rate and channels. `-fflags +genpts`
// bridges recorder-restart holes (verified against a 50-min chunk straddling a
// restart). WAV creation is budgeted per station pass (WAV_MAX_AUDIO_SEC), so
// the initial backlog drains gradually inside the server's CHUNK_TIMEOUT_MS.
// Transcription runs separately in the server's background STT queue.
const WAV_MAX_AUDIO_SEC = config.wavMaxAudioSec ?? 900; // per station pass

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

const segName = (seq, ext) => `seg_${String(seq).padStart(6, '0')}.${ext}`;
const segPath = (dir, seq, ext) => path.join(dir, segName(seq, ext));

// Chunk audio → WAV via the concat demuxer, written atomically to outPath.
// Speech is 16 kHz mono PCM (TinyASR input); music/other preserve the source
// sample rate and channels. Returns true on success, false when a segment
// file is gone (reaped mid-pass) or ffmpeg rejects the concatenation.
async function buildChunkWav(station, seqs, kind, outPath, tmpDir) {
  const dir = path.join(BUFFER_DIR, station.id);
  const lines = [];
  for (const seq of seqs) {
    const file = segPath(dir, seq, 'ts');
    try {
      await fsp.access(file);
    } catch {
      return false;
    }
    lines.push(`file '${file}'`);
  }
  const list = path.join(tmpDir, `${station.id}-${seqs[0]}-${kind}.txt`);
  // Unique hidden temp name in the destination directory so the rename is
  // atomic and same-filesystem. ffmpeg needs -y: without it an existing
  // output triggers the overwrite prompt, the ignored stdin answers EOF, and
  // ffmpeg exits 0 *without writing*.
  const tmp = path.join(
    path.dirname(outPath),
    `.${path.basename(outPath)}.${process.pid}.tmp`
  );
  await fsp.writeFile(list, `${lines.join('\n')}\n`);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+genpts',
    '-f', 'concat', '-safe', '0', '-i', list, '-vn',
  ];
  if (kind === 'speech') args.push('-ar', '16000', '-ac', '1');
  else if (kind === 'music') args.push('-ar', '48000', '-ac', '2');
  args.push('-c:a', 'pcm_s16le', '-f', 'wav', tmp);
  const r = await run('ffmpeg', args, 120_000);
  if (r.code !== 0) {
    await fsp.unlink(tmp).catch(() => {});
    return false;
  }
  let st;
  try {
    st = await fsp.stat(tmp);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size <= 44) {
    await fsp.unlink(tmp).catch(() => {});
    return false;
  }
  try {
    await fsp.rename(tmp, outPath);
  } catch {
    await fsp.unlink(tmp).catch(() => {});
    return false;
  }
  return true;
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
    if (end < fromSec) continue; // outside the retention window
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
  const fromSec = from / 1000;

  // Load previous chunk JSONs: sealed chunks (with a WAV) are durable until
  // retention; unsealed ones are only used for stability/text carry.
  const prevRawByName = new Map();
  let existing = [];
  try {
    existing = await fsp.readdir(chunksDir);
  } catch {
    /* no chunks dir yet */
  }
  for (const name of existing) {
    if (!CHUNK_JSON_RE.test(name)) continue;
    try {
      prevRawByName.set(name, await fsp.readFile(path.join(chunksDir, name), 'utf8'));
    } catch {
      /* vanished */
    }
  }
  const sealedEntries = [];
  const prevActiveByName = new Map();
  for (const [name, raw] of prevRawByName) {
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue; // corrupt — treated as new/pruned
    }
    if (typeof obj.wav === 'string') {
      if (!CHUNK_WAV_RE.test(obj.wav)) continue;
      if (typeof obj.end !== 'number' || obj.end < fromSec) continue; // expired
      if (typeof obj.start !== 'number' || typeof obj.kind !== 'string') continue;
      let st;
      try {
        st = await fsp.stat(path.join(chunksDir, obj.wav));
      } catch {
        continue; // WAV missing; cannot rebuild without source segs
      }
      if (!st.isFile() || st.size <= 44) continue;
      sealedEntries.push({ name, chunk: obj, raw, sealed: true });
    } else if (typeof obj.start === 'number' && typeof obj.end === 'number') {
      prevActiveByName.set(name, { obj, raw });
    }
  }

  const { segs, labeled } = await listSegments(dir);
  const segSeqs = new Set(segs.map((s) => s.seq));
  const bounds = segmentBounds(segs, { segmentSec: SEGMENT, settleMs: SETTLE_MS, now });
  const boundBySeq = new Map(bounds.map((s) => [s.seq, s]));
  // Sanity anchor for the log: the settled window the labels band would show.
  const settled = settledInWindow(bounds, {
    now,
    retentionSec: RETENTION,
    settleMs: SETTLE_MS,
  });

  const sealedSeqSet = new Set();
  for (const { chunk } of sealedEntries) {
    for (const seq of chunk.seqs ?? []) sealedSeqSet.add(seq);
  }

  const items = (await readLabels(dir, boundBySeq, fromSec)).filter(
    (it) => !sealedSeqSet.has(it.seq)
  );
  const runs = splitLongSpeech(mergeSameKind(absorbShort(groupRuns(items))));

  const cappedChunks = new WeakSet();
  const activeChunks = runs.map((r) => {
    r.items.sort((a, b) => a.start - b.start || a.seq - b.seq);
    const chunk = {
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
    if (r.capped) cappedChunks.add(chunk);
    return chunk;
  });
  activeChunks.sort((a, b) => a.start - b.start);

  const stats = {
    chunks: 0,
    segments: items.length,
    settled: settled.length,
    written: 0,
    pruned: 0,
    wavs: 0,
    wavAudioSec: 0,
    wavMs: 0,
    deleted: 0,
  };

  if (DRY_RUN) {
    stats.chunks = activeChunks.length;
    console.log(JSON.stringify({ station: station.id, stats, chunks: activeChunks }, null, 2));
    return stats;
  }

  await fsp.mkdir(chunksDir, { recursive: true });

  // Names first: sealed chunks keep their existing filename/WAV forever;
  // active chunks derive the same start-based names as before (suffix on a
  // collision) and are stable when their previous JSON has the same seqs.
  const usedNames = new Set(sealedEntries.map((e) => e.name));
  const entries = sealedEntries.map((e) => ({ ...e }));
  for (const chunk of activeChunks) {
    let name = `chunk_${Math.round(chunk.start)}.json`;
    if (usedNames.has(name)) name = `chunk_${Math.round(chunk.start)}-${chunk.seqs[0]}.json`;
    usedNames.add(name);
    const prev = prevActiveByName.get(name);
    let stable = false;
    let prevRaw = null;
    if (prev) {
      prevRaw = prev.raw;
      if (sameSeqs(prev.obj.seqs, chunk.seqs)) {
        stable = true;
        if (typeof prev.obj.text === 'string') chunk.text = prev.obj.text;
      }
    }
    entries.push({
      name,
      chunk,
      raw: prevRaw,
      sealed: false,
      stable: stable || cappedChunks.has(chunk),
    });
  }

  // Combined order is wall-clock; id stays 1-based per station like before.
  entries.sort((a, b) => a.chunk.start - b.chunk.start);
  for (let i = 0; i < entries.length; i++) entries[i].chunk.id = i + 1;

  const writeEntry = async (entry) => {
    if (entry.raw === JSON.stringify(entry.chunk)) return false;
    const file = path.join(chunksDir, entry.name);
    let wrote = false;
    await withChunkLock(chunksDir, async () => {
      // The background STT queue may have persisted a transcript for this
      // sealed chunk since we loaded it; preserve that text across rewrites
      // (e.g. when a new chunk shifts the per-station ids).
      if (entry.sealed && typeof entry.chunk.text !== 'string') {
        try {
          const disk = JSON.parse(await fsp.readFile(file, 'utf8'));
          if (
            disk &&
            typeof disk.text === 'string' &&
            disk.kind === 'speech' &&
            disk.wav === entry.chunk.wav &&
            sameSeqs(disk.seqs, entry.chunk.seqs)
          ) {
            entry.chunk.text = disk.text;
          }
        } catch {
          /* absent/corrupt — our write restores it */
        }
      }
      const text = JSON.stringify(entry.chunk);
      if (entry.raw === text) return;
      await writeFileAtomic(file, text);
      entry.raw = text;
      wrote = true;
    });
    if (wrote) stats.written++;
    return wrote;
  };
  const writeEntries = async () => {
    for (const entry of entries) await writeEntry(entry);
  };
  // Source segments/sidecars are only deleted after their sealed JSON and WAV
  // are on disk. Idempotent: leftover files from a crash are deleted on the
  // next pass too.
  const deleteSources = async (entry) => {
    const chunk = entry.chunk;
    if (typeof chunk.wav !== 'string') return;
    for (const seq of chunk.seqs ?? []) {
      if (segSeqs.has(seq)) {
        if (await deleteSegmentFile(segPath(dir, seq, 'ts'))) {
          stats.deleted++;
        }
        segSeqs.delete(seq);
      }
      if (labeled.has(seq)) {
        if (await deleteSegmentFile(segPath(dir, seq, 'json'))) {
          stats.deleted++;
        }
        labeled.delete(seq);
      }
    }
  };
  // Leftovers from a pass killed between the JSON rename and source cleanup.
  for (const entry of entries) {
    if (entry.sealed) await deleteSources(entry);
  }

  // Complete stable chunks: build WAV, mark sealed, persist its JSON, then
  // delete its source segs immediately so sealing survives a child killed
  // later in the pass (e.g. during the next WAV).
  const wavT0 = Date.now();
  let tmpDir = null;
  let wavAttemptedAudioSec = 0;
  let oversizedTried = false;
  try {
    for (const entry of entries) {
      if (entry.sealed || !entry.stable) continue;
      const chunk = entry.chunk;
      const oversized = chunk.duration > WAV_MAX_AUDIO_SEC;
      if (oversized) {
        // A lone full-retention chunk still gets its turn, max one per pass.
        if (oversizedTried || Date.now() - wavT0 > 60_000) continue;
        oversizedTried = true;
      } else {
        if (wavAttemptedAudioSec + chunk.duration > WAV_MAX_AUDIO_SEC) continue;
        if (Date.now() - wavT0 > 60_000) break;
      }
      if (!oversized) wavAttemptedAudioSec += chunk.duration;
      if (!tmpDir) tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chunks-wav-'));
      const wavName = entry.name.replace(/\.json$/, '.wav');
      const outPath = path.join(chunksDir, wavName);
      const ok = await buildChunkWav(station, chunk.seqs, chunk.kind, outPath, tmpDir);
      if (!ok) {
        console.error(
          `[chunks] ${station.id}: no wav for ${entry.name.replace(/\.json$/, '')} (missing segs or ffmpeg)`
        );
        continue;
      }
      chunk.wav = wavName;
      entry.sealed = true;
      stats.wavs++;
      stats.wavAudioSec += chunk.duration;
      await writeEntry(entry);
      await deleteSources(entry);
    }
  } finally {
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  stats.wavAudioSec = Math.round(stats.wavAudioSec);
  stats.wavMs = stats.wavs ? Date.now() - wavT0 : 0;

  // Persist active/unchanged chunk metadata and prune leftovers. Every chunk
  // is (re)written atomically first and only afterwards are the untouched
  // leftovers removed, so a pass killed mid-run can never empty the directory
  // the server serves from.
  await writeEntries();
  const keptJson = new Set(entries.map((e) => e.name));
  const keptWav = new Set();
  for (const entry of entries) {
    if (typeof entry.chunk.wav === 'string') keptWav.add(entry.chunk.wav);
  }
  await withChunkLock(chunksDir, async () => {
    let dirEntries = [];
    try {
      dirEntries = await fsp.readdir(chunksDir);
    } catch {
      /* just created */
    }
    for (const name of dirEntries) {
      const file = path.join(chunksDir, name);
      if (CHUNK_JSON_RE.test(name)) {
        if (keptJson.has(name)) continue;
        await fsp.unlink(file).catch(() => {});
        stats.pruned++;
      } else if (CHUNK_WAV_RE.test(name)) {
        if (keptWav.has(name)) continue;
        await fsp.unlink(file).catch(() => {});
        stats.pruned++;
      } else if (CHUNK_TMP_RE.test(name) || CHUNK_JSON_TMP_RE.test(name)) {
        try {
          const st = await fsp.stat(file);
          if (now - st.mtimeMs > 10 * 60 * 1000) await fsp.unlink(file).catch(() => {});
        } catch {
          /* vanished */
        }
      }
    }
  });

  stats.chunks = entries.length;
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
    if (s.written || s.pruned || s.wavs || s.deleted) {
      console.log(
        `[chunks] ${station.id}: ${s.chunks} chunks from ${s.segments} labels, ` +
          `${s.written} written, ${s.pruned} pruned` +
          (s.wavs ? `, ${s.wavs} wavs (${s.wavAudioSec}s audio, ${s.wavMs} ms)` : '') +
          (s.deleted ? `, ${s.deleted} seq files deleted` : '') +
          ` (${Date.now() - t0} ms)`
      );
    }
  } catch (err) {
    console.error(`[chunks] ${station.id}: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}
