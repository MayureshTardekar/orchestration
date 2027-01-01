import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { normalizeConfig } from '../src/config.js';
import { repoStatus } from '../src/git.js';
import { RunnerError, createRun, renderSummary, resumeRun, runLoop } from '../src/runner.js';
import { loadState, readEvents, runArtifacts, saveState } from '../src/state.js';
import { createUi } from '../src/ui.js';
import { git, makeGitRepo, makeTempDir, removeDir } from '../test-utils/helpers.js';

// ------------------------------------------------------------------ helpers

const MARKER_CHECK = `"${process.execPath}" -e "const fs=require('fs');const t=fs.existsSync('marker.txt')?fs.readFileSync('marker.txt','utf8').trim():'';console.log('marker=' + t);process.exit(t==='good'?0:1)"`;

function testConfig(overrides = {}) {
  return normalizeConfig({
    gates: { plan: 'auto', commit: 'auto' },
    limits: { maxPlanRevisions: 2, maxRoundsPerPhase: 2, maxPhases: 6, agentTimeoutMinutes: 5, checkTimeoutMinutes: 2 },
    ...overrides,
  });
}

function makePlan(phaseCount = 2, { title = 'Test plan', checksByPhase = null } = {}) {
  return {
    title,
    summary: 'A plan for tests.',
    phases: Array.from({ length: phaseCount }, (_, i) => ({
      title: `Phase ${i + 1} title`,
      description: `Implement part ${i + 1}.`,
      acceptance: [`criterion ${i + 1}a`, `criterion ${i + 1}b`],
      checks: checksByPhase ? [...(checksByPhase[i] || [])] : [],
    })),
  };
}

function buildAudit(req, verdict = 'approve', { issues = [], summary } = {}) {
  const phase = req.state.plan.phases[req.state.phaseIndex];
  const met = verdict === 'approve';
  return {
    verdict,
    summary: summary || (verdict === 'approve' ? 'All criteria met.' : 'Criteria not met.'),
    criteria: phase.acceptance.map((criterion, i) => ({
      criterion,
      met,
      evidence: `Inspected change for criterion ${i + 1}`,
    })),
    issues,
  };
}

function jsonRes(value) {
  return { ok: true, text: JSON.stringify(value), json: null, durationMs: 1 };
}

function writeImplementerFiles(req, n, { marker = 'good', file = null } = {}) {
  const repo = path.resolve(req.state.repo);
  if (marker !== null) fs.writeFileSync(path.join(repo, 'marker.txt'), `${marker}\n`);
  const name = file || `phase-${req.state.phaseIndex + 1}-round-${req.state.round}.txt`;
  fs.writeFileSync(path.join(repo, name), `implemented by call ${n}\n`);
}

function defaultImplement(req, n) {
  writeImplementerFiles(req, n);
  return {
    ok: true,
    text: `Implemented phase ${req.state.phaseIndex + 1} round ${req.state.round}.\nChanged files: marker.txt`,
    json: null,
    durationMs: 1,
  };
}

/**
 * Scripted fake `runRole`. Handlers may be a value, a function(value, call
 * number), or a function returning a custom response object (for failures,
 * malformed text, etc.).
 */
function scriptedRoles(options = {}) {
  const {
    plan = makePlan(),
    review = { verdict: 'approve', summary: 'Plan is solid.', issues: [] },
    audit = (req) => buildAudit(req, 'approve'),
    gate = { decision: 'approve', summary: 'Approved.', must_fix: [], next_phase_notes: '' },
    implement = defaultImplement,
  } = options;
  const index = { planner: 0, planReviewer: 0, implementer: 0, auditor: 0, gate: 0 };
  const calls = [];

  const runRole = async (req) => {
    const role = req.role;
    const n = (index[role] = (index[role] || 0) + 1);
    const brief = fs.readFileSync(req.briefPath, 'utf8');
    const call = { role, n, brief, req };
    calls.push(call);

    if (options.onCall) {
      const custom = await options.onCall({ role, n, req, brief, calls, index });
      if (custom !== undefined) return custom;
    }
    if (role === 'planner') {
      return jsonRes(typeof plan === 'function' ? plan(n, req) : plan);
    }
    if (role === 'planReviewer') {
      return jsonRes(typeof review === 'function' ? review(n, req) : review);
    }
    if (role === 'implementer') {
      return await implement(req, n);
    }
    if (role === 'auditor') {
      const value = typeof audit === 'function' ? audit(req, n) : audit;
      return typeof value === 'string' ? { ok: true, text: value, json: null, durationMs: 1 } : jsonRes(value);
    }
    if (role === 'gate') {
      const value = typeof gate === 'function' ? gate(req, n) : gate;
      if (value && typeof value.text === 'string' && !('decision' in value)) return value;
      return jsonRes(value);
    }
    throw new Error(`Unexpected role in fake runner: ${role}`);
  };

  const briefsFor = (role) => calls.filter((c) => c.role === role).map((c) => c.brief);
  return { runRole, calls, index, briefsFor };
}

function outageAt(role, atCall) {
  return ({ role: r, n }) => {
    if (r === role && n === atCall) {
      return { ok: false, error: `simulated outage in ${r}`, durationMs: 1 };
    }
    return undefined;
  };
}

function fakeUi({ confirm = [], askLine = [], yes = false } = {}) {
  const writes = [];
  const counters = { confirm: 0, askLine: 0 };
  const answers = [...confirm];
  const lines = [...askLine];
  const ui = {
    yes,
    write: (line = '') => writes.push(String(line)),
    banner: (text) => writes.push(text),
    info: (text) => writes.push(String(text)),
    ok: (text) => writes.push(`ok ${text}`),
    warn: (text) => writes.push(`warn ${text}`),
    error: (text) => writes.push(`error ${text}`),
    step: (stage, detail) => writes.push(`step ${stage} ${detail || ''}`),
    result: (label, message) => writes.push(`result ${label} ${message}`),
    blank: () => writes.push(''),
    async confirm() {
      counters.confirm += 1;
      return answers.length > 0 ? answers.shift() : true;
    },
    async askLine() {
      counters.askLine += 1;
      return lines.length > 0 ? lines.shift() : '';
    },
  };
  return { ui, writes, counters };
}

function nonTtyUi() {
  const nonTty = () => {
    const stream = new PassThrough();
    let text = '';
    stream.on('data', (chunk) => {
      text += chunk.toString('utf8');
    });
    return { stream, text: () => text };
  };
  const output = nonTty();
  const input = new PassThrough();
  const ui = createUi({ output: output.stream, input, env: {} });
  return { ui, output: output.text };
}

function eventTypes(state) {
  return readEvents(state.runDir).map((e) => e.type);
}

function commitsInRepo(repo) {
  return git(repo, ['log', '--format=%s'])
    .split(/\r?\n/)
    .filter(Boolean);
}

const FIXED_NOW = new Date(2026, 11, 30, 10, 0, 0);

// --------------------------------------------------------------- createRun

