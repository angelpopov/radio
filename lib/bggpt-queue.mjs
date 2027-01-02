// Background BgGPT analysis queue.
//
// The STT queue gives sealed speech chunks a transcript; this queue turns the
// transcript into a human-readable title + summary and stores both back in the
// chunk JSON. It lives in the server process and drains oldest-first, one
// request at a time, with pacing for the BgGPT rate limit (20 requests/min —
// the 10/min long-context models share the loop via `model`). Candidates are
// sealed speech chunks with a non-empty `text` and no title/summary yet; a
// chunk that already has both is never regenerated. Results are persisted
// immediately under the shared per-station chunk lock (read-modify-write), so
// a concurrent builder/STT rewrite cannot drop the fields.
//
// The API is OpenAI-compatible (https://api.bggpt.ai/v1, Bearer auth). The
// model returns strict JSON `{"title": "…", "summary": "…"}` plus a separate
// `reasoning` field; small deviations (fences, leading prose) are tolerated by
// extracting the outermost JSON object from the content.

import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CHUNK_JSON_RE,
  CHUNK_WAV_RE,
  sameSeqs,
  withChunkLock,
  writeFileAtomic,
} from './chunks.mjs';

const DEFAULT_BASE_URL = 'https://api.bggpt.ai/v1';
const DEFAULT_MODEL = 'BgGPT-4-Q3.8-27B'; // 32k context, temp=0.6 recommended
const MIN_REQUEST_GAP_MS = 3_000; // 20 requests/min ceiling
const REQUEST_TIMEOUT_MS = 180_000; // a wedged request must not stall the loop
const MAX_TEXT_CHARS = 90_000; // fits 32k context even for dense Cyrillic
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

const SYSTEM_PROMPT =
  'You are an editor of recorded radio broadcasts. You are given the transcript ' +
  'of one recorded chunk of a live radio stream. Produce a short title and a ' +
  'summary of that chunk.\n' +
  'Reply with strict JSON only — no markdown fences, no commentary:\n' +
  '{"title": "…", "summary": "…"}\n' +
  'The title is concise (at most 120 characters) and written in Bulgarian. ' +
  'The summary is a bullet list of concise bullets, one point per line, ' +
  'each line starting with "- ", written in ' +
  'Bulgarian regardless of the transcript language. Put only the bullets in ' +
  'the summary (no intro or closing prose); inside the JSON string separate ' +
  'lines with \\n.';

