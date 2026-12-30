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

### `stations.json`

Array of `{ "id", "label", "url" }`. The `id` is used for the buffer directory
and URL paths; editing this file requires a restart (no UI station editing
yet). Current list: Хоризонт, Зорана, Дарик, Епархийски глас, bTV, Nova News,
BBC, Радио 1, Радио Фокус.

## How it works

**Recording** — one supervised `ffmpeg` per station:

```
ffmpeg -i <stream url> -c copy -f segment -segment_format mpegts \
       -segment_time 10 -reset_timestamps 1 \
       -segment_start_number <epoch%100000> buffer/<id>/seg_%06d.ts
```

On exit the supervisor restarts it with exponential backoff (1 s → 30 s cap,
reset after 2 min of uptime), so stream drops and 302 rotations recover on
their own. `-segment_start_number` matters across restarts: the muxer
restarts numbering at 0 by default, which would overwrite survivors of the
previous run — epoch-seconds mod 100k is always ahead of anything written in
the last ~28 h while staying small enough for playlists.

**Wall-clock mapping** — segment boundaries come from file mtimes: a segment
*ends* when ffmpeg finished writing it and *starts* where the previous one
ended. A segment counts as settled once it's untouched for ≥2 s and non-empty.
Gaps in recording (station down, restart) simply become one long segment.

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
  timeline. Failed segments retry up to 3× then stay unlabeled (grey).
- On startup everything already on disk is re-queued (backfill) — segments
  that already have a sidecar are skipped, so restarts are cheap.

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
- **Segment bounds are nominal** (`end = mtime`, `start = end − 10 s`), not
  chained to the previous segment's mtime. Chaining used to stretch one
  segment over a whole recording gap — with eras interleaved that produced
  4-minute `EXTINF`s and backwards PDT jumps, and hls.js stalled mid-DVR.
  Holes between eras now just drop out of the timeline.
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
  seek) and `scripts/cdp-stall-test.mjs` (playlist shape, slider click,
  45 s playback-from-the-past, goLive) drive Chrome via CDP and assert
  against the page's `audio`/`hls`/`win` globals. Run from the project
  directory (Chrome must be on PATH).