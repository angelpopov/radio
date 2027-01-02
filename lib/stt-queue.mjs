// Background speech-to-text queue.
//
// The chunk builder only creates/seals WAVs; this queue lives in the server
// process and drains sealed speech chunks without text independently of the
// 30 s chunk-builder tick and its 120 s child timeout. TinyASR itself still
// runs as a detached child process, newest first, with a pool of workers:
// `workers` jobs run in parallel, each using `threads` intra-op threads. The
// defaults size the pool so workers × threads match the available CPUs.
// Transcripts are persisted immediately into the chunk JSON (under the shared
// per-station chunk lock, so a concurrent builder rewrite cannot drop the
// text or overwrite the builder's newer id/order fields).

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  CHUNK_JSON_RE,
  CHUNK_WAV_RE,
  sameSeqs,
  withChunkLock,
  writeFileAtomic,
} from './chunks.mjs';

const PACK_BY_LANG = {
  bg: 'bg-sr-hr-bs-sl-mk',
  en: 'en-es-it-pt',
  ru: 'en-ru-uk',
  tr: 'tr-az',
};
const STT_LANG_FALLBACK = 'bg';
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

function killTree(child, sig) {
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

export function createSttQueue({
  root,
  stations,
  bufferDir,
  retentionSec,
  threads,
  workers,
  log = console,
}) {
  const cpuCount = Math.max(
    1,
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length || 1
  );
  const jobThreads = Math.max(1, Math.trunc(Number(threads)) || 1);
  const defaultWorkers = Math.max(1, Math.floor(cpuCount / jobThreads));
  const workerCount = Math.max(
    1,
    Math.trunc(Number(workers)) > 0 ? Math.trunc(Number(workers)) : defaultWorkers
  );
  // key -> { attempts, nextTryAt }
  const failed = new Map();
  const inFlight = new Set();
  const activeChildren = new Set();
  let tinyAsrBin; // undefined = not probed, false = missing, string = path
  let missingLogged = false;
  let workersLogged = false;
  let running = false;
  let stopped = false;
  let scanChain = Promise.resolve();

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

  function withScanLock(fn) {
    const run = scanChain.then(fn, fn);
    scanChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  function resolveTinyAsr() {
    if (tinyAsrBin !== undefined) return tinyAsrBin;
    const candidates = [];
    if (process.env.TINYASR_BIN) candidates.push(process.env.TINYASR_BIN);
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'tinyasr'), 'tinyasr');
    tinyAsrBin = false;
    for (const bin of candidates) {
      try {
        const r = spawnSync(bin, ['transcribe', '--help'], { stdio: 'ignore', timeout: 10_000 });
        if (r.status === 0) {
          tinyAsrBin = bin;
          break;
        }
      } catch {
        /* try next candidate */
      }
    }
    if (!tinyAsrBin && !missingLogged) {
      missingLogged = true;
      log.error?.('[stt] tinyasr not found (PATH / ~/.local/bin) — transcription disabled');
    }
    return tinyAsrBin;
  }

  function transcribe(cand, bin) {
    const lang = cand.station.lang ?? STT_LANG_FALLBACK;
    const pack = PACK_BY_LANG[lang] ?? PACK_BY_LANG[STT_LANG_FALLBACK];
    const args = [
      'transcribe',
      cand.wavPath,
      '--model',
      pack,
      '--language',
      lang,
      '--threads',
      String(jobThreads),
      '--json',
    ];
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, args, {
          cwd: root,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
      } catch (err) {
        resolve({ ok: false, error: `spawn: ${err.message}` });
        return;
      }
      activeChildren.add(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      // Decode chunks as UTF-8 so multi-byte Cyrillic split across events
      // does not turn into U+FFFD.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.stderr.on('data', (d) => {
        // Keep a bounded tail for the error log; transcripts use stdout.
        stderr = (stderr + d).slice(-4000);
      });
      const finish = (res) => {
        if (settled) return;
        settled = true;
        activeChildren.delete(child);
        killTree(child, 'SIGKILL'); // sweep any descendant left behind
        resolve(res);
      };
      child.on('error', (err) => finish({ ok: false, error: `spawn: ${err.message}` }));
      child.on('close', (code, signal) => {
        if (code !== 0) {
          const tail = stderr
            .trim()
            .split('\n')
            .slice(-2)
            .join(' | ')
            .slice(0, 300);
          finish({ ok: false, error: tail || `exit ${code ?? signal}` });
          return;
        }
        try {
          const out = JSON.parse(stdout);
          if (typeof out.text === 'string') {
            finish({ ok: true, text: out.text.trim() });
          } else {
            finish({ ok: false, error: 'output JSON has no text field' });
          }
        } catch {
          finish({ ok: false, error: 'output is not JSON' });
        }
      });
    });
  }

  async function nextCandidate() {
    const now = Date.now();
    const fromSec = (now - retentionSec * 1000) / 1000;
    const all = [];
    for (let si = 0; si < stations.length; si++) {
      const station = stations[si];
      const chunksDir = path.join(bufferDir, station.id, 'chunks');
      let names;
      try {
        names = await fsp.readdir(chunksDir);
      } catch {
        continue; // no chunks yet
      }
      await Promise.all(
        names.map(async (name) => {
          if (!CHUNK_JSON_RE.test(name)) return;
          let obj;
          try {
            obj = JSON.parse(await fsp.readFile(path.join(chunksDir, name), 'utf8'));
          } catch {
            return; // mid-write or corrupt — next scan retries
          }
          if (obj.kind !== 'speech') return;
          if (typeof obj.text === 'string') return; // empty string is final
          if (typeof obj.wav !== 'string' || !CHUNK_WAV_RE.test(obj.wav)) return;
          if (!Array.isArray(obj.seqs)) return;
          if (typeof obj.start !== 'number' || typeof obj.end !== 'number') return;
          if (obj.end < fromSec) return; // expired — builder will prune it
          const key = `${station.id}/${name}`;
          if (inFlight.has(key)) return; // another worker is transcribing it
          all.push({
            key,
            station,
            stationIndex: si,
            name,
            chunksDir,
            wavPath: path.join(chunksDir, obj.wav),
            wav: obj.wav,
            seqs: obj.seqs,
            start: obj.start,
            duration: obj.duration ?? obj.end - obj.start,
          });
        })
      );
    }
    const pendingKeys = new Set(all.map((c) => c.key));
    for (const key of failed.keys()) {
      if (!pendingKeys.has(key)) failed.delete(key);
    }
    all.sort(
      (a, b) =>
        b.start - a.start ||
        a.stationIndex - b.stationIndex ||
        a.name.localeCompare(b.name)
    );
    for (const cand of all) {
      const f = failed.get(cand.key);
      if (f && f.nextTryAt > now) continue;
      try {
        const st = await fsp.stat(cand.wavPath);
        if (!st.isFile() || st.size <= 44) continue;
      } catch {
        continue; // WAV gone (builder will clean it up)
      }
      return cand;
    }
    return null;
  }

  async function saveTranscript(cand, text) {
    let saved = false;
    await withChunkLock(cand.chunksDir, async () => {
      const file = path.join(cand.chunksDir, cand.name);
      let raw;
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch {
        return; // expired/pruned while tinyasr ran
      }
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        return; // corrupt — builder will recreate/prune on the next pass
      }
      if (obj.kind !== 'speech' || obj.wav !== cand.wav) return;
      if (!sameSeqs(obj.seqs, cand.seqs)) return;
      if (typeof obj.text === 'string') return; // another writer won
      obj.text = text;
      await writeFileAtomic(file, JSON.stringify(obj));
      saved = true;
    });
    return saved;
  }

  async function claimCandidate() {
    return withScanLock(async () => {
      const cand = await nextCandidate();
      if (cand) inFlight.add(cand.key);
      return cand;
    });
  }

  async function workerLoop(bin) {
    for (;;) {
      if (stopped) return;
      const cand = await claimCandidate();
      if (!cand) {
        if (stopped || inFlight.size === 0) return;
        // Other workers are still busy; stay alive so new chunks are picked
        // up as soon as they are claimed/saved instead of shrinking the pool.
        await sleep(200);
        continue;
      }
      const t0 = Date.now();
      let res;
      try {
        res = await transcribe(cand, bin);
      } catch (err) {
        res = { ok: false, error: err?.message ?? String(err) };
      } finally {
        inFlight.delete(cand.key);
      }
      if (stopped) return;
      if (!res.ok) {
        const attempts = (failed.get(cand.key)?.attempts ?? 0) + 1;
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
        failed.set(cand.key, { attempts, nextTryAt: Date.now() + delay });
        log.error?.(`[stt] ${cand.station.id}: tinyasr failed for ${cand.name}: ${res.error}`);
        continue;
      }
      let saved = false;
      try {
        saved = await saveTranscript(cand, res.text);
      } catch (err) {
        log.error?.(`[stt] ${cand.station.id}: save failed for ${cand.name}: ${err?.message ?? err}`);
        continue;
      }
      failed.delete(cand.key);
      if (saved) {
        log.log?.(
          `[stt] ${cand.station.id}: transcribed ${cand.name} ` +
            `(${Math.round(cand.duration)}s audio, ${Date.now() - t0} ms)`
        );
      }
    }
  }

  async function runPool(bin) {
    const loops = Array.from({ length: workerCount }, () =>
      workerLoop(bin).catch((err) => {
        log.error?.(`[stt] worker error: ${err?.stack ?? err}`);
      })
    );
    await Promise.all(loops);
  }

  return {
    // Start/continue draining the queue. No-op while already draining or
    // stopped; safe to call after every builder pass.
    kick() {
      if (running || stopped) return;
      running = true;
      Promise.resolve()
        .then(() => resolveTinyAsr())
        .then((bin) => {
          if (!bin || stopped) return;
          if (!workersLogged) {
            workersLogged = true;
            log.log?.(
              `[stt] ${workerCount} worker${workerCount === 1 ? '' : 's'} × ` +
                `${jobThreads} thread${jobThreads === 1 ? '' : 's'}`
            );
          }
          return runPool(bin);
        })
        .catch((err) => log.error?.(`[stt] queue error: ${err?.stack ?? err}`))
        .finally(() => {
          running = false;
        });
    },
    stop() {
      stopped = true;
      for (const child of activeChildren) killTree(child, 'SIGKILL');
      activeChildren.clear();
    },
  };
}
