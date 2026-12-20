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
// The kickflip flick and catch happen in a fraction of a second, so pack
// frames tighter: about 58 ms apart instead of about 94 ms.
const DENSE_BY_TRICK = { kickflip: { window: 1.4, frames: 24 } };
const OVERVIEW_FRAMES = 6;
const MAX_SIDE = 768;           // longest side of frames sent to the model

function run(bin, args, { binary = false, withStderr = false } = {}) {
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
      const body = binary ? buf : buf.toString();
      resolve(withStderr ? { body, stderr: err } : body);
    });
  });
}

async function probe(file) {
  const json = await run(ffprobePath, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,start_time,duration,nb_frames:format=duration,start_time',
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
  // prefer the video stream's own length; container length can include a start offset
  let duration = Number(s.duration) || Number(info.format && info.format.duration) || 0;
  // content length from the frame count, when known, is the safest bound for picking frames
  const counted = Number(s.nb_frames) && fps ? Number(s.nb_frames) / fps : 0;
  // players show time from 0; some phone files start their clock later
  const start = Number(s.start_time ?? info.format?.start_time) || 0;
  const content = counted ? Math.min(duration - start > 0 ? duration - start : duration, counted) : Math.max(0, duration - start);
  return { width: s.width, height: s.height, fps: Math.round(fps * 10) / 10, duration, start, content: content || duration };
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

async function grabFramesSinglePass(file, picked, dir, start = 0) {
  // One decode pass. The select expression walks through the requested times
  // and keeps the first real frame at or after each one. showinfo reports the
  // actual time of every kept frame, so labels match what the model sees.
  let selectExpr = '0';
  for (let i = picked.length - 1; i >= 0; i--) {
    selectExpr = `if(eq(ld(0),${i})*gte(t,${(picked[i].t + start).toFixed(3)}),st(0,${i + 1}),${selectExpr})`;
  }
  const scale = `scale='if(gt(iw,ih),${MAX_SIDE},-2)':'if(gt(iw,ih),-2,${MAX_SIDE})'`;
  const stopAt = (picked[picked.length - 1].t + start + 0.5).toFixed(3);
  const pattern = path.join(dir, 'f_%03d.jpg');
  const { stderr } = await run(ffmpegPath, [
    '-hide_banner', '-nostats', '-v', 'info', '-i', file, '-to', stopAt,
    '-vf', `select='${selectExpr}',showinfo,${scale}`,
    '-fps_mode', 'vfr', '-q:v', '4', '-y', pattern,
  ], { withStderr: true });
  const times = [...stderr.matchAll(/Parsed_showinfo[^\n]*?pts_time:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  const files = fs.readdirSync(dir).filter((f) => /^f_\d+\.jpg$/.test(f)).sort();

  // Any mismatch means a label could point at the wrong frame: redo safely.
  if (files.length !== picked.length || times.length !== picked.length) {
    return grabFramesIndividually(file, picked, dir, start);
  }
  return picked.map((x, i) => ({
    t: Math.round(times[i] * 100) / 100, // player time
    kind: x.kind,
    jpeg: fs.readFileSync(path.join(dir, files[i])),
  }));
}

async function grabFramesIndividually(file, picked, dir, start = 0) {
  const frames = [];
  for (let i = 0; i < picked.length; i += 6) {
    const batch = picked.slice(i, i + 6);
    frames.push(...await Promise.all(batch.map(async (x, j) => ({
      t: Math.round((x.t + start) * 100) / 100, // -ss is content time; label in player time
      kind: x.kind,
      jpeg: await grabFrame(file, x.t, path.join(dir, `one_${i + j}.jpg`)),
    }))));
  }
  return frames;
}

/**
 * Extract the frames the model will see.
 * Returns { meta, peak_s, frames: [{ t, kind, jpeg: Buffer }] }
 */
async function extractFrames(file, { trick } = {}) {
  const { window: DENSE_W, frames: DENSE_N } = DENSE_BY_TRICK[trick] || { window: DENSE_WINDOW_S, frames: DENSE_FRAMES };
  const meta = await probe(file);
  if (!meta.duration) throw new Error('Could not read video duration');
  const diffs = await motionProfile(file);
  const peak = findPeak(diffs, meta.duration);

  const end = Math.max(0, meta.content - 0.05); // content-relative; player time = this + meta.start
  let wStart = Math.max(0, peak - DENSE_W / 2);
  let wEnd = Math.min(end, wStart + DENSE_W);
  wStart = Math.max(0, wEnd - DENSE_W);

  const times = [];
  for (let i = 0; i < OVERVIEW_FRAMES; i++) {
    times.push({ t: (end * (i + 0.5)) / OVERVIEW_FRAMES, kind: 'overview' });
  }
  const step = (wEnd - wStart) / (DENSE_N - 1 || 1);
  for (let i = 0; i < DENSE_N; i++) {
    times.push({ t: wStart + step * i, kind: 'dense' });
  }
  // drop overview frames that duplicate dense ones, then sort by time
  const dense = times.filter((x) => x.kind === 'dense');
  const picked = times
    .filter((x) => x.kind === 'dense' || !dense.some((d) => Math.abs(d.t - x.t) < step / 2))
    .sort((a, b) => a.t - b.t);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-'));
  try {
    const frames = await grabFramesSinglePass(file, picked, dir, meta.start);
    return { meta, peak_s: Math.round((peak + meta.start) * 100) / 100, frames };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { extractFrames, probe, findPeak };
