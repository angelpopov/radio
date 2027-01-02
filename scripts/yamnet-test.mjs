// Golden-audio check for the YAMNet classifier.
//
// Runs a few recorded segments through the same decode → window → group
// pipeline the server uses and prints the top classes plus the resulting
// speech/music/other verdict. Expect speech-dominant stations to read
// "speech" and music stations "music"; a wrong verdict usually means the
// model file or class map got swapped (see fetch-model.sh SHAs).
//
// Usage: node scripts/yamnet-test.mjs [seg.ts ...]
//        (no args → middle segments of horizont, btv, nova-news)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const MODEL = path.join(ROOT, 'models', 'yamnet.onnx');
const MAP = path.join(ROOT, 'models', 'yamnet_class_map.csv');
const SR = 16000;
const YW = 16000; // 1 s window
const YH = 7680; // 0.48 s hop (keep in sync with server.js)

// keep in sync with server.js
const SPEECH_RE =
  /^(Speech|Child speech|Conversation|Narration|Monologue|Speech synthesizer|Shout|Children shouting|Whispering|Hubbub, speech|Male speech|Female speech|Lecture|Speech\b)/;
const MUSIC_KW = [
  'music', 'musical', 'singing', 'song', 'rapping', 'hip hop', 'rock', 'metal',
  'punk', 'jazz', 'disco', 'funk', 'reggae', 'country', 'swing music', 'blues',
  'soul', 'folk', 'opera', 'classical', 'techno', 'trance', 'house music',
  'salsa', 'bluegrass', 'gospel', 'carnatic', 'bollywood', 'ambient', 'new-age',
  'electronica', 'dance music', 'a capella', 'beatbox', 'yodel', 'karaoke',
  'vocal', 'instrument', 'guitar', 'piano', 'drum', 'trumpet', 'saxophone',
  'violin', 'cello', 'flute', 'organ', 'accordion', 'harp', 'banjo', 'ukulele',
  'sitar', 'tuba', 'trombone', 'clarinet', 'harmonica', 'vibraphone',
  'bagpipes', 'xylophone', 'marimba', 'bowed string', 'plucked string', 'brass',
  'wind instrument', 'keyboard (musical)', 'synthesizer', 'chorus',
];
const MUSIC_NOT = /vocalization|bird song|bird call/;

function kindOf(name) {
  if (SPEECH_RE.test(name)) return 'speech';
  if (!MUSIC_NOT.test(name) && MUSIC_KW.some((k) => name.toLowerCase().includes(k)))
    return 'music';
  return 'other';
}

const ort = await import('onnxruntime-node');
const session = await ort.InferenceSession.create(MODEL);

const names = fs
  .readFileSync(MAP, 'utf8')
  .split('\n')
  .slice(1)
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => {
    const m = /^(\d+),([^,]+),([\s\S]+)$/.exec(l);
    return m ? m[3].replace(/^"|"$/g, '') : l;
  });
const groups = { speech: [], music: [], other: [] };
names.forEach((n, i) => groups[kindOf(n)].push(i));
console.log(
  `class map: ${names.length} classes → ${groups.speech.length} speech / ${groups.music.length} music / ${groups.other.length} other\n`
);

function decode(file) {
  const buf = execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', file,
     '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  const pcm = new Float32Array(Math.floor(buf.length / 2));
  for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(i * 2) / 32768;
  return pcm;
}

async function classify(file) {
  const pcm = decode(file);
  const acc = new Float64Array(names.length);
  let wins = 0;
  for (let off = 0; off + YW <= pcm.length; off += YH) {
    const out = await session.run({ waveform: new ort.Tensor('float32', pcm.subarray(off, off + YW), [YW]) });
    const s = out[session.outputNames[0]];
    const rows = s.dims.length > 1 ? s.dims[0] : 1;
    const per = s.dims.length > 1 ? s.dims[1] : s.dims[0];
    for (let w = 0; w < rows; w++)
      for (let c = 0; c < per; c++) acc[c] += s.data[w * per + c];
    wins += rows;
  }
  for (let c = 0; c < acc.length; c++) acc[c] /= Math.max(1, wins);
  let sp = 0, mu = 0, tot = 0;
  for (const c of groups.speech) sp += acc[c];
  for (const c of groups.music) mu += acc[c];
  for (const v of acc) tot += v;
  const ot = Math.max(0, tot - sp - mu);
  const kind = sp >= mu && sp >= ot ? 'speech' : mu >= ot ? 'music' : 'other';
  const top = [...acc.keys()].sort((a, b) => acc[b] - acc[a]).slice(0, 5);
  return { kind, scores: [sp, mu, ot], top: top.map((c) => `${names[c]} ${acc[c].toFixed(3)}`) };
}

// default samples: middle segment of three stations
let files = process.argv.slice(2);
if (files.length === 0) {
  for (const id of ['horizont', 'btv', 'nova-news']) {
    const dir = path.join(ROOT, 'buffer', id);
    try {
      const segs = fs.readdirSync(dir).filter((f) => /^seg_\d+\.ts$/.test(f)).sort();
      if (segs.length) files.push(path.join(dir, segs[Math.floor(segs.length / 2)]));
    } catch { /* station not recording yet */ }
  }
}

for (const f of files) {
  const t0 = Date.now();
  const r = await classify(f);
  const ms = Date.now() - t0;
  console.log(`${path.relative(ROOT, f)}  →  ${r.kind}   (speech ${r.scores[0].toFixed(2)} / music ${r.scores[1].toFixed(2)} / other ${r.scores[2].toFixed(2)}, ${ms} ms)`);
  for (const t of r.top) console.log(`    ${t}`);
}
