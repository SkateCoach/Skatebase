// SkateBase server: serves the mobile page and runs one analysis per upload.
// The API key stays here, never in the browser. Uploaded clips are deleted
// as soon as the analysis finishes.

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeVideo, TRICKS } = require('./lib/analyze');
const { probe } = require('./lib/frames');

const PORT = process.env.PORT || 3000;
const MAX_MB = 80;
const MAX_SECONDS = 20;               // 10 s recordings; uploads may be slow-motion exports
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 20);
const DATA_DIR = path.join(__dirname, 'data');
const LOG_FILE = path.join(DATA_DIR, 'analyses.jsonl');

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('ANTHROPIC_API_KEY is not set. Add it in Replit Secrets before analyzing.');
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '16kb' }));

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
      const id = crypto.randomUUID();
      const usage = out.debug?.usage || {};
      const tokens = (usage.input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0)
        + (usage.cache_read_input_tokens || 0)
        + (usage.output_tokens || 0);
      const entry = {
        id,
        time: new Date().toISOString(),
        trick,
        stance,
        outcome: out.result.outcome ?? null,
        primary_mistake_id: out.result.primary_mistake?.id ?? null,
        confidence: out.result.confidence ?? null,
        cue: out.result.cue ?? null,
        total_ms: out.debug?.total_ms ?? null,
        tokens,
      };
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
      } catch (logErr) {
        console.error('failed to log analysis:', logErr);
      }
      console.log(JSON.stringify({ at: entry.time, id, trick, ...out.debug, outcome: out.result.outcome, primary: out.result.primary_mistake?.id ?? null }));
      res.json({ id, ...out });
    } catch (e) {
      console.error('analysis failed:', e);
      res.status(502).json({ error: 'The analysis failed. Your clip was not counted. Please try again.' });
    } finally {
      cleanup();
    }
  });
});

app.post('/api/feedback', (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
  const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback.toLowerCase().trim() : '';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
  if (!id || !['yes', 'partly', 'no'].includes(feedback)) {
    return res.status(400).json({ error: 'Invalid feedback.' });
  }
  if (!fs.existsSync(LOG_FILE)) return res.status(404).json({ error: 'Analysis not found.' });
  const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
  let found = false;
  const updated = lines.map((line) => {
    try {
      const row = JSON.parse(line);
      if (row.id === id) {
        found = true;
        row.feedback = feedback;
        if (note) row.note = note;
        else delete row.note;
        row.feedback_time = new Date().toISOString();
        return JSON.stringify(row);
      }
    } catch {}
    return line;
  });
  if (!found) return res.status(404).json({ error: 'Analysis not found.' });
  fs.writeFileSync(LOG_FILE, `${updated.join('\n')}\n`);
  res.json({ ok: true });
});

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function checkReviewAuth(req, res) {
  const secret = process.env.REVIEW_PASSWORD || process.env.REVIEW_SECRET || '';
  if (!secret) {
    res.status(503).send('Review page is not configured. Set REVIEW_PASSWORD in Secrets.');
    return false;
  }
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    const a = Buffer.from(pass);
    const b = Buffer.from(secret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="SkateBase Review"');
  res.status(401).send('Authentication required.');
  return false;
}

app.get('/review', (req, res) => {
  if (!checkReviewAuth(req, res)) return;
  const rows = [];
  if (fs.existsSync(LOG_FILE)) {
    for (const line of fs.readFileSync(LOG_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
  }
  rows.reverse();
  const count = rows.length;
  const rated = rows.filter((r) => ['yes', 'partly', 'no'].includes(r.feedback));
  const yesCount = rated.filter((r) => r.feedback === 'yes').length;
  const noCount = rated.filter((r) => r.feedback === 'no').length;
  const pctYes = rated.length ? Math.round((yesCount / rated.length) * 100) : 0;
  const pctNo = rated.length ? Math.round((noCount / rated.length) * 100) : 0;
  const timed = rows.filter((r) => typeof r.total_ms === 'number');
  const avgSec = timed.length ? `${(timed.reduce((s, r) => s + r.total_ms, 0) / timed.length / 1000).toFixed(1)} s` : '—';

  const itemsHtml = rows.length ? rows.map((r) => `
    <tr>
      <td>${esc((r.time || '').replace('T', ' ').slice(0, 16))}</td>
      <td>${esc(r.trick)}${r.stance ? ` <span class="muted">(${esc(r.stance)})</span>` : ''}</td>
      <td>${esc(r.outcome || '—')}</td>
      <td>${esc(r.primary_mistake_id || '—')}</td>
      <td>${esc(r.confidence || '—')}</td>
      <td><span class="pill ${esc(r.feedback || '')}">${esc(r.feedback || '—')}</span></td>
      <td>${esc(r.note || '')}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="muted">No analyses logged yet.</td></tr>';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SkateBase Review</title>
<style>
  :root { --bg:#121316; --card:#1c1e22; --line:#2c2f35; --text:#f2f2f0; --muted:#9a9ea6; --accent:#e4ff3d; --good:#5fd38a; --warn:#ffb547; --bad:#ff6b5e; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px 16px 40px; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, sans-serif; max-width: 1000px; margin-inline: auto; }
  h1 { margin: 0 0 14px; font-size: 24px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; }
  .stat .k { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .stat .v { font-size: 24px; font-weight: 700; margin-top: 4px; }
  .wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
  table { width: 100%; border-collapse: collapse; min-width: 680px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  tr:last-child td { border-bottom: 0; }
  .muted { color: var(--muted); }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 13px; font-weight: 600; text-transform: capitalize; }
  .pill.yes { background: var(--good); color: #0d2416; }
  .pill.partly { background: var(--warn); color: #2b1a00; }
  .pill.no { background: var(--bad); color: #2a0804; }
</style>
</head>
<body>
  <h1>SkateBase Review</h1>
  <div class="stats">
    <div class="stat"><div class="k">Analyses</div><div class="v">${count}</div></div>
    <div class="stat"><div class="k">Yes</div><div class="v">${pctYes}%</div></div>
    <div class="stat"><div class="k">No</div><div class="v">${pctNo}%</div></div>
    <div class="stat"><div class="k">Avg time</div><div class="v">${esc(avgSec)}</div></div>
  </div>
  <div class="wrap">
    <table>
      <thead><tr><th>Time (UTC)</th><th>Trick</th><th>Outcome</th><th>Mistake</th><th>Confidence</th><th>Feedback</th><th>Note</th></tr></thead>
      <tbody>${itemsHtml}</tbody>
    </table>
  </div>
</body>
</html>`);
});

app.get('/api/health', (req, res) => res.json({ ok: true, key: Boolean(process.env.ANTHROPIC_API_KEY) }));

app.listen(PORT, '0.0.0.0', () => console.log(`SkateBase running on port ${PORT}`));