test('createRun rejects non-git, commitless, dirty repos and bad input', async () => {
  const config = testConfig();
  const nonRepo = makeTempDir('harness-nonrepo-');
  try {
    await assert.rejects(
      () => createRun({ repo: nonRepo, goal: 'Do a thing', config }),
      (err) => err instanceof RunnerError && /Not a git repository/.test(err.message),
    );
  } finally {
    removeDir(nonRepo);
  }

  const empty = makeTempDir('harness-emptyrepo-');
  try {
    git(empty, ['init', '-q']);
    await assert.rejects(
      () => createRun({ repo: empty, goal: 'Do a thing', config }),
      (err) => err instanceof RunnerError && /no commits yet/i.test(err.message),
    );
  } finally {
    removeDir(empty);
  }

  const dirtyRepo = makeGitRepo();
  try {
    fs.writeFileSync(path.join(dirtyRepo.repo, 'README.md'), 'dirty change\n');
    await assert.rejects(
      () => createRun({ repo: dirtyRepo.repo, goal: 'Do a thing', config }),
      (err) => err instanceof RunnerError && /not clean/i.test(err.message),
    );
    // Preflight failures must not create branches, exclude entries or run dirs.
    assert.equal(fs.existsSync(path.join(dirtyRepo.repo, '.harness')), false);
    assert.equal(git(dirtyRepo.repo, ['branch', '--list', 'harness/*']), '');
    assert.match(fs.readFileSync(path.join(dirtyRepo.repo, '.git', 'info', 'exclude'), 'utf8'), /^#/);
  } finally {
    dirtyRepo.cleanup();
  }

  const { repo, cleanup } = makeGitRepo();
  try {
    await assert.rejects(
      () => createRun({ repo, goal: '   ', config }),
      (err) => err instanceof RunnerError && /Goal must be/.test(err.message),
    );
    await assert.rejects(
      () => createRun({ repo, goal: 'Do a thing', config, plan: { title: '', summary: '', phases: [] } }),
      (err) => err instanceof RunnerError && /Invalid plan/.test(err.message),
    );
    assert.equal(git(repo, ['status', '--porcelain']), '');
  } finally {
    cleanup();
  }
});

test('createRun creates branch, run dir, local exclude entry and supports a pre-approved plan', async () => {
  const { repo, branch, commit, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ stateDir: '.harness/runs' });
    const state = await createRun({ repo, goal: 'Build feature X', config, now: FIXED_NOW });

    assert.equal(state.status, 'running');
    assert.equal(state.stage, 'plan');
    assert.equal(state.id, '20261230-100000-build-feature-x');
    assert.equal(state.branch, `harness/${state.id}`);
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), `harness/${state.id}`);
    assert.equal(state.baseBranch, branch);
    assert.equal(state.baseCommit, commit);
    assert.equal(state.runDir, path.resolve(repo, '.harness', 'runs', state.id).replace(/\\/g, '/'));

    const artifacts = runArtifacts(path.join(repo, '.harness', 'runs', state.id));
    assert.ok(fs.existsSync(artifacts.state));
    assert.match(fs.readFileSync(artifacts.goal, 'utf8'), /Build feature X/);
    assert.equal(loadState(artifacts.dir).id, state.id);
    assert.deepEqual(eventTypes(state), ['run_created']);

    // `.harness/` is excluded via .git/info/exclude, never tracked.
    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\.harness\/$/m);
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal((await repoStatus(repo)).clean, true);

    // Same timestamp + goal yields a unique run id and branch.
    const second = await createRun({ repo, goal: 'Build feature X', config, now: FIXED_NOW });
    assert.equal(second.id, `${state.id}-2`);
    assert.equal(second.branch, `harness/${second.id}`);

    // Pre-approved plan skips the planning loop.
    const plan = makePlan(1);
    const third = await createRun({
      repo,
      goal: 'Separate goal',
      config,
      plan,
      now: new Date(2026, 11, 30, 11, 0, 0),
    });
    assert.equal(third.stage, 'implement');
    assert.deepEqual(third.plan, plan);
    assert.deepEqual(third.planDraft, plan);
    assert.equal(third.phases.length, 1);
    assert.equal(third.phases[0].status, 'pending');
    const thirdArtifacts = runArtifacts(third.runDir);
    assert.ok(fs.existsSync(thirdArtifacts.finalPlan));
    assert.deepEqual(JSON.parse(fs.readFileSync(thirdArtifacts.finalPlan, 'utf8')), plan);
    assert.deepEqual(eventTypes(third), ['run_created', 'plan_loaded']);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- happy path

