// TrickLab server: serves the web app, the API for the iPhone app, and runs one analysis per upload.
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
const store = require('./lib/store');
const { MODEL } = require('./lib/analyze');

const PORT = process.env.PORT || 3000;
const MAX_MB = 80;
const MAX_SECONDS = 20;               // 10 s recordings; uploads may be slow-motion exports
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 20);
const IDEMPOTENCY_TTL_MS = 15 * 60_000;
const API_VERSION = 1;
const aiConfigured = () => Boolean(process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY);

if (!aiConfigured()) {
  console.warn('No Anthropic credentials found. Enable Replit AI Integrations (Anthropic) or set ANTHROPIC_API_KEY.');
}

// Same clip sent twice (retry after a dropped connection) returns the first
// result instead of paying for a second analysis. Kept in memory for 15 min.
const idem = new Map(); // key -> { at, promise }
function idemGet(key) {
  const hit = key && idem.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > IDEMPOTENCY_TTL_MS) { idem.delete(key); return null; }
  return hit.promise;
}
function idemSet(key, promise) {
  if (!key) return;
  idem.set(key, { at: Date.now(), promise });
  promise.catch(() => idem.delete(key)); // failures may be retried for real
  if (idem.size > 500) for (const [k, v] of idem) if (Date.now() - v.at > IDEMPOTENCY_TTL_MS) idem.delete(k);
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

      const idemKey = typeof req.body.idempotency_key === 'string' ? req.body.idempotency_key.slice(0, 100) : '';
      const source = req.body.source === 'ios' ? 'ios' : 'web';
      // the fix from the skater's last try, so this analysis can say whether it happened
      const prevId = typeof req.body.previous_mistake_id === 'string' ? req.body.previous_mistake_id.trim().slice(0, 10) : '';
      const previous = prevId ? { mistake_id: prevId, cue: String(req.body.previous_cue || '').slice(0, 200) } : null;
      const cached = idemGet(idemKey);
      if (cached) return res.json(await cached);

      const work = runAnalysis(file, { trick, stance, source, previous });
      idemSet(idemKey, work);
      res.json(await work);
    } catch (e) {
      console.error('analysis failed:', e);
      res.status(502).json({ error: 'The analysis failed. Your clip was not counted. Please try again.' });
    } finally {
      cleanup();
    }
  });
});

async function runAnalysis(file, { trick, stance, source, previous }) {
      const out = await analyzeVideo(file, { trick, stance, previous });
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
        input_tokens: usage.input_tokens ?? null,
        output_tokens: usage.output_tokens ?? null,
        tokens,
        source,
        followup_applied: out.result.followup?.applied ?? null,
      };
      try {
        await store.addAnalysis(entry);
      } catch (logErr) {
        console.error('failed to log analysis:', logErr);
      }
      console.log(JSON.stringify({ at: entry.time, id, trick, source, ...out.debug, outcome: out.result.outcome, primary: out.result.primary_mistake?.id ?? null }));
      return { api_version: API_VERSION, id, ...out };
}

