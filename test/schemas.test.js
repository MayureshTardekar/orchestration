import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  auditSchema,
  buildSchema,
  gateSchema,
  planReviewSchema,
  planSchema,
  validateAudit,
  validateGate,
  validatePlan,
  validatePlanReview,
  writeSchemaFile,
} from '../src/schemas.js';
import { makeTempDir, removeDir } from '../test-utils/helpers.js';

const validPlan = () => ({
  title: 'Add login API',
  summary: 'Add a login endpoint with tests.',
  phases: [
    {
      title: 'Endpoint',
      description: 'Create POST /login in src/server.js',
      acceptance: ['POST /login returns 200 for valid credentials', 'Tests pass'],
      checks: ['npm test'],
    },
  ],
});

test('schema builders return strict JSON-serializable schemas', () => {
  const plan = planSchema(3);
  assert.equal(plan.properties.phases.maxItems, 3);
  assert.equal(plan.additionalProperties, false);
  assert.deepEqual(plan.required, ['title', 'summary', 'phases']);
  const phase = plan.properties.phases.items;
  assert.equal(phase.additionalProperties, false);
  assert.deepEqual(phase.required, ['title', 'description', 'acceptance', 'checks']);
  assert.deepEqual(phase.properties.acceptance.minItems, 1);

  for (const [name, schema] of [
    ['plan', buildSchema('plan', { maxPhases: 4 })],
    ['plan-review', planReviewSchema()],
    ['audit', auditSchema()],
    ['gate', gateSchema()],
  ]) {
    const round = JSON.parse(JSON.stringify(schema));
    assert.equal(round.type, 'object', name);
    assert.equal(round.additionalProperties, false, name);
    assert.ok(Array.isArray(round.required) && round.required.length > 0, name);
  }
  assert.equal(buildSchema('plan', { maxPhases: 4 }).properties.phases.maxItems, 4);
  assert.throws(() => buildSchema('nope'), /Unknown schema name/);
});

test('writeSchemaFile writes pretty JSON and returns the absolute path', () => {
  const dir = makeTempDir();
  try {
    const sub = path.join(dir, 'schemas');
    const file = writeSchemaFile(sub, 'audit', auditSchema());
    assert.equal(file, path.join(sub, 'audit.schema.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), auditSchema());
  } finally {
    removeDir(dir);
  }
});

test('validatePlan normalizes a valid plan and drops unknown keys', () => {
  const raw = validPlan();
  raw.extra = 'ignored';
  raw.title = '  Add login API  ';
  raw.phases[0].title = ' Endpoint ';
  raw.phases[0].acceptance = ['  criterion a  ', 'criterion b'];
  raw.phases[0].checks = ['  npm test '];
  raw.phases[0].unknownField = true;
  const res = validatePlan(raw, { maxPhases: 6 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.value.title, 'Add login API');
  assert.equal(res.value.phases[0].title, 'Endpoint');
  assert.deepEqual(res.value.phases[0].acceptance, ['criterion a', 'criterion b']);
  assert.deepEqual(res.value.phases[0].checks, ['npm test']);
  assert.equal(res.value.extra, undefined);
  assert.equal(res.value.phases[0].unknownField, undefined);
});

test('validatePlan defaults missing checks to an empty array', () => {
  const raw = validPlan();
  delete raw.phases[0].checks;
  const res = validatePlan(raw);
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.phases[0].checks, []);
});

test('validatePlan rejects malformed plans with useful errors', () => {
  assert.equal(validatePlan(null).ok, false);
  assert.equal(validatePlan('x').ok, false);

  const tooFew = validPlan();
  tooFew.phases = [];
  let res = validatePlan(tooFew);
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /at least 1 phase/);

  const tooMany = validPlan();
  tooMany.phases = Array.from({ length: 4 }, () => validPlan().phases[0]);
  res = validatePlan(tooMany, { maxPhases: 3 });
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /at most 3 phases \(got 4\)/);

  const bad = validPlan();
  bad.title = '   ';
  bad.summary = 7;
  bad.phases[0].description = '';
  bad.phases[0].acceptance = ['ok', '  '];
  bad.phases[0].checks = 'npm test';
  res = validatePlan(bad);
  assert.equal(res.ok, false);
  const text = res.errors.join('\n');
  for (const needle of [
    'title must be a non-empty string',
    'summary must be a non-empty string',
    'phases[0].description',
    'phases[0].acceptance[1]',
    'phases[0].checks must be an array',
  ]) {
    assert.ok(text.includes(needle), `expected "${needle}" in:\n${text}`);
  }

  const noCriteria = validPlan();
  noCriteria.phases[0].acceptance = [];
  res = validatePlan(noCriteria);
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /acceptance must be a non-empty array/);
});