test('happy path: 2 phases -> checks, audits, gates, per-phase commits, summary', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ checks: [MARKER_CHECK] });
    const plan = makePlan(2, { checksByPhase: [[MARKER_CHECK], []] });
    const state = await createRun({ repo, goal: 'Add a marker feature', config, now: FIXED_NOW });

    const roles = scriptedRoles({
      plan,
      gate: (req, n) => ({
        decision: 'approve',
        summary: `Phase approved (gate call ${n}).`,
        must_fix: [],
        next_phase_notes: n === 1 ? 'Keep the marker file intact.' : '',
      }),
      // Exercise the native structured-output path (res.json, empty text) for audits.
      onCall: ({ role, req }) => {
        if (role === 'auditor') {
          return { ok: true, text: '', json: buildAudit(req, 'approve'), durationMs: 1 };
        }
        return undefined;
      },
    });

    const ui = fakeUi();
    const finalState = await runLoop(state, { runRole: roles.runRole, ui: ui.ui });

    assert.equal(finalState.status, 'completed');
    assert.equal(finalState.stage, 'finalize');
    assert.equal(finalState.error, null);
    assert.equal(finalState.plan.title, plan.title);

    // Role calls and read/write flags.
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 2, gate: 2 });
    for (const call of roles.calls) {
      assert.equal(call.req.write, call.role === 'implementer', `${call.role} write flag`);
      assert.ok(call.req.stageDir.startsWith(path.resolve(state.runDir)));
    }
    const impl = roles.briefsFor('implementer');
    assert.match(impl[0], /Current phase: 1 of 2 — Phase 1 title \(attempt 1 of 2\)/);
    assert.doesNotMatch(impl[0], /Keep the marker file intact/);
    assert.match(impl[1], /Current phase: 2 of 2 — Phase 2 title/);
    assert.match(impl[1], /Keep the marker file intact\./);
    assert.match(impl[1], /1\. Phase 1 title — already implemented in an earlier phase/);
    assert.match(impl[1], /2\. Phase 2 title — CURRENT PHASE/);
    // Global checks + plan checks appear in the implement brief and are deduped at run time.
    assert.match(impl[0], new RegExp(MARKER_CHECK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 20)));

    // Phases, commits, clean tree.
    assert.equal(finalState.phases.length, 2);
    for (const ps of finalState.phases) {
      assert.equal(ps.status, 'approved');
      assert.match(ps.commit, /^[0-9a-f]{40}$/);
      assert.equal(ps.rounds.length, 1);
      assert.equal(ps.rounds[0].checksOk, true);
      assert.equal(ps.rounds[0].auditVerdict, 'approve');
      assert.equal(ps.rounds[0].gateDecision, 'approve');
      assert.equal(ps.rounds[0].commit, ps.commit);
      assert.equal(ps.rounds[0].artifactDir, `phases/phase-0${ps.index + 1}/round-01`);
    }
    assert.notEqual(finalState.phases[0].commit, finalState.phases[1].commit);
    assert.deepEqual(commitsInRepo(repo), [
      `harness(${state.id}): phase 2 - Phase 2 title`,
      `harness(${state.id}): phase 1 - Phase 1 title`,
      'initial commit',
    ]);
    assert.equal(await repoStatus(repo).then((s) => s.clean), true);
    assert.equal(roles.calls.find((c) => c.role === 'implementer').req.timeoutMs, 5 * 60_000);

    // Artifacts.
    const a = runArtifacts(finalState.runDir);
    assert.ok(fs.existsSync(a.finalPlan));
    assert.deepEqual(JSON.parse(fs.readFileSync(a.finalPlan, 'utf8')), plan);
    for (const schemaName of ['plan', 'plan-review', 'audit', 'gate']) {
      assert.ok(fs.existsSync(path.join(a.schemas, `${schemaName}.schema.json`)), `${schemaName} schema`);
    }
    for (const phaseIndex of [0, 1]) {
      const roundDir = a.roundDir(phaseIndex, 1);
      for (const rel of [
        'implement/brief.md',
        'implement/response.txt',
        'implement/summary.txt',
        'checks.json',
        'checks.log',
        'audit/brief.md',
        'audit/response.txt',
        'audit/audit.json',
        'audit/changes.txt',
        'audit/native-output.json',
        'gate/brief.md',
        'gate/response.txt',
        'gate/gate.json',
        'gate/changes.txt',
      ]) {
        assert.ok(fs.existsSync(path.join(roundDir, rel)), `missing artifact ${rel} for phase ${phaseIndex + 1}`);
      }
      const checks = JSON.parse(fs.readFileSync(path.join(roundDir, 'checks.json'), 'utf8'));
      assert.equal(checks.ok, true);
      assert.equal(checks.skipped, false);
      assert.equal(checks.commands.length, 1, 'global + phase duplicate check is deduped');
      assert.equal(checks.commands[0].ok, true);
      assert.match(fs.readFileSync(path.join(roundDir, 'checks.log'), 'utf8'), /marker=good/);
      assert.match(fs.readFileSync(path.join(roundDir, 'audit/changes.txt'), 'utf8'), /marker\.txt|phase-/);
    }

    // Plan artifacts.
    assert.ok(fs.existsSync(path.join(a.planDir, 'round-01', 'plan-draft.json')));
    assert.ok(fs.existsSync(path.join(a.planDir, 'review-01', 'plan-review.json')));

    // Events log records every transition in order.
    assert.deepEqual(eventTypes(finalState), [
      'run_created',
      'plan_drafted',
      'plan_reviewed',
      'plan_approved',
      'phase_implemented',
      'checks_passed',
      'audit_completed',
      'gate_decided',
      'phase_committed',
      'phase_implemented',
      'checks_passed',
      'audit_completed',
      'gate_decided',
      'phase_committed',
      'run_completed',
    ]);

    // Summary file.
    assert.ok(fs.existsSync(a.summary));
    const summary = fs.readFileSync(a.summary, 'utf8');
    assert.match(summary, /# Harness run summary/);
    assert.match(summary, new RegExp(`\\*\\*Run:\\*\\* \`${state.id}\``));
    assert.match(summary, /\*\*Status:\*\* completed/);
    assert.match(summary, /### Phase 1: Phase 1 title — approved/);
    assert.match(summary, /### Phase 2: Phase 2 title — approved/);
    assert.ok(summary.includes(finalState.phases[0].commit.slice(0, 10)));
    assert.ok(summary.includes(finalState.phases[1].commit.slice(0, 10)));
    assert.equal(summary.trim(), renderSummary(finalState).trim());

    // Resuming a completed run is a no-op.
    const againUi = fakeUi();
    const again = await resumeRun(finalState, { runRole: roles.runRole, ui: againUi.ui });
    assert.equal(again.status, 'completed');
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 2, gate: 2 });
    assert.match(againUi.writes.join('\n'), /already completed/);

    // State on disk matches.
    const saved = loadState(finalState.runDir);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.stage, 'finalize');
    assert.equal(saved.phases[1].commit, finalState.phases[1].commit);
  } finally {
    cleanup();
  }
});

test('pre-approved plan skips planner and plan reviewer', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig();
    const plan = makePlan(2);
    const state = await createRun({ repo, goal: 'Run with plan file', config, plan, now: FIXED_NOW });
    const roles = scriptedRoles({ plan });
    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(roles.index.planner, 0);
    assert.equal(roles.index.planReviewer, 0);
    assert.equal(roles.index.implementer, 2);
    assert.equal(roles.index.auditor, 2);
    assert.equal(roles.index.gate, 2);
    assert.equal(commitsInRepo(repo).length, 3);
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ planning

test('plan review revise loop: two revisions then approval', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxPlanRevisions: 2 } });
    const plans = [
      makePlan(1, { title: 'Plan v1' }),
      makePlan(2, { title: 'Plan v2' }),
      makePlan(2, { title: 'Plan v3' }),
    ];
    const state = await createRun({ repo, goal: 'Revise the plan', config, now: FIXED_NOW });

    const roles = scriptedRoles({
      plan: (n) => plans[n - 1],
      review: (n) =>
        n <= 2
          ? {
              verdict: 'revise',
              summary: `Issues found in review ${n}.`,
              issues: [
                { severity: 'high', phase: n, issue: `Problem ${n}`, suggestion: `Suggestion ${n}` },
              ],
            }
          : { verdict: 'approve', summary: 'Looks good now.', issues: [] },
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(finalState.plan.title, 'Plan v3');
    assert.equal(finalState.planDraft.title, 'Plan v3');
    assert.equal(finalState.planRevisionsLeft, 0);
    assert.equal(finalState.planCounter, 3);
    assert.equal(finalState.reviewCounter, 3);
    assert.equal(finalState.planReviews.length, 3);
    assert.deepEqual(
      finalState.planReviews.map((r) => r.verdict),
      ['revise', 'revise', 'approve'],
    );
    assert.deepEqual(roles.index, { planner: 3, planReviewer: 3, implementer: 2, auditor: 2, gate: 2 });

    const plannerBriefs = roles.briefsFor('planner');
    assert.match(plannerBriefs[0], /Output \*\*1 to 6 phases\*\*/);
    assert.match(plannerBriefs[1], /source: reviewer/);
    assert.match(plannerBriefs[1], /Problem 1/);
    assert.match(plannerBriefs[1], /Suggestion 1/);
    assert.match(plannerBriefs[1], /"title": "Plan v1"/);
    assert.match(plannerBriefs[2], /Problem 2/);
    assert.match(plannerBriefs[2], /"title": "Plan v2"/);

    const reviewBriefs = roles.briefsFor('planReviewer');
    assert.match(reviewBriefs[0], /review round 1/);
    assert.match(reviewBriefs[0], /"title": "Plan v1"/);
    assert.match(reviewBriefs[1], /review round 2/);
    assert.match(reviewBriefs[1], /"title": "Plan v2"/);
    assert.match(reviewBriefs[2], /review round 3/);
    assert.match(reviewBriefs[2], /"title": "Plan v3"/);

    const a = runArtifacts(finalState.runDir);
    for (const dir of ['round-01', 'review-01', 'revise-01', 'review-02', 'revise-02', 'review-03', 'final']) {
      assert.ok(fs.existsSync(path.join(a.planDir, dir)), `missing plan/${dir}`);
    }
    assert.equal(fs.existsSync(path.join(a.planDir, 'revise-03')), false);
    assert.equal(fs.existsSync(path.join(a.planDir, 'round-02')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.planDir, 'review-02', 'plan-review.json'), 'utf8')).verdict, 'revise');
    assert.deepEqual(JSON.parse(fs.readFileSync(a.finalPlan, 'utf8')).title, 'Plan v3');

    const events = eventTypes(finalState);
    assert.deepEqual(events.slice(0, 8), [
      'run_created',
      'plan_drafted',
      'plan_reviewed',
      'plan_revised',
      'plan_reviewed',
      'plan_revised',
      'plan_reviewed',
      'plan_approved',
    ]);
  } finally {
    cleanup();
  }
});

