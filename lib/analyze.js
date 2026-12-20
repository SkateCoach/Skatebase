// Turns one clip into a structured coaching analysis.
// The model only sees extracted frames plus the knowledge base for the
// selected trick, and must answer in the JSON format below.

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const { extractFrames } = require('./frames');

const MODEL = process.env.MODEL || 'claude-sonnet-4-6';
const MODEL_TIMEOUT_MS = 90_000;
const KB_DIR = path.join(__dirname, '..', 'kb');
const TRICKS = ['ollie', 'kickflip'];

function loadKb(trick) {
  return JSON.parse(fs.readFileSync(path.join(KB_DIR, `${trick}.json`), 'utf8'));
}

function allowedMistakes(trick) {
  const kb = loadKb(trick);
  const ids = kb.mistakes.map((m) => m.id);
  if (trick === 'kickflip') {
    const ollie = loadKb('ollie');
    for (const id of kb.ollie_mistakes_apply || []) {
      if (ollie.mistakes.some((m) => m.id === id)) ids.push(id);
    }
  }
  return ids;
}

const OUTPUT_FORMAT = `{
  "trick_selected": "ollie | kickflip",
  "trick_detected": "ollie | kickflip | other | unclear",
  "stance": "regular | goofy",
  "outcome": "landed_clean | landed_sketchy | primo | under_rotated | over_rotated | no_flip | bailed | stepped_off | unclear",
  "video_quality": {
    "usable": true,
    "angle": "side | 45 | front | behind | unclear",
    "feet_visible": "all | partial | none",
    "board_visible": "all | partial | none",
    "issues": ["short strings"]
  },
  "phases": [
    {"phase": "<phase id from the knowledge base>", "verdict": "good | needs_work | not_visible", "timestamp_s": 0.0, "note": "short observation"}
  ],
  "primary_mistake": {"id": "<mistake id>", "timestamp_s": 0.0, "evidence": "what in which frames shows it"} or null,
  "secondary_mistake_id": "<mistake id>" or null,
  "cue": "one short sentence the skater can remember" or null,
  "drill": "drill from the knowledge base, with reps" or null,
  "confidence": "high | medium | low",
  "limitations": "what could not be seen",
  "refilm_advice": "how to film the next clip, only if unusable or confidence is low" or null,
  "followup": {"previous_mistake_id": "<id given to you>", "applied": "yes | partly | no | not_visible", "note": "one short sentence on what you saw"} or null
}`;

function systemPrompt(trick) {
  const kb = loadKb(trick);
  const extra = trick === 'kickflip'
    ? `\nOllie mistakes that also apply to kickflips:\n${JSON.stringify(loadKb('ollie').mistakes.filter((m) => (kb.ollie_mistakes_apply || []).includes(m.id)), null, 1)}`
    : '';
  return `You are a skateboarding coach reviewing frames from a single phone clip of one ${trick} attempt.

Ground every judgment in this coaching knowledge base. Do not use mistakes, cues or drills outside it.
${JSON.stringify(kb, null, 1)}${extra}

How to judge:
1. First decide if the clip is usable: the skater's whole body and the board must be visible through the attempt, filmed from the side or up to about 45 degrees. If not usable, set video_quality.usable to false, primary_mistake to null, cue and drill to null, and give refilm_advice.
2. Check the trick actually attempted. If it is not a ${trick}, set trick_detected accordingly, primary_mistake to null, and explain in limitations.
3. Judge each phase from the knowledge base. Mark a phase "not_visible" when the frames do not clearly show it. Never guess a hidden phase.
4. Pick ONE primary mistake: the earliest mistake in the sequence that explains the outcome. Use only these IDs: ${allowedMistakes(trick).join(', ')}. If the attempt was landed clean with no clear fault, primary_mistake may be null and cue should name what to keep doing.
5. Never state numbers you cannot see: no angles, heights, speeds or percentages. Timestamps must come from the frame labels.
6. If the primary mistake is marked low_visibility in the knowledge base, or the deciding frames are blurry or partly blocked, set confidence to "low" or "medium" and say why in limitations.
7. Address the skater directly in cue, plainly, like a coach at the park. No hype.
8. Judge camera angle relative to the board, not the skater. "side" means the camera sees the full length of the board from the toe side or heel side, even if the skater faces the camera. "front" or "behind" means the camera looks along the board from the nose or tail end.
9. Use "landed_clean" or "landed_sketchy" only if both feet are on the board when it returns to the ground and the skater stays on. If either foot touches the ground first, use "stepped_off" or "bailed", even if the skater gets back on.
10. If the clip has extra time before or after the attempt, judge only the attempt. Ignore unrelated setup and movements after the attempt ends.
11. If the request names the fix from the skater's previous try, fill "followup": "yes" only if the frames clearly show that previous mistake is gone, "partly" if it is clearly smaller but still there, "no" if it is clearly still there, "not_visible" if the frames cannot show it. Judge it before choosing this try's primary mistake, and judge it independently: a landed trick does not mean the fix was applied. If no previous fix is named, set "followup" to null.
12. In evidence, describe only what the frames show. If you name a cause the frames cannot show directly, say it is likely, not certain.
13. The skater reads every text field. Never write mistake IDs (like O1 or K7), the words "knowledge base" or "rubric", or frame labels; name mistakes in plain words and give times as "6.3 s". Keep each phase note to one sentence of 20 words or fewer, evidence to two sentences, and limitations to two sentences.
11. Write evidence and cues in short plain sentences, no dashes, and give times as "2.6 s".

Frames are labeled with their time in the clip. "dense" frames are packed around the moment of most motion; "overview" frames cover setup and landing.

Reply with ONLY one JSON object in this format, no markdown fences, no other text:
${OUTPUT_FORMAT}`;
}

function parseJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Model reply had no JSON object');
  return JSON.parse(cleaned.slice(start, end + 1));
}

// Enforce the rules the prompt asks for, so a bad reply never reaches the user as fact.
// The follow-up verdict must refer to the fix we actually sent, with a known value.
function validateFollowup(result, previous, flags) {
  if (!previous) { result.followup = null; return; }
  const f = result.followup;
  const ok = f && ['yes', 'partly', 'no', 'not_visible'].includes(f.applied);
  if (!ok) {
    flags.push('followup missing or invalid; set to not_visible');
    result.followup = { previous_mistake_id: previous.mistake_id, applied: 'not_visible', note: 'We could not judge last time\'s fix on this clip.' };
    return;
  }
  f.previous_mistake_id = previous.mistake_id;
  f.previous_cue = previous.cue || null;
  // an unusable clip cannot confirm anything
  if (result.video_quality && result.video_quality.usable === false) f.applied = 'not_visible';
}

function validate(result, trick) {
  const flags = [];
  const allowed = allowedMistakes(trick);
  const pm = result.primary_mistake;
  if (pm && !allowed.includes(pm.id)) {
    flags.push(`primary_mistake id "${pm.id}" not in knowledge base`);
    result.primary_mistake = null;
    result.confidence = 'low';
  }
  if (result.secondary_mistake_id && !allowed.includes(result.secondary_mistake_id)) {
    flags.push(`secondary_mistake_id "${result.secondary_mistake_id}" not in knowledge base`);
    result.secondary_mistake_id = null;
  }
  if (result.video_quality && result.video_quality.usable === false && result.primary_mistake) {
    flags.push('unusable clip had a primary mistake; removed');
    result.primary_mistake = null;
    result.cue = null;
    result.drill = null;
  }
  if (!['high', 'medium', 'low'].includes(result.confidence)) result.confidence = 'low';
  // attach the knowledge-base name so the app can show it without guessing
  if (result.primary_mistake) {
    const all = [...loadKb(trick).mistakes, ...(trick === 'kickflip' ? loadKb('ollie').mistakes : [])];
    const m = all.find((x) => x.id === result.primary_mistake.id);
    if (m) result.primary_mistake.name = m.name;
  }
  return flags;
}

function extractText(resp) {
  return (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callModel(client, request) {
  const opts = { timeout: MODEL_TIMEOUT_MS, signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) };
  try {
    return await client.messages.create(request, opts);
  } catch (e) {
    // some models do not accept temperature; retry once without it
    if (e && e.status === 400 && /temperature/i.test(String(e.message))) {
      const noTemp = { ...request };
      delete noTemp.temperature;
      return await client.messages.create(noTemp, { timeout: MODEL_TIMEOUT_MS, signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) });
    }
    throw e;
  }
}

/**
 * Analyze one clip.
 * @param {string} file path to the video
 * @param {{trick: 'ollie'|'kickflip', stance: 'regular'|'goofy'}} opts
 */
async function analyzeVideo(file, { trick, stance, previous = null }) {
  if (!TRICKS.includes(trick)) throw new Error(`Unsupported trick: ${trick}`);
  if (!['regular', 'goofy'].includes(stance)) stance = 'regular';
  // a previous fix only counts if it is a known mistake for this trick
  if (previous && !allowedMistakes(trick).includes(previous.mistake_id)) previous = null;
  const started = Date.now();

  const { meta, peak_s, frames } = await extractFrames(file, { trick });
  const extractMs = Date.now() - started;

  const content = [{
    type: 'text',
    text: `Selected trick: ${trick}. Stance: ${stance} (${stance === 'regular' ? 'left' : 'right'} foot forward). Clip length ${meta.duration.toFixed(2)} s at ${meta.fps} fps, ${meta.width}x${meta.height}. Peak motion near ${peak_s} s. ${frames.length} frames follow in time order.${previous ? ` Previous try's fix: ${previous.mistake_id} ("${previous.cue || ''}"). Judge whether this try applied it (rule 11).` : ' No previous fix: set followup to null.'}`,
  }];
  for (const f of frames) {
    content.push({ type: 'text', text: `Frame t=${f.t.toFixed(2)}s (${f.kind})` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg.toString('base64') } });
  }

  // Replit AI Integrations provides AI_INTEGRATIONS_ANTHROPIC_*; a plain key works too.
  const apiKey = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
  const baseURL = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL || undefined;
  const client = new Anthropic({ apiKey, baseURL, timeout: MODEL_TIMEOUT_MS, maxRetries: 0 });
  const request = {
    model: MODEL,
    max_tokens: 2000,
    temperature: 0, // as repeatable as possible; consistency is one of the pass criteria
    system: [{ type: 'text', text: systemPrompt(trick), cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
  };
  let resp = await callModel(client, request);
  let text = extractText(resp);
  let result;
  try {
    result = parseJson(text);
  } catch {
    const retryRequest = {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: text || '(empty response)' },
        { role: 'user', content: 'Your previous reply was not valid JSON. Return ONLY the single valid JSON object in the required format, with no markdown fences and no other text.' },
      ],
    };
    resp = await callModel(client, retryRequest);
    text = extractText(resp);
    result = parseJson(text);
  }
  result.trick_selected = trick;
  result.stance = stance;
  const flags = validate(result, trick);
  validateFollowup(result, previous, flags);

  return {
    result,
    debug: {
      model: MODEL,
      kb_version: loadKb(trick).version,
      clip: meta,
      peak_s,
      frame_times: frames.map((f) => f.t),
      extract_ms: extractMs,
      total_ms: Date.now() - started,
      usage: resp.usage,
      validation_flags: flags,
    },
  };
}

module.exports = { analyzeVideo, allowedMistakes, systemPrompt, TRICKS, MODEL };
