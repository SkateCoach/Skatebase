// Frame extraction for one trick attempt.
// Strategy: measure motion across the clip at low resolution, find the
// moment of peak motion (pop / air), then pull dense frames around it plus a
// few overview frames for setup and landing. Every frame carries its exact
// timestamp so the AI can cite moments in the clip.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;

const MOTION_FPS = 15;          // sampling rate for motion profile
const MOTION_SIZE = 96;         // motion frames are 96x96 grayscale
const DENSE_WINDOW_S = 1.6;     // seconds of dense frames around the peak
const DENSE_FRAMES = 18;
const OVERVIEW_FRAMES = 6;
const MAX_SIDE = 768;           // longest side of frames sent to the model

function run(bin, args, { binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${path.basename(bin)} exited ${code}: ${err.slice(-400)}`));
      const buf = Buffer.concat(out);
      resolve(binary ? buf : buf.toString());
    });
  });
}

async function probe(file) {
  const json = await run(ffprobePath, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate:format=duration',
    '-of', 'json', file,
  ]);
  const info = JSON.parse(json);
  const s = (info.streams || [])[0];
  if (!s) throw new Error('No video stream found');
  const rate = (r) => {
    if (!r || r === '0/0') return 0;
    const [a, b] = r.split('/').map(Number);
    return b ? a / b : a;
  };
  const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate);
  const duration = Number(info.format && info.format.duration) || 0;
  return { width: s.width, height: s.height, fps: Math.round(fps * 10) / 10, duration };
}

async function motionProfile(file) {
  const raw = await run(ffmpegPath, [
    '-v', 'error', '-i', file,
    '-vf', `fps=${MOTION_FPS},scale=${MOTION_SIZE}:${MOTION_SIZE},format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ], { binary: true });
  const frameSize = MOTION_SIZE * MOTION_SIZE;
  const n = Math.floor(raw.length / frameSize);
  const diffs = [0];
  for (let i = 1; i < n; i++) {
    let sum = 0;
    const a = (i - 1) * frameSize;
    const b = i * frameSize;
    for (let j = 0; j < frameSize; j++) sum += Math.abs(raw[b + j] - raw[a + j]);
    diffs.push(sum / frameSize);
  }
  return diffs; // diffs[i] = motion between frame i-1 and i, at t = i / MOTION_FPS
}

function findPeak(diffs, duration) {
  if (diffs.length < 3) return duration / 2;
  // smooth over 3 samples so one noisy frame does not win
  let best = 0;
  let bestI = Math.floor(diffs.length / 2);
  for (let i = 1; i < diffs.length - 1; i++) {
    const v = diffs[i - 1] + diffs[i] + diffs[i + 1];
    if (v > best) { best = v; bestI = i; }
  }
  return bestI / MOTION_FPS;
}

async function grabFrame(file, t, outPath) {
  const scale = `scale='if(gt(iw,ih),${MAX_SIDE},-2)':'if(gt(iw,ih),-2,${MAX_SIDE})'`;
  await run(ffmpegPath, [
    '-v', 'error', '-ss', t.toFixed(3), '-i', file,
    '-frames:v', '1', '-vf', scale, '-q:v', '4', '-y', outPath,
  ]);
  return fs.readFileSync(outPath);
}

async function grabFramesSinglePass(file, picked, dir) {
  let selectExpr = '0';
  for (let i = picked.length - 1; i >= 0; i--) {
    selectExpr = `if(eq(ld(0),${i})*gte(t,${picked[i].t.toFixed(3)}),st(0,${i + 1}),${selectExpr})`;
  }
  const scale = `scale='if(gt(iw,ih),${MAX_SIDE},-2)':'if(gt(iw,ih),-2,${MAX_SIDE})'`;
  const stopAt = (picked[picked.length - 1].t + 0.5).toFixed(3);
  const pattern = path.join(dir, 'f_%03d.jpg');
  await run(ffmpegPath, [
    '-v', 'error', '-i', file, '-to', stopAt,
    '-vf', `select='${selectExpr}',${scale}`,
    '-fps_mode', 'vfr', '-q:v', '4', '-y', pattern,
  ]);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort();
  const frames = [];
  for (let i = 0; i < picked.length; i++) {
    const x = picked[i];
    const jpeg = i < files.length
      ? fs.readFileSync(path.join(dir, files[i]))
      : await grabFrame(file, x.t, path.join(dir, `fallback_${i}.jpg`));
    frames.push({
      t: Math.round(x.t * 100) / 100,
      kind: x.kind,
      jpeg,
    });
  }
  return frames;
}

/**
 * Extract the frames the model will see.
 * Returns { meta, peak_s, frames: [{ t, kind, jpeg: Buffer }] }
 */
async function extractFrames(file) {
  const meta = await probe(file);
  if (!meta.duration) throw new Error('Could not read video duration');
  const diffs = await motionProfile(file);
  const peak = findPeak(diffs, meta.duration);

  const end = Math.max(0, meta.duration - 0.05);
  let wStart = Math.max(0, peak - DENSE_WINDOW_S / 2);
  let wEnd = Math.min(end, wStart + DENSE_WINDOW_S);
  wStart = Math.max(0, wEnd - DENSE_WINDOW_S);

  const times = [];
  for (let i = 0; i < OVERVIEW_FRAMES; i++) {
    times.push({ t: (end * (i + 0.5)) / OVERVIEW_FRAMES, kind: 'overview' });
  }
  const step = (wEnd - wStart) / (DENSE_FRAMES - 1 || 1);
  for (let i = 0; i < DENSE_FRAMES; i++) {
    times.push({ t: wStart + step * i, kind: 'dense' });
  }
  // drop overview frames that duplicate dense ones, then sort by time
  const dense = times.filter((x) => x.kind === 'dense');
  const picked = times
    .filter((x) => x.kind === 'dense' || !dense.some((d) => Math.abs(d.t - x.t) < step / 2))
    .sort((a, b) => a.t - b.t);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-'));
  try {
    const frames = await grabFramesSinglePass(file, picked, dir);
    return { meta, peak_s: Math.round(peak * 100) / 100, frames };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { extractFrames, probe };