test('plan review revisions exhausted: proceeds to plan gate with reviewer-rejected draft', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxPlanRevisions: 1 } });
    const plans = [makePlan(1, { title: 'Draft one' }), makePlan(1, { title: 'Draft two' })];
    const state = await createRun({ repo, goal: 'Exhaust plan revisions', config, now: FIXED_NOW });

    const roles = scriptedRoles({
      plan: (n) => plans[n - 1],
      review: (n) => ({
        verdict: 'revise',
        summary: `Still not good (${n}).`,
        issues: [{ severity: 'medium', phase: 1, issue: `Remaining issue ${n}`, suggestion: 'Fix it' }],
      }),
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(finalState.plan.title, 'Draft two');
    assert.equal(finalState.planRevisionsLeft, 0);
    assert.equal(roles.index.planner, 2);
    assert.equal(roles.index.planReviewer, 2);
    assert.equal(finalState.planReviews.length, 2);

    const a = runArtifacts(finalState.runDir);
    assert.ok(fs.existsSync(path.join(a.planDir, 'revise-01')));
    assert.equal(fs.existsSync(path.join(a.planDir, 'revise-02')), false);
    assert.ok(fs.existsSync(path.join(a.planDir, 'review-02')));

    const events = readEvents(finalState.runDir);
    const reviews = events.filter((e) => e.type === 'plan_reviewed');
    assert.equal(reviews.length, 2);
    assert.equal(reviews[0].data.revisionsLeft, 0);
    assert.equal(reviews[1].data.verdict, 'revise');
    const approved = events.find((e) => e.type === 'plan_approved');
    assert.equal(approved.data.source, 'auto gate');
  } finally {
    cleanup();
  }
});

test('human plan gate rejection sends human feedback to planner without consuming reviewer revisions', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ gates: { plan: 'human', commit: 'auto' }, limits: { maxPlanRevisions: 2 } });
    const plans = [makePlan(1, { title: 'Initial draft' }), makePlan(2, { title: 'Human revised draft' })];
    const state = await createRun({ repo, goal: 'Plan with human gate', config, now: FIXED_NOW });

    const roles = scriptedRoles({ plan: (n) => plans[n - 1] });
    const ui = fakeUi({ confirm: [false, true], askLine: ['Split the work into two phases please'] });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: ui.ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(finalState.plan.title, 'Human revised draft');
    assert.equal(finalState.planRevisionsLeft, 2, 'human rejection must not consume reviewer revisions');
    assert.equal(finalState.planFeedbackSource, null);
    assert.equal(finalState.planFeedback, null);
    assert.equal(roles.index.planner, 2);
    assert.equal(roles.index.planReviewer, 2);
    assert.equal(ui.counters.confirm, 2);
    assert.equal(ui.counters.askLine, 1);

    const plannerBriefs = roles.briefsFor('planner');
    assert.match(plannerBriefs[1], /Feedback \(source: human\)/);
    assert.match(plannerBriefs[1], /Split the work into two phases please/);
    assert.match(plannerBriefs[1], /"title": "Initial draft"/);
    assert.match(ui.writes.join('\n'), /Plan: Initial draft/);
    assert.match(ui.writes.join('\n'), /Plan rejected — asking the planner to revise it/);

    const a = runArtifacts(finalState.runDir);
    for (const dir of ['round-01', 'review-01', 'revise-01', 'review-02', 'final']) {
      assert.ok(fs.existsSync(path.join(a.planDir, dir)), `missing plan/${dir}`);
    }
    const events = readEvents(finalState.runDir);
    assert.deepEqual(
      events.filter((e) => ['plan_gate_rejected', 'plan_revised', 'plan_approved'].includes(e.type)).map((e) => e.type),
      ['plan_gate_rejected', 'plan_revised', 'plan_approved'],
    );
    assert.equal(events.find((e) => e.type === 'plan_approved').data.source, 'human');
    assert.equal(events.find((e) => e.type === 'plan_gate_rejected').data.feedback, 'Split the work into two phases please');
  } finally {
    cleanup();
  }
});

// -------------------------------------------------------- per-phase loop

test('failed checks feed back to the implementer and retry until passing', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 3 } });
    const plan = makePlan(1, { checksByPhase: [[MARKER_CHECK]] });
    const state = await createRun({ repo, goal: 'Fix checks over rounds', config, now: FIXED_NOW });

    const roles = scriptedRoles({
      plan,
      implement: (req, n) => {
        const repoPath = path.resolve(req.state.repo);
        fs.writeFileSync(path.join(repoPath, 'marker.txt'), n < 3 ? `bad-${n}\n` : 'good\n');
        fs.writeFileSync(path.join(repoPath, `attempt-${n}.txt`), `attempt ${n}\n`);
        return { ok: true, text: `Attempt ${n} done.`, json: null, durationMs: 1 };
      },
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(roles.index.implementer, 3);
    assert.equal(roles.index.auditor, 1, 'auditor only runs once checks pass');
    assert.equal(roles.index.gate, 1);

    const ps = finalState.phases[0];
    assert.equal(ps.status, 'approved');
    assert.equal(ps.rounds.length, 3);
    assert.deepEqual(
      ps.rounds.map((r) => [r.round, r.checksOk, r.auditVerdict, r.gateDecision, r.source || null]),
      [
        [1, false, null, null, 'checks'],
        [2, false, null, null, 'checks'],
        [3, true, 'approve', 'approve', null],
      ],
    );
    assert.equal(ps.rounds[0].mustFix.length, 0);
    assert.equal(ps.rounds[2].commit, ps.commit);

    const implBriefs = roles.briefsFor('implementer');
    assert.match(implBriefs[0], /attempt 1 of 3/);
    assert.match(implBriefs[0], /None — this is the first attempt/);
    assert.match(implBriefs[1], /attempt 2 of 3/);
    assert.match(implBriefs[1], /round 1\) was rejected by harness checks/);
    assert.match(implBriefs[1], /marker=bad-1/);
    assert.match(implBriefs[1], /FAILED: exit code 1/);
    assert.match(implBriefs[2], /attempt 3 of 3/);
    assert.match(implBriefs[2], /round 2\) was rejected by harness checks/);
    assert.match(implBriefs[2], /marker=bad-2/);

    const a = runArtifacts(finalState.runDir);
    assert.equal(fs.existsSync(a.roundDir(0, 1) + path.sep + 'audit'), false);
    assert.equal(fs.existsSync(a.roundDir(0, 2) + path.sep + 'audit'), false);
    const c1 = JSON.parse(fs.readFileSync(path.join(a.roundDir(0, 1), 'checks.json'), 'utf8'));
    const c2 = JSON.parse(fs.readFileSync(path.join(a.roundDir(0, 2), 'checks.json'), 'utf8'));
    const c3 = JSON.parse(fs.readFileSync(path.join(a.roundDir(0, 3), 'checks.json'), 'utf8'));
    assert.equal(c1.ok, false);
    assert.equal(c1.commands[0].exitCode, 1);
    assert.equal(c2.ok, false);
    assert.equal(c3.ok, true);
    assert.match(fs.readFileSync(path.join(a.roundDir(0, 1), 'implement', 'response.txt'), 'utf8'), /Attempt 1 done/);

    const events = readEvents(finalState.runDir);
    assert.deepEqual(
      events.filter((e) => ['checks_failed', 'checks_passed', 'phase_committed'].includes(e.type)).map((e) => e.type),
      ['checks_failed', 'checks_failed', 'checks_passed', 'phase_committed'],
    );
  } finally {
    cleanup();
  }
});