// Tolerate fences/whitespace/leading prose: take the outermost {...} object.
function extractJson(content) {
  const s = String(content ?? '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

export function createBggptQueue({
  root,
  stations,
  bufferDir,
  retentionSec,
  apiKey,
  model = DEFAULT_MODEL,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
  log = console,
}) {
  // key -> { attempts, nextTryAt }
  const failed = new Map();
  let missingLogged = false;
  let lastRequestAt = 0;
  let inflight = null; // AbortController for the in-flight request
  let running = false;
  let stopped = false;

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
          if (typeof obj.text !== 'string' || !obj.text.trim()) return; // STT pending
          if (
            typeof obj.title === 'string' &&
            obj.title.trim() &&
            typeof obj.summary === 'string' &&
            obj.summary.trim()
          ) {
            return; // already analyzed
          }
          if (typeof obj.wav !== 'string' || !CHUNK_WAV_RE.test(obj.wav)) return;
          if (!Array.isArray(obj.seqs)) return;
          if (typeof obj.start !== 'number' || typeof obj.end !== 'number') return;
          if (obj.end < fromSec) return; // expired — builder will prune it
          all.push({
            key: `${station.id}/${name}`,
            station,
            stationIndex: si,
            name,
            chunksDir,
            text: obj.text,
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
        a.start - b.start ||
        a.stationIndex - b.stationIndex ||
        a.name.localeCompare(b.name)
    );
    for (const cand of all) {
      const f = failed.get(cand.key);
      if (f && f.nextTryAt > now) continue;
      return cand;
    }
    return null;
  }

  async function analyze(cand) {
    const body = {
      model,
      temperature: 0.6,
      max_tokens: 2048, // reasoning tokens count against it; 1024 can truncate
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: cand.text.slice(0, MAX_TEXT_CHARS) },
      ],
    };
    // Pacing: keep request starts at least MIN_REQUEST_GAP_MS apart so a
    // drained backlog cannot burst past the 20/min ceiling.
    const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait).unref?.());
    lastRequestAt = Date.now();
    const ac = new AbortController();
    inflight = ac;
    const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        const retryAfter = Number(res.headers.get('retry-after'));
        return {
          ok: false,
          error: `HTTP ${res.status}`,
          retryAt:
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Date.now() + retryAfter * 1000
              : null,
        };
      }
      if (!res.ok) {
        const tail = (await res.text().catch(() => '')).slice(0, 300);
        return { ok: false, error: `HTTP ${res.status}: ${tail}` };
      }
      let j;
      try {
        j = await res.json();
      } catch {
        return { ok: false, error: 'response is not JSON' };
      }
      const content = j.choices?.[0]?.message?.content;
      const parsed = extractJson(content);
      if (
        typeof parsed?.title !== 'string' ||
        !parsed.title.trim() ||
        typeof parsed?.summary !== 'string' ||
        !parsed.summary.trim()
      ) {
        return { ok: false, error: 'response JSON has no title/summary' };
      }
      return {
        ok: true,
        title: parsed.title.trim(),
        summary: parsed.summary.trim(),
      };
    } catch (err) {
      if (ac.signal.aborted) return { ok: false, error: 'request timed out' };
      return { ok: false, error: err?.message ?? String(err) };
    } finally {
      clearTimeout(timer);
      if (inflight === ac) inflight = null;
    }
  }

  async function saveAnalysis(cand, { title, summary }) {
    let saved = false;
    await withChunkLock(cand.chunksDir, async () => {
      const file = path.join(cand.chunksDir, cand.name);
      let raw;
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch {
        return; // expired/pruned while the request ran
      }
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        return; // corrupt — builder will recreate/prune on the next pass
      }
      if (obj.kind !== 'speech' || obj.wav !== cand.wav) return;
      if (!sameSeqs(obj.seqs, cand.seqs)) return;
      if (obj.text !== cand.text) return; // STT rewrote it — reanalyze later
      if (typeof obj.title === 'string' && obj.title.trim()) return; // another writer won
      obj.title = title;
      obj.summary = summary;
      await writeFileAtomic(file, JSON.stringify(obj));
      saved = true;
    });
    return saved;
  }

  async function runLoop() {
    for (;;) {
      if (stopped) return;
      const cand = await nextCandidate();
      if (!cand || stopped) return;
      const t0 = Date.now();
      const res = await analyze(cand);
      if (stopped) return;
      if (!res.ok) {
        const attempts = (failed.get(cand.key)?.attempts ?? 0) + 1;
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
        failed.set(cand.key, {
          attempts,
          nextTryAt: res.retryAt ? Math.max(Date.now() + delay, res.retryAt) : Date.now() + delay,
        });
        log.error?.(`[bggpt] ${cand.station.id}: analysis failed for ${cand.name}: ${res.error}`);
        continue;
      }
      const saved = await saveAnalysis(cand, res);
      failed.delete(cand.key);
      if (saved) {
        log.log?.(
          `[bggpt] ${cand.station.id}: analyzed ${cand.name} ` +
            `(${Math.round(cand.duration)}s audio, ${Date.now() - t0} ms) — "${res.title}"`
        );
      }
    }
  }

  return {
    // Start/continue draining the queue. No-op while already draining or
    // stopped; safe to call after every builder pass.
    kick() {
      if (!apiKey) {
        if (!missingLogged) {
          missingLogged = true;
          log.error?.('[bggpt] no API key (config bggpt.apiKey / BGGPT_API_KEY) — analysis disabled');
        }
        return;
      }
      if (running || stopped) return;
      running = true;
      runLoop()
        .catch((err) => log.error?.(`[bggpt] queue error: ${err?.stack ?? err}`))
        .finally(() => {
          running = false;
        });
    },
    stop() {
      stopped = true;
      if (inflight) inflight.abort();
    },
  };
}

export { extractJson };