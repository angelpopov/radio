# Time-shifted radio

Records the last hour of a list of internet radio streams and serves them
through a web player with a scrubable timeline: listen live, or drag back up
to an hour to hear what was airplaying.

## Requirements

- **Node.js** (tested on v26; any recent version with ESM support)
- **ffmpeg** on `PATH` (the only external dependency — the server spawns one
  process per station; no transcoding, streams are copied as-is)

## Run

```sh
node server.js          # or: npm start
```

Then open <http://localhost:8787>. Segments land in `buffer/<station-id>/`;
to stop, kill the node process by PID (`pkill -f "node server.js"` also
matches the killing shell itself if you run it from a shell whose command
line contains that string — use `pgrep -f` to find the PID first).

Background start:

```sh
nohup setsid node server.js >> server.log 2>&1 & disown
```

## Configuration

### `config.json`

| Key            | Default  | Meaning                              |
| -------------- | -------- | ------------------------------------ |
| `port`         | `8787`   | HTTP listen port                     |
| `retentionSec` | `3600`   | DVR window per station (1 hour)      |
| `segmentSec`   | `10`     | MPEG-TS segment length               |
| `bufferDir`    | `buffer` | Where segments are written           |
| `webDir`       | `web`    | Static files (UI + vendored hls.js)  |
| `modelDir`     | `models` | YAMNet model + class map             |
| `labelWorkers` | `2`      | Parallel speech/music classifiers    |
| `chunkSec`     | `30`     | Chunk-builder cadence per station    |
| `sttMaxAudioSec` | `480`  | Max chunk audio transcribed per station per chunk-builder pass |
| `sttMaxChunks` | `3`      | Max chunks transcribed per station per pass |
| `sttHardChunkSec` | `1800` | Lone-oversized-chunk cap (a single chunk over the whole per-pass budget still gets its turn when it's the only candidate) |

### `stations.json`

Array of `{ "id", "label", "url", "lang" }`. The `id` is used for the buffer
directory and URL paths; `lang` picks the TinyASR model pack for chunk
transcription (see Chunking); editing this file requires a restart (no UI
station editing yet). Current list: Хоризонт, Зорана, Дарик, Епархийски глас,
bTV, Nova News, BBC, Радио 1, Радио Фокус.

## How it works

**Recording** — one supervised `ffmpeg` per station:

```
ffmpeg -i <stream url> -c copy -f segment -segment_format mpegts \
       -segment_time 10 \
       -segment_start_number <epoch%100000> buffer/<id>/seg_%06d.ts
```

On exit the supervisor restarts it with exponential backoff (1 s → 30 s cap,
reset after 2 min of uptime), so stream drops and 302 rotations recover on
their own. Stream timestamps are kept continuous across segments (`-reset_timestamps`
is deliberately omitted): resetting them made every segment start at the same
PTS, which made hls.js collapse newly appended MP3 fragments onto the previous
timeline and stall at segment boundaries. On a recorder restart the timestamp
sequence resets, so the playlist emits `#EXT-X-DISCONTINUITY` before the first
segment of the new era. `-segment_start_number` matters across restarts: the
muxer restarts numbering at 0 by default, which would overwrite survivors of
the previous run — epoch-seconds mod 100k is always ahead of anything written
in the last ~28 h while staying small enough for playlists.

**Wall-clock mapping** — each contiguous recording run (consecutive segment
numbers) is anchored at the mtime of its last settled segment and laid out
backwards in nominal `segmentSec` steps. That keeps the run contiguous in
wall time, playlist PDT and label bounds even when `ntpd` steps the system
clock forward (raw mtimes would otherwise leave fake 3–4 s holes). A segment
counts as settled once it's untouched for ≥2 s and non-empty. A recorder
restart starts a new seq run, preserving the real gap and emitting an HLS
discontinuity.

**Reaper** — every 15 s, deletes segments older than `retentionSec` + 2×
`segmentSec` (≈0.5 GB/hour total across all nine stations).

**Playback** — the server builds a sliding HLS playlist from the settled
segments, each tagged with `#EXT-X-PROGRAM-DATE-TIME` derived from its mtime.
The browser (vendored hls.js, no CDN) maps wall-clock time ↔ media time from
a seek-time anchor propagated during playback, so the custom hour-timeline
scrubber can seek to any point in the recorded window.

Notable hls.js settings in `web/app.js`:

- `liveMaxLatencyDuration: 7200` — without this, hls.js snaps the playhead
  back to the live edge whenever it falls >30 s behind, undoing every DVR
  seek. The LIVE button is the way back.
- `liveSyncDuration: 8` — keeps the steady-state gap to the server's live
  edge small enough for the LIVE badge's 30 s "at live" threshold.

**Speech/music labeling** — every settled segment is classified by
[YAMNet](https://www.tensorflow.org/audio/set) (AudioSet CNN, 521 classes,
run via `onnxruntime-node`) and folded into `speech` / `music` / `other`:

- Pipeline: the reaper feeds settled, unlabeled segments into a queue; two
  workers decode each to 16 kHz mono (`ffmpeg -vn -ac 1 -ar 16000`), run
  1 s windows at 0.24 s hop through the model, average the class scores and
  pick the winning group. ~0.25 s of inference per 10 s segment, ≈ half a
  core for all nine stations.
- Result lands in a JSON sidecar (`buffer/<id>/seg_NNNNNN.json`, ~200 B)
  with `{start, end, kind, scores}`; the reaper deletes sidecars alongside
  their segments, and the UI draws them as a colored band under the
  timeline. `/api/labels` serves each label with the segment's current
  normalized bounds (ignoring any stale start/end in the sidecar). Failed
  segments retry up to 3× then stay unlabeled (grey).
- On startup everything already on disk is re-queued (backfill) — segments
  that already have a sidecar are skipped, so restarts are cheap.

**Chunking** — `scripts/build-chunks.mjs` folds the sidecars into content
chunks, one file per chunk in `buffer/<id>/chunks/chunk_<round(start)>.json`:

```json
{"station":"bbc","id":7,"start":1798637907.073,"end":1798637937.073,
 "kind":"speech","duration":30,"seqs":[37779,37780,37781],
 "kinds":["speech","speech","speech"],
 "scores":[[0.529,0.266,0.106],[0.594,0.272,0.114],[0.535,0.202,0.127]],
 "text":"And what was it like to do an all-nighter? …"}
```

- Bounds are re-derived from the segment files through `lib/segments.mjs`
  (the same code `/api/…/labels` uses), **not** from the sidecars: a
  sidecar's `start`/`end` is stamped at classify time and goes stale after an
  NTP re-anchor (neighbours in one buffer drift up to ~9 s apart).
- Consecutive same-kind segments merge while the gap stays ≤ 1.5 s; a kind
  flip or a larger gap starts a new chunk.
- Runs shorter than 30 s are absorbed by their longer neighbour (the
  neighbour's kind wins, bounds stretch over the short run) so chunk
  coverage has no holes; `other` chunks are emitted like any kind. An
  absorbed run makes its chunk "mixed" — the chunk `kind` is the neighbour's,
  the per-segment truth stays in `kinds`/`scores`.
- After absorption, same-kind neighbours are merged again, with no gap check:
  stretching a neighbour over a folded stub can leave two same-kind runs
  back-to-back (a passage split by 10 s jingle labels), and after a recorder
  restart the two eras' bounds are anchored independently — the wall-clock
  distance between them is downtime plus anchoring/NTP noise, not a content
  boundary. Same kind either side of a hole is one passage.
- Writes are atomic (`.tmp` + rename) and **write-then-prune**: every chunk
  is rewritten first, untouched leftovers are deleted after, so a pass killed
  mid-run can never empty the directory. Unchanged chunks aren't rewritten
  (no mtime churn); a pass that changed nothing logs nothing.
- The server spawns it **per station, sequentially** every `chunkSec` (30 s):
  `node scripts/build-chunks.mjs --station <id>`, one child at a time, 120 s
  SIGKILL timeout per station (headroom for the transcription pass below), a
  skipped tick if a chain overruns, child SIGTERM'd on shutdown. Run it by
  hand for all stations with `node scripts/build-chunks.mjs` (`--dry-run`
  prints without writing; `--no-stt` skips transcription).

**Transcription** — stable `speech` chunks are transcribed in-pass with
[TinyASR](https://github.com/dkaraush/tinyasr) (Telegram's Whisper binding;
`uv tool install --python 3.12 --no-build tinyasr`, binary resolved via
`TINYASR_BIN` → `~/.local/bin/tinyasr` → PATH; missing binary logs one line
and the chain runs labels-only):

- Stability is free — the pass already reads each chunk's previous file, so
  "seqs unchanged" means the chunk stopped growing. A stable text-less speech
  chunk is a candidate; its segments are concatenated with ffmpeg
  (`-fflags +genpts`, which bridges recorder-restart holes) into a 16 kHz mono
  WAV in a temp dir and run through `tinyasr transcribe --model <pack>
  --json`. `text` lands on the chunk JSON via the atomic rename and carries
  forward across rewrites; a grown chunk drops its text and is transcribed
  again once it settles. An empty transcript is a final verdict (VAD found no
  speech), not a failure.
- The temp dir is shared by the whole pass, so each chunk gets its own WAV
  name and ffmpeg runs with `-y`: without it an existing output file triggers
  the overwrite prompt, the ignored stdin answers EOF, and ffmpeg **exits 0
  without writing** — the pass then silently re-transcribes the previous
  chunk's WAV onto every later candidate.
- Language → pack comes from the station's `lang` field (`bg` →
  `bg-sr-hr-bs-sl-mk`, `en` → `en-es-it-pt`).
- Budget: `sttMaxAudioSec` (480 s) + `sttMaxChunks` (3) per station pass,
  oldest first; a lone chunk over the budget still gets its turn up to
  `sttHardChunkSec` (1800 s) — the 4 h backlog drains gradually instead of
  stalling the chain. Measured ~15× realtime (bg) to ~30× (en) at 4 threads;
  a wedged `tinyasr` is SIGKILL'd after 95 s and retried on a later pass.

Fetch the model once (gitignored, SHA-256 pinned):

```sh
./fetch-model.sh    # ~16 MB → models/yamnet.onnx + class map
```

Without the model the server logs one line and runs label-free (grey band);
`node scripts/yamnet-test.mjs [seg.ts ...]` re-checks the pipeline against
golden audio (defaults to the middle segment of horizont/btv/nova-news and
prints top classes + verdict).

## HTTP API

| Route                          | Description                                   |
| ------------------------------ | --------------------------------------------- |
| `GET /api/stations`            | `{id, label, url, state, pid, recordedSec, retentionSec, window: {from, to}, lastError}` |
| `GET /api/stations/:id/segments` | `{id, from, to, liveAt, segments: [{seq, url, start, end}]}` (epoch seconds) |
| `GET /api/stations/:id/labels` | `{id, from, to, labels: [{seq, start, end, kind}]}` — `kind` ∈ speech/music/other |
| `GET /api/stations/:id/chunks` | `{id, from, to, chunks: [{start, end, kind, text?}]}` — sorted by start; slimmed for the browser: the heavy per-segment arrays (`seqs`/`kinds`/`scores`) and full transcripts stay in the chunk JSON on disk, `text` is a ≤100-char excerpt appearing on stable speech chunks once transcribed |
| `GET /hls/:id/playlist.m3u8`   | Sliding playlist with PDT tags                 |
| `GET /hls/:id/seg_NNNNNN.ts`   | Segment files                                  |

`state` is one of `recording`, `starting`, `error`.

## Web UI

- Station list with live status dots (polled every 5 s)
- Play/pause, volume
- Draggable hour timeline with wall-clock cursor; drag to seek anywhere in
  the recorded window
- Speech/music band under the timeline (amber = speech, blue = music,
  grey = other/unknown), refreshed with the 5 s poll
- Chunk table (speech/music/other runs with start/end/duration) — rendered
  from `/api/stations/:id/chunks` when the chunk builder has produced any,
  else merged client-side from the labels with the same 1.5 s rule; clicking
  a row seeks to the beginning of that chunk and starts playback. The row for
  the chunk under the playhead is highlighted while playing, and each row's
  duration bar is proportional to the chunk's length. Chunks with a
  transcript get a second row under them (two-line clamp, click to expand;
  the open state survives the 5 s re-render); the row tooltip is the clipped
  transcript text itself (others show the seek hint)
- LIVE button — server-anchored jump back to the edge; lights up when within
  30 s of live
- Deep links: `/?station=<id>` auto-selects a station

## Station quirks

- **Зорана** delivers audio ~5–10 s after connect (silence at stream start).
- **Nova News** and **Радио 1** are 302 redirects to streamtheworld edges;
  the supervisor's restart-on-rotation handles address changes.
- **BBC** has periodic daily cutouts; the playlist simply has a PDT hole
  there (segments are bounded nominally, so no stretched EXTINFs).
- **Епархийски глас** must use the `jump.bg:2199` proxy URL — the origin
  server's TLS cert is expired.

## Implementation notes

- **Segment ordering is by mtime, not seq.** Every ffmpeg launch numbers
  its segments from `epoch seconds mod 100000` (`-segment_start_number`),
  so a restart renumbers and eras interleave in seq space. Wall-clock order
  (mtime) is what the playlist, hls.js and the DVR care about; seq is only
  a filename/sidecar identity.
- **Segment bounds are normalized per consecutive-seq run**: the last
  settled segment's mtime anchors the run's end, and every segment in the run
  gets a fixed `segmentSec` width back-to-back. Chaining raw mtimes used to
  stretch one segment over a whole recording gap / NTP step (4-minute
  `EXTINF`s and backwards PDT jumps, hls.js stalled mid-DVR); using raw
  `end = mtime, start = end − 10 s` left 3–4 s holes whenever ntpd stepped
  the clock. Seq jumps still preserve the real gap between recording runs.
- **Wall time propagates from a seek anchor, not from the fragment list.**
  hls.js renumbers fragments on level updates — the whole DVR window can
  slide under a stationary playhead (same PDTs, new media origin) — which
  corrupts PDT lookups made later; the slider handle jumped ~50 min into the
  past. Instead the app records a `{ct, wall}` correspondence at every
  seek/live jump and propagates it exactly during 1× playback; a playhead
  jump >2.5 s between frames (an hls.js yank to live) re-anchors from the
  fragment list.

## Troubleshooting

- **A station stuck in `error`** — check `lastError` in `/api/stations` and
  the URL in a browser: `ffplay <url>` or `curl -sI <url>`.
- **`ffmpeg -version` hangs or prints nothing** — check for a shadowing fake
  in `/usr/local/bin` (it precedes `/usr/bin` on PATH). One was found here:
  an 18-byte `echo ; sleep 10h` script. Backed up to
  `/tmp/opencode/ffmpeg.fake.bak`; the real one is the apt package
  (6.1.1-3ubuntu5).
- **Disk usage** — segments are the whole budget: bitrate × 3600 s per
  station (56–320 kbps streams → ~0.5 GB/hour total). Shrink `retentionSec`
  to trim.
- **Headless testing** — `scripts/cdp-labels-test.mjs` (label bands + DVR
  seek), `scripts/cdp-chunks-test.mjs [station]` (chunk table from the
  endpoint, transcript rows, row click seek) and `scripts/cdp-stall-test.mjs`
  (playlist shape, slider click, 45 s playback-from-the-past, goLive) drive
  Chrome via CDP and assert against the page's `audio`/`hls`/`win` globals.
  Run from the project directory (Chrome must be on PATH).