test('audit reject -> gate reject (fallback to audit must-fix) -> retry -> approve', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 2 } });
    const plan = makePlan(1);
    const state = await createRun({ repo, goal: 'Audit reject flow', config, now: FIXED_NOW });

    const roles = scriptedRoles({
      plan,
      audit: (req, n) =>
        n === 1
          ? buildAudit(req, 'reject', {
              summary: 'One issue must be fixed.',
              issues: [
                {
                  severity: 'high',
                  title: 'Missing edge case',
                  file: 'marker.txt',
                  detail: 'Marker must be good',
                  must_fix: true,
                },
              ],
            })
          : buildAudit(req, 'approve'),
      gate: (req, n) =>
        n === 1
          ? { decision: 'reject', summary: 'Audit items remain.', must_fix: [], next_phase_notes: '' }
          : { decision: 'approve', summary: 'Fixed now.', must_fix: [], next_phase_notes: 'All good.' },
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(roles.index.implementer, 2);
    assert.equal(roles.index.auditor, 2);
    assert.equal(roles.index.gate, 2);

    const ps = finalState.phases[0];
    assert.equal(ps.rounds.length, 2);
    assert.deepEqual(
      ps.rounds.map((r) => [r.round, r.checksOk, r.auditVerdict, r.gateDecision]),
      [
        [1, true, 'reject', 'reject'],
        [2, true, 'approve', 'approve'],
      ],
    );
    const expectedMustFix = ['[high] Missing edge case (marker.txt): Marker must be good'];
    assert.deepEqual(ps.rounds[0].mustFix, expectedMustFix);
    assert.equal(ps.rounds[0].source, 'gate');

    assert.match(roles.briefsFor('implementer')[1], /rejected by the gate/);
    assert.match(roles.briefsFor('implementer')[1], /Missing edge case/);
    assert.match(roles.briefsFor('implementer')[1], /Marker must be good/);
    assert.match(roles.briefsFor('gate')[0], /"verdict": "reject"/);
    assert.match(roles.briefsFor('gate')[0], /Missing edge case/);
    assert.match(roles.briefsFor('gate')[1], /"verdict": "approve"/);

    const a = runArtifacts(finalState.runDir);
    const audit1 = JSON.parse(fs.readFileSync(path.join(a.roundDir(0, 1), 'audit', 'audit.json'), 'utf8'));
    assert.equal(audit1.verdict, 'reject');
    const gate1 = JSON.parse(fs.readFileSync(path.join(a.roundDir(0, 1), 'gate', 'gate.json'), 'utf8'));
    assert.equal(gate1.decision, 'reject');
    assert.deepEqual(gate1.must_fix, expectedMustFix);

    const events = readEvents(finalState.runDir);
    assert.deepEqual(
      events.filter((e) => ['audit_completed', 'gate_decided', 'gate_rejected', 'phase_committed'].includes(e.type)).map((e) => e.type),
      ['audit_completed', 'gate_decided', 'gate_rejected', 'audit_completed', 'gate_decided', 'phase_committed'],
    );
  } finally {
    cleanup();
  }
});

test('gate can reject an auditor-approved phase and pass its own must-fix items back', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 2 } });
    const state = await createRun({ repo, goal: 'Gate reject flow', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan: makePlan(1),
      gate: (req, n) =>
        n === 1
          ? {
              decision: 'reject',
              summary: 'I found a problem the auditor missed.',
              must_fix: ['Rename marker to flag', 'Add a test for the flag'],
              next_phase_notes: '',
            }
          : { decision: 'approve', summary: 'Good.', must_fix: [], next_phase_notes: '' },
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(roles.index.gate, 2);
    assert.equal(roles.index.auditor, 2);
    assert.deepEqual(finalState.phases[0].rounds[0].mustFix, ['Rename marker to flag', 'Add a test for the flag']);
    assert.equal(finalState.phases[0].rounds[0].auditVerdict, 'approve');
    assert.equal(finalState.phases[0].rounds[0].gateDecision, 'reject');

    const secondBrief = roles.briefsFor('implementer')[1];
    assert.match(secondBrief, /1\. Rename marker to flag/);
    assert.match(secondBrief, /2\. Add a test for the flag/);
    assert.match(secondBrief, /rejected by the gate/);
  } finally {
    cleanup();
  }
});

// ------------------------------------------------- blocked states + resume

test('max rounds: checks failure blocks the run; resume refuses without extra rounds and continues with them', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 2 } });
    const plan = makePlan(1, { checksByPhase: [[MARKER_CHECK]] });
    const state = await createRun({ repo, goal: 'Blocked on checks', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan,
      implement: (req, n) => {
        const repoPath = path.resolve(req.state.repo);
        fs.writeFileSync(path.join(repoPath, 'marker.txt'), n >= 3 ? 'good\n' : `bad-${n}\n`);
        fs.writeFileSync(path.join(repoPath, `attempt-${n}.txt`), `attempt ${n}\n`);
        return { ok: true, text: `Attempt ${n}.`, json: null, durationMs: 1 };
      },
    });

    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'checks');
    assert.equal(blocked.round, 2);
    assert.equal(blocked.maxRoundsPerPhase, 2);
    assert.equal(blocked.pendingCommit, false);
    assert.equal(blocked.error.reason, 'checks');
    assert.equal(blocked.error.stage, 'checks');
    assert.equal(blocked.error.artifactDir, 'phases/phase-01/round-02');
    assert.match(blocked.error.message, /Checks failed after 2 round\(s\) in phase 1/);
    assert.equal(blocked.feedback.source, 'checks');
    assert.equal(blocked.phases[0].status, 'blocked');
    assert.equal(blocked.phases[0].rounds.length, 2);
    assert.equal(blocked.phases[0].rounds[1].round, 2);
    assert.equal(blocked.phases[0].rounds[1].checksOk, false);
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 0, gate: 0 });
    assert.equal(commitsInRepo(repo).length, 1, 'no commit for a blocked phase');
    assert.equal(eventTypes(blocked).at(-1), 'run_blocked');

    // Summary rendering for a blocked run points at the resume command.
    const summary = renderSummary(blocked);
    assert.match(summary, /## Blocked/);
    assert.match(summary, /Current phase: 1 — Phase 1 title/);
    assert.match(summary, /Current round: 2 of 2/);
    assert.match(summary, /Resume with: `harness resume \S+ --repo "[^"]+" --extra-rounds 2`/);
    assert.match(summary, /Artifacts: `phases\/phase-01\/round-02`/);

    // Resume without extra rounds is refused without calling any provider.
    const refuseUi = fakeUi();
    const refused = await resumeRun(loadState(state.runDir), { runRole: roles.runRole, ui: refuseUi.ui });
    assert.equal(refused.status, 'blocked');
    assert.equal(refused.round, 2);
    assert.match(refused.error.message, /No rounds left for phase 1 \(round 2 of 2\)/);
    assert.match(refused.error.message, /--extra-rounds/);
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 0, gate: 0 });
    assert.equal(eventTypes(refused).at(-1), 'resume_refused');
    assert.equal(refused.phases[0].rounds.length, 2);

    // Resume with one extra round: maxRounds becomes 3, round 3 implements and passes.
    const resumeUi = fakeUi();
    const resumed = await resumeRun(loadState(state.runDir), {
      runRole: roles.runRole,
      ui: resumeUi.ui,
      extraRounds: 1,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.stage, 'finalize');
    assert.equal(resumed.maxRoundsPerPhase, 3);
    assert.equal(resumed.round, 3);
    assert.equal(resumed.error, null);
    assert.equal(resumed.feedback, null);
    assert.equal(resumed.phases[0].status, 'approved');
    assert.equal(resumed.phases[0].rounds.length, 3);
    assert.deepEqual(
      resumed.phases[0].rounds.map((r) => [r.round, r.checksOk]),
      [
        [1, false],
        [2, false],
        [3, true],
      ],
    );
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 3, auditor: 1, gate: 1 });
    const impl3 = roles.briefsFor('implementer')[2];
    assert.match(impl3, /attempt 3 of 3/);
    assert.match(impl3, /round 2\) was rejected by harness checks/);
    assert.match(impl3, /marker=bad-2/);

    const types = eventTypes(resumed);
    assert.ok(types.includes('resume_refused'));
    assert.ok(types.includes('run_resumed'));
    assert.equal(types.filter((t) => t === 'run_resumed').length, 1);
    assert.equal(types.at(-1), 'run_completed');
    assert.equal(commitsInRepo(repo).length, 2);
    assert.match(resumeUi.writes.join('\n'), /step resume run \S+ at stage implement/);
    assert.match(resumeUi.writes.join('\n'), /phase 1\/1 · implement \(round 3\/3\)/);
  } finally {
    cleanup();
  }
});