test('validatePlanReview normalizes issues and defaults missing issues to []', () => {
  let res = validatePlanReview({ verdict: 'APPROVE', summary: ' Solid ', issues: [] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, { verdict: 'approve', summary: 'Solid', issues: [] });

  res = validatePlanReview({
    verdict: 'revise',
    summary: 'Needs work',
    issues: [
      {
        severity: 'HIGH',
        phase: 2,
        issue: 'Vague criteria',
        suggestion: 'Make them testable',
        extra: 1,
      },
      { severity: 'bogus', phase: 0, issue: 'Missing tests', suggestion: '' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.verdict, 'revise');
  assert.deepEqual(res.value.issues[0], {
    severity: 'high',
    phase: 2,
    issue: 'Vague criteria',
    suggestion: 'Make them testable',
  });
  assert.deepEqual(res.value.issues[1], {
    severity: 'medium',
    phase: null,
    issue: 'Missing tests',
    suggestion: '',
  });
});

test('validatePlanReview rejects invalid verdicts and malformed issues', () => {
  assert.equal(validatePlanReview({ verdict: 'maybe', summary: 'x', issues: [] }).ok, false);
  assert.equal(validatePlanReview({ verdict: 'approve', summary: '', issues: [] }).ok, false);
  const res = validatePlanReview({
    verdict: 'revise',
    summary: 'x',
    issues: [{ severity: 'low', phase: 1, issue: '', suggestion: 's' }, 'nope'],
  });
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 2);
});

test('validateAudit accepts a complete approval', () => {
  const res = validateAudit(
    {
      verdict: 'approve',
      summary: 'All good',
      criteria: [
        { criterion: 'c1', met: true, evidence: 'test output a' },
        { criterion: 'c2', met: true, evidence: 'test output b' },
      ],
      issues: [{ severity: 'low', title: 'nit', file: 'a.js', detail: 'rename x', must_fix: false }],
    },
    { acceptance: ['c1', 'c2'] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.verdict, 'approve');
  assert.equal(res.value.issues[0].file, 'a.js');
  assert.equal(res.value.issues[0].must_fix, false);
});

test('validateAudit rejects approval with must-fix issues or missing criteria', () => {
  let res = validateAudit({
    verdict: 'approve',
    summary: 'ok',
    criteria: [{ criterion: 'c1', met: true, evidence: 'e' }],
    issues: [{ severity: 'high', title: 'Nope', file: null, detail: 'd', must_fix: false }],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /must_fix=true/);
  // high severity is normalized to must_fix true before the consistency check
  res = validateAudit(
    {
      verdict: 'reject',
      summary: 'bad',
      criteria: [{ criterion: 'c1', met: false, evidence: 'e' }],
      issues: [{ severity: 'high', title: 'Nope', file: null, detail: 'd', must_fix: false }],
    },
    { acceptance: ['c1'] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.issues[0].must_fix, true);

  res = validateAudit(
    {
      verdict: 'approve',
      summary: 'ok',
      criteria: [{ criterion: 'c1', met: true, evidence: 'e' }],
      issues: [],
    },
    { acceptance: ['c1', 'c2'] },
  );
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /cover every acceptance criterion/);

  res = validateAudit({ verdict: 'approve', summary: 'ok', criteria: [], issues: [] });
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /criteria must be a non-empty array/);
});

test('validateAudit normalizes fields and injects a must-fix issue on bare reject', () => {
  let res = validateAudit({
    verdict: 'reject',
    summary: 'Endpoint returns 404',
    criteria: [{ criterion: 'c1', met: false, evidence: 'curl said 404' }],
    issues: [{ severity: 'medium', title: 'Broken', detail: 'returns 404', must_fix: false }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.issues[0].file, null);
  assert.equal(res.value.issues[0].must_fix, false);

  res = validateAudit({
    verdict: 'reject',
    summary: 'Endpoint returns 404',
    criteria: [{ criterion: 'c1', met: false, evidence: 'curl said 404' }],
    issues: [],
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.issues.length, 1);
  assert.equal(res.value.issues[0].must_fix, true);
  assert.equal(res.value.issues[0].detail, 'Endpoint returns 404');
  assert.equal(res.value.issues[0].severity, 'high');

  for (const bad of [
    { verdict: 'reject', summary: 'x', criteria: [{ criterion: 'c', met: 'yes', evidence: 'e' }], issues: [] },
    { verdict: 'reject', summary: 'x', criteria: [{ criterion: 'c', met: false, evidence: '' }], issues: [] },
    { verdict: 'reject', summary: 'x', criteria: [{ criterion: 'c', met: false, evidence: 'e' }], issues: 'none' },
    { verdict: 'nope', summary: 'x', criteria: [{ criterion: 'c', met: false, evidence: 'e' }], issues: [] },
  ]) {
    assert.equal(validateAudit(bad).ok, false);
  }
});

test('validateGate approves with empty must_fix and trims notes', () => {
  const res = validateGate({
    decision: 'APPROVE',
    summary: ' Good ',
    must_fix: ['should be ignored'],
    next_phase_notes: '  keep it small ',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, {
    decision: 'approve',
    summary: 'Good',
    must_fix: [],
    next_phase_notes: 'keep it small',
  });
});

test('validateGate guarantees must_fix on reject using fallbacks', () => {
  let res = validateGate({ decision: 'reject', summary: 'Fix tests', must_fix: ['add test'], next_phase_notes: '' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.must_fix, ['add test']);

  res = validateGate(
    { decision: 'reject', summary: 'Audit items remain', must_fix: [], next_phase_notes: '' },
    { auditMustFix: ['fix bug', 'add test'] },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.must_fix, ['fix bug', 'add test']);

  res = validateGate({ decision: 'reject', summary: 'Nope' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.must_fix, ['Nope']);
  assert.equal(res.value.next_phase_notes, '');

  for (const bad of [
    { decision: 'ship', summary: 'x' },
    { decision: 'approve', summary: '' },
    { decision: 'reject', summary: 'x', must_fix: 'add test' },
    { decision: 'reject', summary: 'x', must_fix: ['ok', ' '] },
  ]) {
    assert.equal(validateGate(bad).ok, false);
  }
});

test('validateGate refuses approval when the auditor rejected', () => {
  const okApprove = validateGate(
    { decision: 'approve', summary: 'Good', must_fix: [], next_phase_notes: '' },
    { auditVerdict: 'approve' },
  );
  assert.equal(okApprove.ok, true);
  const badApprove = validateGate(
    { decision: 'approve', summary: 'Looks fine to me', must_fix: [], next_phase_notes: '' },
    { auditVerdict: 'reject', auditMustFix: ['fix bug'] },
  );
  assert.equal(badApprove.ok, false);
  assert.match(badApprove.errors.join('\n'), /auditor verdict is "reject"/);
  const reject = validateGate(
    { decision: 'reject', summary: 'Audit items remain', must_fix: [], next_phase_notes: '' },
    { auditVerdict: 'reject', auditMustFix: ['fix bug'] },
  );
  assert.equal(reject.ok, true);
  assert.deepEqual(reject.value.must_fix, ['fix bug']);
});
