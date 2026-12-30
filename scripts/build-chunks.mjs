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
//
// server.js spawns this per station, sequentially, every config.chunkSec.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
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

  const stats = { chunks: chunks.length, segments: items.length, settled: settled.length, written: 0, pruned: 0 };

  if (DRY_RUN) {
    console.log(JSON.stringify({ station: station.id, stats, chunks }, null, 2));
    return stats;
  }

  await fsp.mkdir(chunksDir, { recursive: true });

  // Write-then-prune: every chunk is (re)written atomically first and only
  // afterwards are the leftovers removed, so a pass killed mid-run can never
  // empty the directory the server serves from.
  const kept = new Set();
  const used = new Set();
  for (const chunk of chunks) {
    let name = `chunk_${Math.round(chunk.start)}.json`;
    if (used.has(name)) name = `chunk_${Math.round(chunk.start)}-${chunk.seqs[0]}.json`;
    used.add(name);
    const text = JSON.stringify(chunk);
    const file = path.join(chunksDir, name);
    // Identical content → leave the file alone (no mtime churn, no rewrite).
    let prev = null;
    try {
      prev = await fsp.readFile(file, 'utf8');
    } catch {
      /* new */
    }
    if (prev === text) {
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
    if (s.written || s.pruned) {
      console.log(
        `[chunks] ${station.id}: ${s.chunks} chunks from ${s.segments} labels, ` +
          `${s.written} written, ${s.pruned} pruned (${Date.now() - t0} ms)`
      );
    }
  } catch (err) {
    console.error(`[chunks] ${station.id}: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}