app.post('/api/feedback', (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
  const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback.toLowerCase().trim() : '';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
  if (!id || !['yes', 'partly', 'no'].includes(feedback)) {
    return res.status(400).json({ error: 'Invalid feedback.' });
  }
  store.setFeedback(id, feedback, note)
    .then((found) => (found ? res.json({ ok: true }) : res.status(404).json({ error: 'Analysis not found.' })))
    .catch((e) => { console.error('feedback failed:', e); res.status(500).json({ error: 'Could not save feedback.' }); });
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
  res.setHeader('WWW-Authenticate', 'Basic realm="TrickLab Review"');
  res.status(401).send('Authentication required.');
  return false;
}

app.get('/review', async (req, res) => {
  if (!checkReviewAuth(req, res)) return;
  let rows = [];
  try { rows = await store.listAnalyses(500); } catch (e) { console.error('review load failed:', e); }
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
      <td>${esc(r.followup_applied || '—')}</td>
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
<title>TrickLab Review</title>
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
  <h1>TrickLab Review</h1>
  <div class="stats">
    <div class="stat"><div class="k">Analyses</div><div class="v">${count}</div></div>
    <div class="stat"><div class="k">Yes</div><div class="v">${pctYes}%</div></div>
    <div class="stat"><div class="k">No</div><div class="v">${pctNo}%</div></div>
    <div class="stat"><div class="k">Avg time</div><div class="v">${esc(avgSec)}</div></div>
  </div>
  <div class="wrap">
    <table>
      <thead><tr><th>Time (UTC)</th><th>Trick</th><th>Outcome</th><th>Mistake</th><th>Last fix applied</th><th>Confidence</th><th>Feedback</th><th>Note</th></tr></thead>
      <tbody>${itemsHtml}</tbody>
    </table>
  </div>
</body>
</html>`);
});

app.get('/api/health', async (req, res) => res.json({
  ok: true, api_version: API_VERSION, model: MODEL, ai_configured: aiConfigured(), storage: store.mode(), db: await store.health(),
}));

app.get('/privacy', (req, res) => sendPage(res, 'TrickLab privacy policy', PRIVACY_HTML()));
app.get('/support', (req, res) => sendPage(res, 'TrickLab support', SUPPORT_HTML()));

const contactLine = () => (process.env.SUPPORT_EMAIL
  ? `<p>Contact: <a href="mailto:${esc(process.env.SUPPORT_EMAIL)}">${esc(process.env.SUPPORT_EMAIL)}</a></p>`
  : '<p>Contact: use the support link on the TrickLab App Store page.</p>');

const PRIVACY_HTML = () => `
<h1>TrickLab privacy policy</h1>
<p class="muted">Last updated December 19, 2026</p>
<h2>What we collect</h2>
<p>When you ask for an analysis, the app uploads the one video clip you chose, plus the trick and stance you picked. If you rate a result, we keep your Yes, Partly or No answer and any note you typed.</p>
<p>TrickLab has no accounts. We do not collect your name, email, contacts, location or device identifiers, and we do not use advertising or tracking.</p>
<h2>How the clip is used</h2>
<p>Our server pulls about 24 still frames from your clip and sends those frames, with the trick and stance, to Claude, an AI model made by Anthropic, PBC, through Replit's AI service. Claude returns the coaching you see. The app asks your permission before the first time this happens, and you can withdraw it in Settings.</p>
<p>The video and the frames are deleted from our server as soon as the analysis finishes. We do not use your clip to train AI models.</p>
<h2>What we keep</h2>
<p>We keep the text result of each analysis (trick, outcome, the fix, confidence, timing) and any rating you gave, without your name or account, to measure and improve coaching quality.</p>
<p>The app also keeps your trick, stance and consent choice on your phone. Deleting the app removes them.</p>
<h2>Sharing</h2>
<p>We do not sell or rent data. The only outside services that handle your data are Replit (hosting and AI access) and Anthropic (analysis), and only to provide the coaching.</p>
<h2>Children</h2>
<p>TrickLab is not directed at children under 13. If you are under 13, ask a parent or guardian to use it with you.</p>
<h2>Contact</h2>
${contactLine()}`;

const SUPPORT_HTML = () => `
<h1>TrickLab support</h1>
<p>TrickLab reviews a short clip of your ollie or kickflip and gives you one fix and one drill.</p>
<h2>Getting a good analysis</h2>
<ul>
<li>Film from the side, low, about knee height.</li>
<li>Keep your whole body and the whole board in frame from setup to landing.</li>
<li>One try per clip, 10 seconds or less.</li>
</ul>
<h2>Something went wrong</h2>
<p>If an analysis fails, tap Retry. A failed analysis is never counted. If the app says it can't judge a clip, film again using the tips above.</p>
<h2>Contact</h2>
${contactLine()}
<p><a href="/privacy">Privacy policy</a></p>`;

function sendPage(res, title, body) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>
body{margin:0 auto;max-width:680px;padding:24px 18px 48px;background:#131416;color:#F4F4F5;font:16px/1.55 system-ui,-apple-system,sans-serif}
h1{font-size:28px;margin:0 0 6px}h2{font-size:18px;margin:26px 0 6px}a{color:#E5FF49}.muted{color:#A1A1AA}li{margin:4px 0}
</style></head><body>${body}</body></html>`);
}

store.init()
  .catch((e) => console.error('database init failed, using file storage:', e.message))
  .finally(() => app.listen(PORT, '0.0.0.0', () => console.log(`TrickLab running on port ${PORT} (storage: ${store.mode()})`)));
