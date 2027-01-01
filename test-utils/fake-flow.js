// Scriptable fake provider CLI for CLI end-to-end tests (no model calls).
//
// One script impersonates all three providers. The generated shim passes the
// provider name first:
//   node fake-flow.js <opencode|codex|agy> <real adapter args...>
//
// It finds the task brief from the pointer prompt (argv for opencode/agy,
// stdin for codex), derives the role from the brief path, optionally mutates
// the working tree for the implementer, and emits the provider's real output
// contract (NDJSON for opencode, `-o` file for codex, JSON envelope for agy).
//
// Environment:
//   FAKE_FLOW_SCENARIO  path to a JSON scenario file (optional; sane defaults)
//   FAKE_FLOW_STATE     path to a JSON call-counter file (required for sequence scenarios)
//   FAKE_FLOW_LOG       path to a JSONL call log (optional)
import fs from 'node:fs';
import path from 'node:path';

const [provider, ...args] = process.argv.slice(2);

if (args.includes('--version')) {
  console.log(`${provider} fake-flow 9.9.9`);
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (c) => (data += c.toString('utf8')));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function argAfter(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function briefFromPointer(pointer) {
  const match = /Read the task brief at (.+?) and follow it exactly\./.exec(pointer || '');
  return match ? path.resolve(process.cwd(), match[1].trim()) : null;
}

const DEFAULT_SCENARIO = {
  plan: {
    title: 'Fake flow plan',
    summary: 'A tiny plan produced by fake-flow.',
    phases: [
      {
        title: 'Create the marker file',
        description: 'Write marker.txt with the word good.',
        acceptance: ['marker.txt exists and contains good'],
        checks: [],
      },
    ],
  },
};

function loadScenario() {
  const file = process.env.FAKE_FLOW_SCENARIO;
  if (!file) return DEFAULT_SCENARIO;
  return { ...DEFAULT_SCENARIO, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function loadCounters() {
  const file = process.env.FAKE_FLOW_STATE;
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function saveCounters(file, counters) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(counters, null, 2));
}

function pick(value, n) {
  if (Array.isArray(value)) return value[Math.min(n - 1, value.length - 1)];
  return value;
}

function roleFromBrief(briefPath) {
  const p = briefPath.replace(/\\/g, '/');
  if (/\/plan\/review-\d+\//.test(p)) return 'planReview';
  if (/\/plan\/(round|revise)-\d+\//.test(p)) return 'plan';
  const m = /\/phases\/phase-(\d+)\/round-(\d+)\/(implement|audit|gate)\//.exec(p);
  if (m) return { role: m[3], phase: Number(m[1]), round: Number(m[2]), runDir: p.slice(0, m.index) };
  return null;
}

function phaseSpecFromRun(runDir, phaseNumber) {
  try {
    const plan = JSON.parse(fs.readFileSync(path.join(runDir, 'plan', 'final', 'plan.json'), 'utf8'));
    return plan.phases[phaseNumber - 1] || null;
  } catch {
    return null;
  }
}

function buildAudit(spec, phaseSpec) {
  const verdict = typeof spec === 'string' ? spec : spec.verdict || 'approve';
  const acceptance = phaseSpec?.acceptance || ['the phase acceptance criteria are met'];
  const criteria = acceptance.map((criterion, i) => ({
    criterion,
    met: verdict === 'approve' ? true : i > 0,
    evidence:
      verdict === 'approve'
        ? `marker.txt and implementation log inspected (criterion ${i + 1})`
        : `criterion ${i + 1} is not satisfied by the current working tree`,
  }));
  let issues = (typeof spec === 'object' && spec.issues) || [];
  if (verdict === 'reject' && issues.length === 0) {
    issues = [
      {
        severity: 'high',
        title: 'Fake audit finding',
        file: 'marker.txt',
        detail: 'fake-flow rejected this phase to exercise the retry loop',
        must_fix: true,
      },
    ];
  }
  return {
    verdict,
    summary:
      (typeof spec === 'object' && spec.summary) ||
      (verdict === 'approve' ? 'All acceptance criteria are met.' : 'One or more criteria are not met.'),
    criteria,
    issues,
  };
}

function buildGate(spec) {
  if (typeof spec === 'string') {
    return spec === 'reject'
      ? {
          decision: 'reject',
          summary: 'fake-flow rejected this phase at the gate.',
          must_fix: ['Fix the fake gate finding'],
          next_phase_notes: '',
        }
      : {
          decision: 'approve',
          summary: 'fake-flow approved this phase.',
          must_fix: [],
          next_phase_notes: '',
        };
  }
  return {
    decision: spec.decision || 'approve',
    summary: spec.summary || 'fake-flow gate decision.',
    must_fix: spec.must_fix || (spec.decision === 'reject' ? ['Fix the fake gate finding'] : []),
    next_phase_notes: spec.next_phase_notes || '',
  };
}

function runImplement(scenario, n, info) {
  const impl = scenario.implement || {};
  const markers = impl.markers || ['good'];
  const marker = Array.isArray(markers) ? markers[Math.min(n - 1, markers.length - 1)] : markers;
  fs.writeFileSync(path.join(process.cwd(), 'marker.txt'), `${marker}\n`);
  fs.appendFileSync(
    path.join(process.cwd(), 'implementation-log.txt'),
    `phase ${info.phase} round ${info.round} implement call ${n}\n`,
  );
  return `Implemented phase ${info.phase} round ${info.round} (fake-flow call ${n}).\nChanged files: marker.txt, implementation-log.txt`;
}

function emit(payloadOrText, { isText = false } = {}) {
  if (provider === 'opencode') {
    const text = isText ? payloadOrText : JSON.stringify(payloadOrText, null, 2);
    const sessionID = 'ses_fake_flow';
    console.log(
      JSON.stringify({ type: 'step_start', sessionID, part: { id: 'p1', type: 'step-start' } }),
    );
    console.log(JSON.stringify({ type: 'text', sessionID, part: { id: 'p2', type: 'text', text } }));
    console.log(
      JSON.stringify({
        type: 'step_finish',
        sessionID,
        part: { id: 'p3', type: 'step-finish', cost: 0, tokens: { input: 1, output: 1 } },
      }),
    );
    return;
  }
  if (provider === 'codex') {
    const out = argAfter('-o');
    const text = isText ? payloadOrText : JSON.stringify(payloadOrText, null, 2);
    if (out) fs.writeFileSync(out, text);
    return;
  }
  if (provider === 'agy') {
    const text = isText ? payloadOrText : JSON.stringify(payloadOrText, null, 2);
    console.log(
      JSON.stringify({
        conversation_id: 'conv-fake-flow',
        status: 'SUCCESS',
        response: text,
        error: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    return;
  }
  throw new Error(`fake-flow: unknown provider ${provider}`);
}

// ------------------------------------------------------------------- main

let briefPath = null;
if (provider === 'opencode') {
  briefPath = briefFromPointer(args[args.length - 1]);
} else if (provider === 'agy') {
  briefPath = briefFromPointer(argAfter('-p'));
} else if (provider === 'codex') {
  const stdin = await readStdin();
  const match = /The full task brief is at:\s*(.+)/.exec(stdin);
  if (match) briefPath = path.resolve(match[1].trim());
}
if (!briefPath) {
  console.error(`fake-flow: could not locate the brief (provider ${provider}; args ${JSON.stringify(args)})`);
  process.exit(2);
}

const info = roleFromBrief(briefPath);
if (!info) {
  console.error(`fake-flow: unrecognized brief path ${briefPath}`);
  process.exit(2);
}
const role = typeof info === 'string' ? info : info.role;

const countersFile = process.env.FAKE_FLOW_STATE;
const counters = loadCounters();
const n = (counters[role] = (counters[role] || 0) + 1);
saveCounters(countersFile, counters);

if (process.env.FAKE_FLOW_LOG) {
  fs.mkdirSync(path.dirname(process.env.FAKE_FLOW_LOG), { recursive: true });
  fs.appendFileSync(
    process.env.FAKE_FLOW_LOG,
    JSON.stringify({ provider, role, n, briefPath, cwd: process.cwd() }) + '\n',
  );
}

const scenario = loadScenario();

if (role === 'plan') {
  emit(pick(scenario.plan, n));
} else if (role === 'planReview') {
  const review = pick(scenario.review || { verdict: 'approve', summary: 'Plan looks good.', issues: [] }, n);
  emit(review);
} else if (role === 'implement') {
  const text = runImplement(scenario, n, info);
  emit(text, { isText: true });
} else if (role === 'audit') {
  const spec = pick(scenario.audit || 'approve', n);
  const phaseSpec = phaseSpecFromRun(info.runDir, info.phase);
  emit(buildAudit(spec, phaseSpec));
} else if (role === 'gate') {
  const spec = pick(scenario.gate || 'approve', n);
  emit(buildGate(spec));
} else {
  console.error(`fake-flow: unexpected role ${role}`);
  process.exit(2);
}
