// SkateBase server: serves the mobile page and runs one analysis per upload.
// The API key stays here, never in the browser. Uploaded clips are deleted
// as soon as the analysis finishes.

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeVideo, TRICKS } = require('./lib/analyze');
const { probe } = require('./lib/frames');

const PORT = process.env.PORT || 3000;
const MAX_MB = 80;
const MAX_SECONDS = 20;               // 10 s recordings; uploads may be slow-motion exports
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 20);

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('ANTHROPIC_API_KEY is not set. Add it in Replit Secrets before analyzing.');
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  dest: path.join(os.tmpdir(), 'skatebase-uploads'),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = /^video\//.test(file.mimetype) || /\.(mp4|mov|webm|m4v)$/i.test(file.originalname);
    cb(ok ? null : new Error('Please send a video file (mp4, mov or webm).'), ok);
  },
});

// simple in-memory rate limit per IP; enough for a private beta
const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (recent.length >= RATE_LIMIT_PER_HOUR) {
    return res.status(429).json({ error: 'Too many analyses this hour. Try again later.' });
  }
  recent.push(now);
  hits.set(ip, recent);
  next();
}

app.post('/api/analyze', rateLimit, (req, res) => {
  upload.single('video')(req, res, async (uploadErr) => {
    const file = req.file && req.file.path;
    const cleanup = () => { if (file) fs.rm(file, { force: true }, () => {}); };
    try {
      if (uploadErr) {
        const msg = uploadErr.code === 'LIMIT_FILE_SIZE' ? `Clip is over ${MAX_MB} MB. Trim it to the one attempt.` : uploadErr.message;
        return res.status(400).json({ error: msg });
      }
      if (!file) return res.status(400).json({ error: 'No video received.' });

      const trick = String(req.body.trick || '').toLowerCase();
      const stance = String(req.body.stance || 'regular').toLowerCase();
      if (!TRICKS.includes(trick)) return res.status(400).json({ error: 'Pick ollie or kickflip.' });

      let meta;
      try {
        meta = await probe(file);
      } catch {
        return res.status(400).json({ error: 'Could not read that video. Try recording again.' });
      }
      if (meta.duration > MAX_SECONDS) {
        return res.status(400).json({ error: `Clip is ${Math.round(meta.duration)} s. Trim it to one attempt, ${MAX_SECONDS} s or less.` });
      }
      if (meta.duration < 0.8) {
        return res.status(400).json({ error: 'Clip is too short to see an attempt.' });
      }

      const out = await analyzeVideo(file, { trick, stance });
      console.log(JSON.stringify({ at: new Date().toISOString(), trick, ...out.debug, outcome: out.result.outcome, primary: out.result.primary_mistake?.id ?? null }));
      res.json(out);
    } catch (e) {
      console.error('analysis failed:', e);
      res.status(502).json({ error: 'The analysis failed. Your clip was not counted. Please try again.' });
    } finally {
      cleanup();
    }
  });
});

app.get('/api/health', (req, res) => res.json({ ok: true, key: Boolean(process.env.ANTHROPIC_API_KEY) }));

app.listen(PORT, '0.0.0.0', () => console.log(`SkateBase running on port ${PORT}`));
