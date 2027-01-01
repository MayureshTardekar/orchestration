import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPECTED_FORMATS,
  PromptError,
  buildAuditBrief,
  buildGateBrief,
  buildImplementBrief,
  buildPlanReviewBrief,
  buildPlanReviseBrief,
  buildPlannerBrief,
  buildRepairBrief,
  formatFeedback,
  formatReviewFeedback,
  loadPrompt,
  renderPrompt,
} from '../src/prompts.js';

const PLAN = {
  title: 'Add login',
  summary: 'Adds a login endpoint and tests.',
  phases: [
    {
      title: 'Login endpoint',
      description: 'Create src/login.js with a POST /login handler and unit tests.',
      acceptance: ['POST /login returns 200 for valid credentials', 'Invalid credentials return 401'],
      checks: ['node --test'],
    },
    {
      title: 'Rate limiting',
      description: 'Limit failed login attempts.',
      acceptance: ['The 6th failed attempt in a minute returns 429'],
      checks: [],
    },
  ],
};

const NO_PLACEHOLDER = /\{\{[a-zA-Z0-9_]+\}\}/;

test('every prompt template exists and loads', () => {
  for (const name of ['planner', 'plan-review', 'plan-revise', 'implement', 'audit', 'gate', 'repair']) {
    const text = loadPrompt(name);
    assert.ok(text.length > 100, `${name} should have content`);
  }
  assert.throws(() => loadPrompt('../secrets'), PromptError);
  assert.throws(() => loadPrompt('does-not-exist'), PromptError);
});

test('renderPrompt substitutes variables once and reports missing ones', () => {
  assert.equal(renderPrompt('planner', { goal: 'G', max_phases: 3 }).includes('{{'), false);
  const rendered = renderPrompt('planner', { goal: 'Fix {{max_phases}} handling', max_phases: 4 });
  // Values are inserted verbatim and never re-expanded.
  assert.match(rendered, /Fix \{\{max_phases\}\} handling/);
  assert.match(rendered, /1 to 4 phases/);

  assert.throws(() => renderPrompt('planner', { goal: 'only goal' }), (err) => {
    assert.ok(err instanceof PromptError);
    assert.match(err.message, /\{\{max_phases\}\}/);
    return true;
  });
});

test('buildPlannerBrief includes goal and phase limit', () => {
  const brief = buildPlannerBrief({ goal: 'Build an API', maxPhases: 5 });
  assert.match(brief, /Build an API/);
  assert.match(brief, /1 to 5 phases/);
  assert.match(brief, /JSON object/);
  assert.doesNotMatch(brief, NO_PLACEHOLDER);
});

test('plan review / revise briefs include plan JSON and feedback', () => {
  const review = buildPlanReviewBrief({ goal: 'G', plan: PLAN, round: 2 });
  assert.match(review, /review round 2/);
  assert.match(review, /"title": "Add login"/);
  assert.doesNotMatch(review, NO_PLACEHOLDER);

  const revise = buildPlanReviseBrief({
    goal: 'G',
    plan: PLAN,
    feedback: 'Reviewer summary: split phase 2.\n1. [high] (plan) Too big — Suggestion: split it',
    feedbackSource: 'reviewer',
    maxPhases: 4,
  });
  assert.match(revise, /source: reviewer/);
  assert.match(revise, /split phase 2/);
  assert.match(revise, /"title": "Rate limiting"/);
  assert.match(revise, /1 to 4 phases/);
  assert.doesNotMatch(revise, NO_PLACEHOLDER);
});

test('formatReviewFeedback renders summary and issues; formatFeedback labels sources', () => {
  const text = formatReviewFeedback({
    summary: 'Needs work',
    issues: [
      { severity: 'high', phase: 2, issue: 'Too vague', suggestion: 'Be concrete' },
      { severity: 'low', phase: null, issue: 'Typo' },
    ],
  });
  assert.match(text, /Reviewer summary: Needs work/);
  assert.match(text, /1\. \[high\] \(phase 2\) Too vague — Suggestion: Be concrete/);
  assert.match(text, /2\. \[low\] \(plan\) Typo/);
  assert.equal(formatReviewFeedback(null), '');

  assert.equal(formatFeedback(null), 'None — this is the first attempt for this phase.');
  assert.equal(
    formatFeedback(null, { firstAttemptText: '' }),
    '',
  );
  const checks = formatFeedback({ source: 'checks', round: 2, text: 'test failed' });
  assert.match(checks, /round 2\) was rejected by harness checks/);
  assert.match(checks, /test failed/);
  const human = formatFeedback({ source: 'human', text: 'do it differently' });
  assert.match(human, /Feedback from the human reviewer/);
  assert.equal(formatFeedback('  plain feedback  '), 'plain feedback');
  assert.equal(formatFeedback('   '), 'None — this is the first attempt for this phase.');
});

