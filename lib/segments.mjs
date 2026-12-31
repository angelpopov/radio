// Segment geometry — shared by the server and the chunk builder.
//
// Wall-clock bounds for the recorded MPEG-TS segments, extracted verbatim from
// server.js so scripts/build-chunks.mjs derives exactly the bounds that
// /api/stations/:id/labels serves instead of reimplementing them (the
// sidecar start/end are stale by design — see segmentBounds — so anything that
// groups labels has to go through here).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const SEG_NAME = /^seg_(\d+)\.ts$/;
export const SEG_JSON = /^seg_(\d+)\.json$/;

export const sidecarOf = (tsName) => tsName.replace(/\.ts$/, '.json');

// Move a removed segment/sidecar into the debug archive
// (<buffer>/seq/<station>/<file>), never clobbering an existing archived copy.
// Returns true when src was moved, false if it was already gone/failed.
export async function archiveSegmentFile(src, destDir, fileName) {
  try {
    await fsp.mkdir(destDir, { recursive: true });
  } catch {
    return false;
  }
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const dest = path.join(destDir, i === 0 ? fileName : `${stem}.${i}${ext}`);
    try {
      await fsp.link(src, dest);
    } catch (err) {
      if (err?.code === 'ENOENT') return false; // already gone
      if (err?.code === 'EEXIST') continue; // keep the older archived copy
      try {
        // Filesystems without hard links: fall back to an exclusive copy.
        await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
      } catch (err2) {
        if (err2?.code === 'ENOENT') return false;
        if (err2?.code === 'EEXIST') continue;
        return false;
      }
    }
    await fsp.unlink(src).catch(() => {});
    return true;
  }
  return false;
}

// Returns { segs, labeled }: segs sorted by mtime (write order), labeled =
// set of seq numbers that already have a sidecar (i.e. a classification on
// disk). Sorted by mtime, not seq: a recorder restart renumbers from
// epoch-seconds mod 100k, so eras interleave in seq space — but wall-clock
// order is what the playlist, hls.js and the DVR all care about.
export async function listSegments(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return { segs: [], labeled: new Set() };
  }
  const segs = [];
  const labeled = new Set();
  // Stat in parallel: under classifier load each awaited fs trip can stall
  // for tens of ms, and these dirs hold ~4 h of 10 s segments (~1400 files).
  await Promise.all(
    entries.map(async (name) => {
      const m = SEG_NAME.exec(name);
      if (!m) {
        const j = SEG_JSON.exec(name);
        if (j) labeled.add(Number(j[1]));
        return;
      }
      let st;
      try {
        st = await fsp.stat(path.join(dir, name));
      } catch {
        return; // vanished mid-scan
      }
      segs.push({ name, seq: Number(m[1]), size: st.size, mtime: st.mtimeMs });
    })
  );
  segs.sort((a, b) => a.mtime - b.mtime || a.seq - b.seq);
  return { segs, labeled };
}

// Wall-clock boundaries per segment, normalized per contiguous recording run
// (consecutive seq numbers). Raw mtimes are unusable as timeline bounds here:
// when ntpd steps the system clock forward, the next segment's mtime jumps
// ~14 s instead of ~10 s and every segment's end − segmentSec leaves a fake
// 3–4 s hole (labels split, playlist PDT gaps). Instead, anchor the last
// settled segment of each run at its mtime and lay the run out backwards in
// exact segmentSec steps, so the run is contiguous in wall time and in HLS
// PDT. A seq jump starts a new run and keeps its real wall-clock gap.
export function segmentBounds(segs, { segmentSec, settleMs, now = Date.now() } = {}) {
  const SEG_MS = segmentSec * 1000;
  const out = new Array(segs.length);
  let runStart = 0;
  let prevEnd = null;
  while (runStart < segs.length) {
    let runEnd = runStart + 1;
    while (runEnd < segs.length && segs[runEnd].seq === segs[runEnd - 1].seq + 1) {
      runEnd++;
    }
    let anchor = runEnd - 1;
    while (
      anchor >= runStart &&
      !(segs[anchor].size > 0 && now - segs[anchor].mtime >= settleMs)
    ) {
      anchor--;
    }
    if (anchor >= runStart) {
      let anchorEnd = segs[anchor].mtime;
      // A run's first segment is often shorter than segmentSec (ffmpeg starts
      // mid-interval), so the backwards layout can reach back over the end
      // of the previous run; clamp the whole run forward to keep eras from
      // overlapping in wall time.
      const firstStart = anchorEnd - (anchor - runStart + 1) * SEG_MS;
      if (prevEnd != null && firstStart < prevEnd) {
        anchorEnd += prevEnd - firstStart;
      }
      for (let i = runStart; i < runEnd; i++) {
        const end = anchorEnd - (anchor - i) * SEG_MS;
        const start = end - SEG_MS;
        out[i] = { ...segs[i], start, end, dur: segmentSec };
      }
      prevEnd = out[anchor].end;
    } else {
      // No settled segment yet: keep a nominal 10 s placeholder per file so
      // the first request still has a sane shape; settledInWindow drops it.
      for (let i = runStart; i < runEnd; i++) {
        const end = segs[i].mtime;
        const start = end - SEG_MS;
        out[i] = { ...segs[i], start, end, dur: segmentSec };
      }
      prevEnd = out[runEnd - 1].end;
    }
    runStart = runEnd;
  }
  return out;
}

// `settleMs` is the same threshold segmentBounds anchored on: a segment still
// being written is not part of the window yet.
export function settledInWindow(bounds, { now = Date.now(), retentionSec, settleMs = 0 } = {}) {
  const from = retentionSec == null ? -Infinity : now - retentionSec * 1000;
  return bounds.filter((s) => s.size > 0 && now - s.end >= settleMs && s.end > from);
}