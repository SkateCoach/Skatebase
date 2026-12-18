// Proof-of-concept evaluation.
// Runs every labeled clip N times through the same analysis the app uses,
// then scores the AI against the coach's labels.
//
// Usage: node eval/run.js [clipsDir] [labelsCsv] [runsPerClip]
// Defaults: eval/clips eval/labels.csv 3
//
// labels.csv columns (header row required, no commas inside values):
// file,trick,stance,usable,outcome,primary_mistake_id,acceptable_ids
//   usable: yes | no
//   acceptable_ids: other mistake IDs the coach would also accept, separated by |

const fs = require('fs');
const path = require('path');
const { analyzeVideo } = require('../lib/analyze');

const clipsDir = process.argv[2] || path.join(__dirname, 'clips');
const labelsCsv = process.argv[3] || path.join(__dirname, 'labels.csv');
const runs = Number(process.argv[4] || 3);

function readCsv(file) {
  const [head, ...rows] = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const cols = head.split(',').map((c) => c.trim());
  return rows.map((r) => {
    const vals = r.split(',').map((v) => v.trim());
    return Object.fromEntries(cols.map((c, i) => [c, vals[i] ?? '']));
  });
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}% (${a}/${b})` : 'n/a');

(async () => {
  if (!process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY first.'); process.exit(1); }
  const labels = readCsv(labelsCsv);
  const outRows = [];
  const perClip = [];

  for (const lab of labels) {
    const file = path.join(clipsDir, lab.file);
    if (!fs.existsSync(file)) { console.warn(`missing clip: ${lab.file}`); continue; }
    const clipRuns = [];
    for (let i = 1; i <= runs; i++) {
      process.stdout.write(`${lab.file} run ${i}/${runs} ... `);
      try {
        const { result: r, debug: d } = await analyzeVideo(file, { trick: lab.trick, stance: lab.stance || 'regular' });
        const predId = r.primary_mistake ? r.primary_mistake.id : '';
        clipRuns.push({ r, d, predId });
        outRows.push([lab.file, i, lab.trick, r.trick_detected, lab.usable, r.video_quality?.usable === false ? 'no' : 'yes',
          lab.outcome, r.outcome, lab.primary_mistake_id, predId, r.secondary_mistake_id || '', r.confidence,
          d.total_ms, d.usage?.input_tokens, d.usage?.output_tokens, (d.validation_flags || []).join(' | '), r.cue || ''].map(csvCell).join(','));
        console.log(`${r.outcome} / ${predId || 'none'} / ${r.confidence} (${d.total_ms} ms)`);
      } catch (e) {
        console.log(`ERROR ${e.message}`);
        outRows.push([lab.file, i, lab.trick, 'ERROR', lab.usable, '', lab.outcome, '', lab.primary_mistake_id, '', '', '', '', '', '', e.message, ''].map(csvCell).join(','));
      }
    }
    perClip.push({ lab, clipRuns });
  }

  const header = 'file,run,trick,trick_detected,label_usable,ai_usable,label_outcome,ai_outcome,label_mistake,ai_mistake,ai_secondary,confidence,total_ms,input_tokens,output_tokens,flags,cue';
  const outFile = path.join(__dirname, `results-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
  fs.writeFileSync(outFile, [header, ...outRows].join('\n'));

  // scoring: first run of each clip for accuracy, all runs for consistency
  let trickN = 0, trickOk = 0, outN = 0, outOk = 0, mN = 0, top1 = 0, top2 = 0;
  let badN = 0, refused = 0, consN = 0, consOk = 0, lat = [], inTok = [], outTok = [];
  for (const { lab, clipRuns } of perClip) {
    if (!clipRuns.length) continue;
    const first = clipRuns[0];
    clipRuns.forEach(({ d }) => { lat.push(d.total_ms); if (d.usage) { inTok.push(d.usage.input_tokens); outTok.push(d.usage.output_tokens); } });

    if (lab.usable === 'no') {
      badN++;
      if (first.r.video_quality?.usable === false) refused++;
      continue;
    }
    trickN++; if (first.r.trick_detected === lab.trick) trickOk++;
    if (lab.outcome) { outN++; if (first.r.outcome === lab.outcome) outOk++; }
    if (lab.primary_mistake_id) {
      mN++;
      const ok = [lab.primary_mistake_id, ...(lab.acceptable_ids || '').split('|').filter(Boolean)];
      if (ok.includes(first.predId)) top1++;
      if (ok.includes(first.predId) || ok.includes(first.r.secondary_mistake_id)) top2++;
    }
    if (clipRuns.length > 1) {
      consN++;
      if (clipRuns.every((x) => x.predId === clipRuns[0].predId)) consOk++;
    }
  }
  const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : 0);
  const lines = [
    ['Trick identified (target 90%)', pct(trickOk, trickN)],
    ['Outcome correct (target 90%)', pct(outOk, outN)],
    ['Primary mistake matches coach (target 60%)', pct(top1, mN)],
    ['Coach mistake in AI top two (target 80%)', pct(top2, mN)],
    ['Poor clips refused (target 90%)', pct(refused, badN)],
    [`Same mistake across ${runs} runs (target 80%)`, pct(consOk, consN)],
    ['Average time per analysis (target under 60 s)', `${(avg(lat) / 1000).toFixed(1)} s`],
    ['Average tokens in / out', `${avg(inTok)} / ${avg(outTok)}`],
  ];
  console.log('\nRESULTS');
  for (const [k, v] of lines) console.log(`${k.padEnd(50)} ${v}`);
  console.log(`\nPer-run detail: ${outFile}`);
  console.log('Cost per analysis = average tokens x your model price per token. Check current prices before deciding.');
})();
