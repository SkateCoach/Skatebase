// Storage for analysis logs and feedback.
// Uses PostgreSQL when DATABASE_URL is set (durable across redeploys).
// Falls back to data/analyses.jsonl when it is not, so local runs still work.

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const LOG_FILE = path.join(DATA_DIR, 'analyses.jsonl');

let pool = null;
let mode = 'file';

async function init() {
  if (!process.env.DATABASE_URL) {
    console.warn('DATABASE_URL not set: analysis logs go to data/analyses.jsonl and are lost on redeploy.');
    return;
  }
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  await pool.query(`CREATE TABLE IF NOT EXISTS analyses (
    id text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    trick text, stance text, outcome text, primary_mistake_id text, confidence text, cue text,
    total_ms integer, input_tokens integer, output_tokens integer, tokens integer,
    feedback text, note text, feedback_at timestamptz,
    source text
  )`);
  await pool.query('ALTER TABLE analyses ADD COLUMN IF NOT EXISTS followup_applied text');
  mode = 'db';
  await importJsonlOnce();
}

// one-time move of rows written before the database existed
async function importJsonlOnce() {
  if (!fs.existsSync(LOG_FILE)) return;
  let moved = 0;
  for (const line of fs.readFileSync(LOG_FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      const res = await pool.query(
        `INSERT INTO analyses (id, created_at, trick, stance, outcome, primary_mistake_id, confidence, cue, total_ms, tokens, feedback, note, feedback_at, source)
         VALUES ($1, COALESCE($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, 'jsonl')
         ON CONFLICT (id) DO NOTHING`,
        [r.id, r.time || null, r.trick, r.stance, r.outcome, r.primary_mistake_id, r.confidence, r.cue,
          r.total_ms ?? null, r.tokens ?? null, r.feedback || null, r.note || null, r.feedback_time || null],
      );
      moved += res.rowCount;
    } catch (e) {
      console.error('skipped a jsonl row:', e.message);
    }
  }
  fs.renameSync(LOG_FILE, `${LOG_FILE}.imported`);
  console.log(`imported ${moved} analyses from jsonl into the database`);
}

async function addAnalysis(e) {
  if (mode === 'db') {
    await pool.query(
      `INSERT INTO analyses (id, created_at, trick, stance, outcome, primary_mistake_id, confidence, cue, total_ms, input_tokens, output_tokens, tokens, source, followup_applied)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [e.id, e.time, e.trick, e.stance, e.outcome, e.primary_mistake_id, e.confidence, e.cue,
        e.total_ms, e.input_tokens, e.output_tokens, e.tokens, e.source || null, e.followup_applied || null],
    );
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(LOG_FILE, `${JSON.stringify(e)}\n`);
}

async function setFeedback(id, feedback, note) {
  if (mode === 'db') {
    const r = await pool.query(
      'UPDATE analyses SET feedback = $2, note = $3, feedback_at = now() WHERE id = $1',
      [id, feedback, note || null],
    );
    return r.rowCount > 0;
  }
  if (!fs.existsSync(LOG_FILE)) return false;
  let found = false;
  const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      const row = JSON.parse(line);
      if (row.id !== id) return line;
      found = true;
      row.feedback = feedback;
      if (note) row.note = note; else delete row.note;
      row.feedback_time = new Date().toISOString();
      return JSON.stringify(row);
    } catch { return line; }
  });
  if (found) fs.writeFileSync(LOG_FILE, `${lines.join('\n')}\n`);
  return found;
}

// newest first, same field names the /review page already uses
async function listAnalyses(limit = 500) {
  if (mode === 'db') {
    const r = await pool.query(
      `SELECT id, created_at, trick, stance, outcome, primary_mistake_id, confidence, cue, total_ms, tokens, feedback, note, source, followup_applied
       FROM analyses ORDER BY created_at DESC LIMIT $1`, [limit],
    );
    return r.rows.map((x) => ({ ...x, time: x.created_at.toISOString() }));
  }
  if (!fs.existsSync(LOG_FILE)) return [];
  const rows = [];
  for (const line of fs.readFileSync(LOG_FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return rows.reverse().slice(0, limit);
}

async function health() {
  if (mode !== 'db') return false;
  try { await pool.query('SELECT 1'); return true; } catch { return false; }
}

module.exports = { init, addAnalysis, setFeedback, listAnalyses, health, mode: () => mode };