test('max rounds: gate rejection blocks at the gate; resume with --extra-rounds opens a new round', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 1 } });
    const state = await createRun({ repo, goal: 'Blocked on gate', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan: makePlan(1),
      gate: (req, n) =>
        n === 1
          ? { decision: 'reject', summary: 'Not yet.', must_fix: ['Gate says fix it'], next_phase_notes: '' }
          : { decision: 'approve', summary: 'Now good.', must_fix: [], next_phase_notes: '' },
    });

    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'gate');
    assert.equal(blocked.round, 1);
    assert.equal(blocked.error.reason, 'gate');
    assert.equal(blocked.error.artifactDir, 'phases/phase-01/round-01');
    assert.equal(blocked.phases[0].status, 'blocked');
    assert.equal(blocked.feedback.source, 'gate');
    assert.deepEqual(blocked.phases[0].rounds[0].mustFix, ['Gate says fix it']);
    assert.equal(blocked.pendingCommit, false);
    assert.equal(commitsInRepo(repo).length, 1);

    const refused = await resumeRun(loadState(state.runDir), { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(refused.status, 'blocked');
    assert.match(refused.error.message, /No rounds left/);
    assert.equal(roles.index.implementer, 1);
    assert.equal(roles.index.gate, 1);

    const resumed = await resumeRun(loadState(state.runDir), {
      runRole: roles.runRole,
      ui: fakeUi().ui,
      extraRounds: 1,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.maxRoundsPerPhase, 2);
    assert.equal(resumed.phases[0].rounds.length, 2);
    assert.deepEqual(
      resumed.phases[0].rounds.map((r) => [r.round, r.gateDecision]),
      [
        [1, 'reject'],
        [2, 'approve'],
      ],
    );
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 2, gate: 2 });
    assert.match(roles.briefsFor('implementer')[1], /Gate says fix it/);
    assert.equal(commitsInRepo(repo).length, 2);
  } finally {
    cleanup();
  }
});

test('human commit gate: declining asks for feedback and starts a new round with human feedback', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ gates: { plan: 'auto', commit: 'human' }, limits: { maxRoundsPerPhase: 2 } });
    const state = await createRun({ repo, goal: 'Human commit gate', config, now: FIXED_NOW });
    const roles = scriptedRoles({ plan: makePlan(1) });
    const ui = fakeUi({ confirm: [false, true], askLine: ['Change the marker text'] });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: ui.ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(ui.counters.confirm, 2);
    assert.equal(ui.counters.askLine, 1);
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 2, auditor: 2, gate: 2 });

    const ps = finalState.phases[0];
    assert.equal(ps.rounds.length, 2);
    assert.deepEqual(
      ps.rounds.map((r) => [r.round, r.gateDecision, r.source || null]),
      [
        [1, 'reject', 'human'],
        [2, 'approve', null],
      ],
    );
    assert.deepEqual(ps.rounds[0].mustFix, ['Change the marker text']);
    assert.equal(ps.rounds[0].auditVerdict, 'approve');
    assert.match(roles.briefsFor('implementer')[1], /human reviewer declined/);
    assert.match(roles.briefsFor('implementer')[1], /Change the marker text/);
    assert.ok(ui.writes.join('\n').includes('Ready to commit phase 1: Phase 1 title'));

    const events = readEvents(finalState.runDir);
    assert.deepEqual(
      events.filter((e) => ['commit_gate_rejected', 'phase_committed'].includes(e.type)).map((e) => e.type),
      ['commit_gate_rejected', 'phase_committed'],
    );
    assert.equal(commitsInRepo(repo).length, 2);
  } finally {
    cleanup();
  }
});

test('human commit gate without a TTY pauses as awaiting_human; resume finishes without re-calling the gate', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ gates: { plan: 'auto', commit: 'human' } });
    const state = await createRun({ repo, goal: 'Await human commit', config, now: FIXED_NOW });
    const roles = scriptedRoles({ plan: makePlan(1) });
    const terminal = nonTtyUi();

    const paused = await runLoop(state, { runRole: roles.runRole, ui: terminal.ui });
    assert.equal(paused.status, 'awaiting_human');
    assert.equal(paused.stage, 'gate');
    assert.equal(paused.pendingCommit, true);
    assert.equal(paused.error.reason, 'human-gate');
    assert.equal(paused.error.stage, 'gate');
    assert.match(paused.error.message, /Human approval is required/);
    assert.equal(paused.phases[0].status, 'implementing');
    assert.equal(paused.currentGate.decision, 'approve');
    assert.equal(commitsInRepo(repo).length, 1, 'no commit while waiting for human approval');
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 1, auditor: 1, gate: 1 });
    assert.equal(eventTypes(paused).at(-1), 'awaiting_human');
    assert.equal(loadState(paused.runDir).status, 'awaiting_human');
    assert.match(terminal.output(), /Human approval is required/);

    // Resuming again without a TTY pauses again, still without re-calling the gate.
    const pausedAgain = await resumeRun(loadState(state.runDir), { runRole: roles.runRole, ui: nonTtyUi().ui });
    assert.equal(pausedAgain.status, 'awaiting_human');
    assert.equal(roles.index.gate, 1);
    assert.equal(commitsInRepo(repo).length, 1);

    // Resuming with --yes approves the commit gate and commits the already-approved phase.
    const yesUi = fakeUi({ yes: true });
    const resumed = await resumeRun(loadState(state.runDir), { runRole: roles.runRole, ui: yesUi.ui });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.pendingCommit, false);
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 1, auditor: 1, gate: 1 });
    assert.equal(commitsInRepo(repo).length, 2);
    assert.equal(resumed.phases[0].commit, resumed.phases[0].rounds[0].commit);
    const types = eventTypes(resumed);
    assert.equal(types.filter((t) => t === 'run_resumed').length, 2);
    assert.equal(types.at(-1), 'run_completed');
  } finally {
    cleanup();
  }
});

