// Checks that frame extraction finds the trick moment and labels every frame
// with its real time. Uses synthetic clips, so no AI call and no real footage.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ffmpeg = require('ffmpeg-static');
const { extractFrames } = require('../lib/frames');

function makeClip(name, extraArgs = []) {
  const out = path.join(os.tmpdir(), name);
  // 5 s gray background; a white box moves only between 3.00 and 3.60 s
  execFileSync(ffmpeg, ['-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=gray:s=720x1280:d=5:r=30',
    '-f', 'lavfi', '-i', 'color=c=white:s=120x120:d=5:r=30',
    '-filter_complex', "[0][1]overlay=x='if(between(t,3.0,3.6),(t-3.0)*900,20)':y=600",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...extraArgs, '-y', out]);
  return out;
}

function check(r, offset = 0) {
  assert.ok(r.peak_s >= 2.9 + offset && r.peak_s <= 3.7 + offset, `peak ${r.peak_s} outside expected window`);
  assert.ok(r.frames.length >= 20, `only ${r.frames.length} frames`);
  for (let i = 1; i < r.frames.length; i++) {
    assert.ok(r.frames[i].t > r.frames[i - 1].t, `labels not increasing at ${i}`);
  }
  for (const f of r.frames) {
    // every label must land on a real 30 fps frame time
    const nearest = Math.round(f.t * 30) / 30;
    assert.ok(Math.abs(f.t - nearest) <= 0.02, `label ${f.t} is not a real frame time`);
    assert.ok(f.t >= offset && f.t <= 5 + offset, `label ${f.t} outside clip`);
    assert.ok(f.jpeg.length > 500, 'empty frame');
  }
}

test('finds the motion and labels frames with real times', async () => {
  const clip = makeClip('tl-test-a.mp4');
  check(await extractFrames(clip));
  fs.rmSync(clip, { force: true });
});

test('handles clips whose clock does not start at zero', async () => {
  const clip = makeClip('tl-test-b.mp4', ['-output_ts_offset', '1.5']);
  const r = await extractFrames(clip);
  check(r, 1.5); // players show the empty first 1.5 s, so labels shift with it
  fs.rmSync(clip, { force: true });
});