test('buildImplementBrief includes phase details, checks, round and optional notes', () => {
  const brief = buildImplementBrief({
    goal: 'Add login',
    plan: PLAN,
    phaseIndex: 0,
    round: 2,
    maxRounds: 3,
    feedback: { source: 'gate', round: 1, text: 'Fix the 401 response body' },
    nextPhaseNotes: 'Use the shared error helper.',
    globalChecks: ['npm test'],
  });
  assert.match(brief, /Current phase: 1 of 2 — Login endpoint \(attempt 2 of 3\)/);
  assert.match(brief, /Create src\/login\.js/);
  assert.match(brief, /1\. POST \/login returns 200 for valid credentials/);
  assert.match(brief, /2\. Invalid credentials return 401/);
  assert.match(brief, /- npm test/);
  assert.match(brief, /- node --test/);
  assert.match(brief, /round 1\) was rejected by the gate/);
  assert.match(brief, /Fix the 401 response body/);
  assert.match(brief, /Use the shared error helper\./);
  assert.match(brief, /2\. Rate limiting — future phase: do NOT implement now/);
  assert.doesNotMatch(brief, NO_PLACEHOLDER);

  const first = buildImplementBrief({
    goal: 'Add login',
    plan: PLAN,
    phaseIndex: 1,
    round: 1,
    maxRounds: 3,
    globalChecks: [],
  });
  assert.match(first, /None — this is the first attempt for this phase\./);
  assert.match(first, /\(none configured\)/);
  assert.match(first, /\(none configured for this phase\)/);
  assert.doesNotMatch(first, /Notes carried from the previous gate/);
  assert.match(first, /1\. Login endpoint — already implemented in an earlier phase/);
  assert.match(first, /2\. Rate limiting — CURRENT PHASE/);

  assert.throws(() => buildImplementBrief({ goal: 'g', plan: PLAN, phaseIndex: 9, maxRounds: 1 }), PromptError);
});

test('buildAuditBrief and buildGateBrief embed checks report, changes and prior feedback', () => {
  const checksResult = {
    ok: false,
    skipped: false,
    commands: [
      { command: 'node --test', ok: false, exitCode: 1, durationMs: 1200, timedOut: false, outputTail: '1 failing' },
    ],
  };
  const audit = buildAuditBrief({
    goal: 'Add login',
    plan: PLAN,
    phaseIndex: 0,
    round: 2,
    maxRounds: 3,
    checksResult,
    changesSummary: 'src/login.js | 10 +++\n?? test/login.test.js',
    priorFeedback: { source: 'gate', round: 1, text: 'Fix 401 body' },
  });
  assert.match(audit, /Phase being audited: 1 of 2 — Login endpoint \(attempt 2 of 3\)/);
  assert.match(audit, /Overall checks: FAIL \(1 command\)/);
  assert.match(audit, /### `node --test` — FAIL \(exit 1, 1\.2s\)/);
  assert.match(audit, /1 failing/);
  assert.match(audit, /src\/login\.js \| 10 \+\+\+/);
  assert.match(audit, /Prior round feedback/);
  assert.match(audit, /Fix 401 body/);
  assert.doesNotMatch(audit, NO_PLACEHOLDER);

  const gate = buildGateBrief({
    goal: 'Add login',
    plan: PLAN,
    phaseIndex: 0,
    round: 1,
    maxRounds: 3,
    checksResult: { ok: true, skipped: true, commands: [] },
    audit: { verdict: 'approve', summary: 'Looks right', criteria: [], issues: [] },
    changesSummary: '(no uncommitted changes detected)',
  });
  assert.match(gate, /Phase: 1 of 2 — Login endpoint \(attempt 1 of 3\)/);
  assert.match(gate, /SKIPPED/);
  assert.match(gate, /"verdict": "approve"/);
  assert.match(gate, /"summary": "Looks right"/);
  assert.doesNotMatch(gate, NO_PLACEHOLDER);
  assert.doesNotMatch(gate, /Prior round feedback/);

  assert.throws(() => buildAuditBrief({ goal: 'g', plan: PLAN, phaseIndex: -1 }), PromptError);
  assert.throws(() => buildGateBrief({ goal: 'g', plan: PLAN, phaseIndex: 7 }), PromptError);
});

test('buildRepairBrief truncates long previous output and EXPECTED_FORMATS cover all schemas', () => {
  const longOutput = 'x'.repeat(15000);
  const brief = buildRepairBrief({
    roleName: 'Auditor',
    errorMessage: 'criteria missing',
    previousOutput: longOutput,
    expectedFormat: EXPECTED_FORMATS.audit,
  });
  assert.match(brief, /Role: Auditor — output repair/);
  assert.match(brief, /criteria missing/);
  assert.match(brief, /truncated 3000 chars/);
  assert.doesNotMatch(brief, NO_PLACEHOLDER);

  assert.deepEqual(Object.keys(EXPECTED_FORMATS).sort(), ['audit', 'gate', 'plan', 'plan-review']);
  for (const value of Object.values(EXPECTED_FORMATS)) {
    assert.ok(value.length > 20);
  }
  const fallback = buildRepairBrief({ roleName: 'Gate', errorMessage: '', previousOutput: 'null' });
  assert.match(fallback, /invalid output/);
  assert.match(fallback, /see original task brief/);
});