// ------------------------------------------------- structured output + repair

test('invalid JSON is repaired once for the same role and the run continues', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 1 } });
    const state = await createRun({ repo, goal: 'Repair transient output', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan: makePlan(1),
      onCall: ({ role, n }) => {
        if (role === 'auditor' && n === 1) {
          return { ok: true, text: 'Sorry, my verdict is approve!', json: null, durationMs: 1 };
        }
        return undefined;
      },
    });

    const finalState = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(finalState.status, 'completed');
    assert.equal(roles.index.auditor, 2, 'auditor was repaired once');
    assert.equal(roles.index.gate, 1);

    const auditCalls = roles.calls.filter((c) => c.role === 'auditor');
    assert.equal(auditCalls[1].req.stageDir, path.join(state.runDir, 'phases', 'phase-01', 'round-01', 'audit', 'repair-1'));
    assert.match(auditCalls[1].brief, /output repair/);
    assert.match(auditCalls[1].brief, /Sorry, my verdict is approve!/);
    assert.match(auditCalls[1].brief, /could not|JSON/i);

    const roundDir = runArtifacts(finalState.runDir).roundDir(0, 1);
    assert.match(fs.readFileSync(path.join(roundDir, 'audit', 'response.txt'), 'utf8'), /Sorry, my verdict/);
    const parseError = fs.readFileSync(path.join(roundDir, 'audit', 'parse-error.txt'), 'utf8');
    assert.match(parseError, /Errors:/);
    assert.match(parseError, /Sorry, my verdict/);
    assert.ok(fs.existsSync(path.join(roundDir, 'audit', 'repair-1', 'brief.md')));
    assert.ok(fs.existsSync(path.join(roundDir, 'audit', 'repair-1', 'response.txt')));
    const audit = JSON.parse(fs.readFileSync(path.join(roundDir, 'audit', 'audit.json'), 'utf8'));
    assert.equal(audit.verdict, 'approve');
  } finally {
    cleanup();
  }
});

test('invalid structured output twice blocks the run with artifact paths; resume retries the call', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig({ limits: { maxRoundsPerPhase: 1 } });
    const state = await createRun({ repo, goal: 'Block on invalid gate output', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan: makePlan(1),
      onCall: ({ role, n }) => {
        if (role !== 'gate') return undefined;
        if (n === 1) return { ok: true, text: '{"decision":"approve"}', json: null, durationMs: 1 };
        if (n === 2) return { ok: true, text: 'I still cannot comply.', json: null, durationMs: 1 };
        return undefined; // call 3 after resume returns the valid scripted gate approval
      },
    });

    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'gate');
    assert.equal(blocked.round, 1);
    assert.equal(blocked.currentGate, null);
    assert.equal(blocked.error.stage, 'gate');
    assert.equal(blocked.error.artifactDir, 'phases/phase-01/round-01/gate/repair-1');
    assert.match(blocked.error.message, /did not return valid structured output after one repair retry/);
    assert.ok(Array.isArray(blocked.error.errors) && blocked.error.errors.length > 0);
    assert.ok(blocked.error.errors.some((e) => /Could not find a valid JSON object/.test(e)));
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 1, auditor: 1, gate: 2 });
    assert.equal(commitsInRepo(repo).length, 1);
    assert.equal(eventTypes(blocked).at(-1), 'run_blocked');

    const gateDir = path.join(runArtifacts(blocked.runDir).roundDir(0, 1), 'gate');
    const firstError = fs.readFileSync(path.join(gateDir, 'parse-error.txt'), 'utf8');
    assert.match(firstError, /summary must be a non-empty string/);
    assert.match(firstError, /"decision":"approve"/);
    const secondError = fs.readFileSync(path.join(gateDir, 'repair-1', 'parse-error.txt'), 'utf8');
    assert.match(secondError, /I still cannot comply/);
    assert.equal(fs.existsSync(path.join(gateDir, 'gate.json')), false);
    assert.equal(fs.existsSync(path.join(gateDir, 'repair-1', 'brief.md')), true);

    const resumed = await resumeRun(loadState(blocked.runDir), { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.error, null);
    assert.equal(resumed.currentGate, null);
    assert.equal(roles.index.gate, 3);
    assert.equal(commitsInRepo(repo).length, 2);
    assert.ok(fs.existsSync(path.join(runArtifacts(resumed.runDir).roundDir(0, 1), 'gate', 'gate.json')));
    assert.equal(eventTypes(resumed).at(-1), 'run_completed');
  } finally {
    cleanup();
  }
});

// ----------------------------------------------------------- resume table

