// Chunk metadata helpers shared by the builder, server and background STT
// queue. Chunk JSON files are read by the HTTP API and written by two separate
// processes (the chunk builder and the STT worker), so writes are atomic and
// read-modify-write updates take a short per-station-directory lock.

import fsp from 'node:fs/promises';
import path from 'node:path';

export const CHUNK_JSON_RE = /^chunk_\d+(?:-\d+)?\.json$/;
export const CHUNK_WAV_RE = /^chunk_\d+(?:-\d+)?\.wav$/;
export const CHUNK_TMP_RE = /^\.chunk_\d+(?:-\d+)?\.wav\.\d+\.tmp$/;
export const CHUNK_JSON_TMP_RE = /^\.chunk_\d+(?:-\d+)?\.json\.\d+\.[a-z0-9]+\.tmp$/;

export function sameSeqs(a, b) {
  return (
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
  );
}

// Serialize metadata mutations for one station's chunks/ dir. The critical
// sections are tiny (a read + atomic rename), so a simple mkdir lock is
// enough; stale locks left by a killed process expire after 5 s.
export async function withChunkLock(chunksDir, fn) {
  const lock = path.join(chunksDir, '.lock');
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fsp.mkdir(lock);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = await fsp.stat(lock);
        if (Date.now() - st.mtimeMs > 5000) {
          await fsp.rm(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between mkdir and stat — retry
      }
      if (Date.now() > deadline) throw new Error(`chunk lock timeout: ${lock}`);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 40));
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.rm(lock, { recursive: true, force: true }).catch(() => {});
  }
}

// Hidden unique temp + same-directory rename so readers never observe a
// partial JSON file.
export async function writeFileAtomic(file, data) {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  );
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}