test('resume continues from every stage', async (t) => {
  const rows = [
    { stage: 'plan', failRole: 'planner' },
    { stage: 'planReview', failRole: 'planReviewer' },
    { stage: 'planRevise' },
    { stage: 'planGate' },
    { stage: 'implement', failRole: 'implementer' },
    { stage: 'checks' },
    { stage: 'audit', failRole: 'auditor' },
    { stage: 'gate', failRole: 'gate' },
    { stage: 'finalize' },
  ];

  for (const row of rows) {
    await t.test(row.stage, async () => {
      const { repo, cleanup } = makeGitRepo();
      try {
        let state;
        let roles;
        let paused;
        let resumeUi = fakeUi();

        if (row.stage === 'planGate') {
          const config = testConfig({ gates: { plan: 'human', commit: 'auto' } });
          state = await createRun({ repo, goal: `Resume from ${row.stage}`, config, now: FIXED_NOW });
          roles = scriptedRoles({ plan: makePlan(1) });
          paused = await runLoop(state, { runRole: roles.runRole, ui: nonTtyUi().ui });
          assert.equal(paused.status, 'awaiting_human');
          assert.equal(paused.stage, 'planGate');
          assert.equal(paused.error.reason, 'human-gate');
          assert.equal(roles.index.planner, 1);
          assert.equal(roles.index.planReviewer, 1);
          resumeUi = fakeUi({ yes: true });
        } else if (row.stage === 'checks') {
          const config = testConfig({ limits: { maxRoundsPerPhase: 1 } });
          state = await createRun({ repo, goal: `Resume from ${row.stage}`, config, now: FIXED_NOW });
          roles = scriptedRoles({
            plan: makePlan(1, { checksByPhase: [[MARKER_CHECK]] }),
            implement: (req, n) => {
              const repoPath = path.resolve(req.state.repo);
              fs.writeFileSync(path.join(repoPath, 'marker.txt'), n === 1 ? 'bad\n' : 'good\n');
              fs.writeFileSync(path.join(repoPath, `attempt-${n}.txt`), `attempt ${n}\n`);
              return { ok: true, text: `Attempt ${n}.`, json: null, durationMs: 1 };
            },
          });
          paused = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
          assert.equal(paused.status, 'blocked');
          assert.equal(paused.stage, 'checks');
          assert.equal(paused.error.reason, 'checks');
          assert.equal(paused.round, 1);
          assert.equal(paused.feedback.source, 'checks');
          assert.equal(paused.phases[0].status, 'blocked');
          assert.equal(eventTypes(paused).at(-1), 'run_blocked');
        } else if (row.stage === 'planRevise') {
          const config = testConfig();
          state = await createRun({ repo, goal: `Resume from ${row.stage}`, config, now: FIXED_NOW });
          roles = scriptedRoles({
            plan: makePlan(1),
            review: (n) =>
              n === 1
                ? {
                    verdict: 'revise',
                    summary: 'Needs one revision.',
                    issues: [{ severity: 'medium', phase: 1, issue: 'Tighten it', suggestion: 'Be specific' }],
                  }
                : { verdict: 'approve', summary: 'Approved.', issues: [] },
            // Planner call 1 = initial draft, call 2 = revision attempt that fails.
            onCall: outageAt('planner', 2),
          });
          paused = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
          assert.equal(paused.status, 'blocked');
          assert.equal(paused.stage, 'planRevise');
          assert.match(paused.error.message, /simulated outage in planner/);
          assert.equal(paused.error.artifactDir, 'plan/revise-01');
          assert.equal(eventTypes(paused).at(-1), 'run_blocked');
        } else if (row.stage === 'finalize') {
          const config = testConfig();
          state = await createRun({ repo, goal: `Resume from ${row.stage}`, config, now: FIXED_NOW });
          roles = scriptedRoles({ plan: makePlan(1) });
          const completed = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
          assert.equal(completed.status, 'completed');
          // Simulate a crash after the last commit but before summary.md was written.
          state = loadState(completed.runDir);
          state.status = 'failed';
          state.stage = 'finalize';
          state.error = { message: 'simulated crash before summary', stage: 'finalize', artifactDir: null };
          saveState(state);
          fs.rmSync(path.join(state.runDir, 'summary.md'), { force: true });
          paused = state;
        } else {
          const config = testConfig();
          state = await createRun({ repo, goal: `Resume from ${row.stage}`, config, now: FIXED_NOW });
          roles = scriptedRoles({ plan: makePlan(1), onCall: outageAt(row.failRole, 1) });
          paused = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
          assert.equal(paused.status, 'blocked');
          assert.equal(paused.stage, row.stage);
          assert.match(paused.error.message, /simulated outage/);
          assert.equal(paused.error.stage, row.stage);
          assert.ok(paused.error.artifactDir, 'blocked state records artifactDir');
          assert.equal(fs.existsSync(path.join(paused.runDir, paused.error.artifactDir)), true);
          assert.equal(eventTypes(paused).at(-1), 'run_blocked');
        }

        // Resume from the persisted state (never from a stale in-memory copy).
        const persisted = loadState(state.runDir);
        const beforeEvents = eventTypes(persisted).length;
        const resumed = await resumeRun(persisted, {
          runRole: roles.runRole,
          ui: resumeUi.ui,
          ...(row.stage === 'checks' ? { extraRounds: 1 } : {}),
        });

        assert.equal(resumed.status, 'completed', `stage ${row.stage} should complete after resume`);
        assert.equal(resumed.stage, 'finalize');
        assert.equal(resumed.error, null);
        assert.equal(resumed.phases[0].status, 'approved');
        assert.match(resumed.phases[0].commit, /^[0-9a-f]{40}$/);
        assert.equal(fs.existsSync(path.join(resumed.runDir, 'summary.md')), true);
        assert.equal((await repoStatus(repo)).clean, true);
        assert.equal(commitsInRepo(repo).length, 2, 'one phase commit plus the initial commit');
        assert.deepEqual(loadState(resumed.runDir).status, 'completed');

        const events = readEvents(resumed.runDir);
        assert.ok(events.length > beforeEvents);
        assert.equal(events[beforeEvents].type, 'run_resumed');
        assert.equal(events.at(-1).type, 'run_completed');
        assert.match(resumed.plan.title, /Test plan/);
        assert.equal(resumed.planRevisionsLeft >= 0, true);
      } finally {
        cleanup();
      }
    });
  }
});

test('resume refuses to continue when the repo is on the wrong branch', async () => {
  const { repo, branch, cleanup } = makeGitRepo();
  try {
    const config = testConfig();
    const state = await createRun({ repo, goal: 'Wrong branch guard', config, now: FIXED_NOW });
    const roles = scriptedRoles({ plan: makePlan(1), onCall: outageAt('planner', 1) });
    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'plan');

    git(repo, ['switch', branch]);
    await assert.rejects(
      () => resumeRun(loadState(blocked.runDir), { runRole: roles.runRole, ui: fakeUi().ui }),
      (err) => {
        assert.ok(err instanceof RunnerError);
        assert.match(err.message, /Repository is on branch/);
        assert.ok(err.message.includes(blocked.branch), 'error names the expected run branch');
        assert.match(err.message, /git -C .* switch/);
        return true;
      },
    );

    git(repo, ['switch', blocked.branch]);
    const resumed = await resumeRun(loadState(blocked.runDir), { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(resumed.status, 'completed');
    assert.equal(roles.index.planner, 2);
    assert.equal(roles.index.planReviewer, 1);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- git edge cases

test('gate approval with no working tree changes blocks with reason no-changes', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig();
    const state = await createRun({ repo, goal: 'No changes case', config, now: FIXED_NOW });
    const roles = scriptedRoles({
      plan: makePlan(1),
      implement: async (req, n) => ({ ok: true, text: `Nothing changed (call ${n}).`, json: null, durationMs: 1 }),
    });
    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'gate');
    assert.equal(blocked.error.reason, 'no-changes');
    assert.match(blocked.error.message, /no changes to commit/);
    assert.equal(blocked.phases[0].status, 'implementing');
    assert.equal(blocked.phases[0].commit, null);
    assert.equal(blocked.currentGate.decision, 'approve');
    assert.equal(roles.index.gate, 1);
    assert.equal(commitsInRepo(repo).length, 1);
    assert.deepEqual(eventTypes(blocked).slice(-2), ['gate_decided', 'run_blocked']);
  } finally {
    cleanup();
  }
});

test('git commit failure blocks with commit-failed; resume retries commit without re-calling the gate', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const config = testConfig();
    const state = await createRun({ repo, goal: 'Commit failure case', config, now: FIXED_NOW });
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "hook refuses commit" >&2\nexit 1\n');
    if (process.platform !== 'win32') fs.chmodSync(hook, 0o755);

    const roles = scriptedRoles({ plan: makePlan(1) });
    const blocked = await runLoop(state, { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stage, 'gate');
    assert.equal(blocked.error.reason, 'commit-failed');
    assert.match(blocked.error.message, /git commit failed/);
    assert.equal(blocked.error.artifactDir, 'phases/phase-01/round-01');
    assert.equal(blocked.pendingCommit, false);
    assert.equal(blocked.currentGate.decision, 'approve');
    assert.equal(blocked.phases[0].status, 'implementing');
    assert.equal(blocked.phases[0].commit, null);
    assert.equal(blocked.currentChecks.ok, true);
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 1, auditor: 1, gate: 1 });
    assert.equal(commitsInRepo(repo).length, 1);
    assert.deepEqual(eventTypes(blocked).slice(-2), ['gate_decided', 'run_blocked']);

    fs.rmSync(hook, { force: true });
    const resumed = await resumeRun(loadState(blocked.runDir), { runRole: roles.runRole, ui: fakeUi().ui });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.error, null);
    // Gate was already approved for this round: resume committed directly.
    assert.deepEqual(roles.index, { planner: 1, planReviewer: 1, implementer: 1, auditor: 1, gate: 1 });
    assert.equal(commitsInRepo(repo).length, 2);
    assert.equal(resumed.phases[0].status, 'approved');
    assert.equal(resumed.phases[0].rounds[0].commit, resumed.phases[0].commit);
    assert.equal(await repoStatus(repo).then((s) => s.clean), true);
  } finally {
    cleanup();
  }
});
