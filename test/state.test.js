import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/config.js';
import {
  StateError,
  appendEvent,
  assertValidRunId,
  buildPhaseStates,
  createInitialState,
  initRunDir,
  listRuns,
  loadRun,
  loadState,
  readEvents,
  runArtifacts,
  runDirFor,
  runsRoot,
  saveState,
  uniqueRunId,
} from '../src/state.js';
import { makeTempDir, removeDir } from '../test-utils/helpers.js';

const PLAN = {
  title: 'Add feature',
  summary: 'Do things',
  phases: [
    { title: 'One', description: 'First', acceptance: ['a'], checks: [] },
    { title: 'Two', description: 'Second', acceptance: ['b'], checks: [] },
  ],
};

function fixture() {
  const repo = makeTempDir('harness-state-');
  const config = normalizeConfig({});
  return { repo, config, cleanup: () => removeDir(repo) };
}

test('assertValidRunId rejects traversal and bad ids', () => {
  assert.equal(assertValidRunId('20261230-120000-goal'), '20261230-120000-goal');
  for (const bad of ['', '   ', 'a/b', 'a\\b', '..', '../x', '.hidden', 'a..b', null, 42]) {
    assert.throws(() => assertValidRunId(bad), StateError, `should reject ${JSON.stringify(bad)}`);
  }
});

test('runsRoot / runDirFor / uniqueRunId', () => {
  const { repo, config, cleanup } = fixture();
  try {
    assert.equal(runsRoot(repo, config), path.resolve(repo, '.harness', 'runs'));
    assert.equal(runDirFor(repo, config, 'run-1'), path.join(runsRoot(repo, config), 'run-1'));
    assert.throws(() => runDirFor(repo, config, '../escape'), StateError);

    const date = new Date(2026, 11, 30, 14, 25, 30);
    const first = uniqueRunId(repo, config, 'Add login API', date);
    assert.equal(first, '20261230-142530-add-login-api');
    fs.mkdirSync(path.join(runsRoot(repo, config), first), { recursive: true });
    const second = uniqueRunId(repo, config, 'Add login API', date);
    assert.equal(second, '20261230-142530-add-login-api-2');
    fs.mkdirSync(path.join(runsRoot(repo, config), second), { recursive: true });
    assert.equal(uniqueRunId(repo, config, 'Add login API', date), '20261230-142530-add-login-api-3');

    // Custom stateDir resolves relative to repo.
    const custom = normalizeConfig({ stateDir: '.custom/state' });
    assert.equal(runsRoot(repo, custom), path.resolve(repo, '.custom', 'state'));
  } finally {
    cleanup();
  }
});

test('createInitialState + buildPhaseStates', () => {
  const config = normalizeConfig({ limits: { maxPlanRevisions: 3, maxRoundsPerPhase: 4 } });
  const state = createInitialState({
    id: 'r1',
    goal: 'Goal text',
    repo: process.cwd(),
    runDir: path.join(process.cwd(), '.harness', 'runs', 'r1'),
    config,
    branch: 'harness/r1',
    baseBranch: 'main',
    baseCommit: 'abc1234',
    now: new Date('2026-12-30T10:00:00.000Z'),
  });
  assert.equal(state.version, 1);
  assert.equal(state.status, 'running');
  assert.equal(state.stage, 'plan');
  assert.equal(state.planRevisionsLeft, 3);
  assert.equal(state.maxRoundsPerPhase, 4);
  assert.equal(state.planCounter, 1);
  assert.equal(state.reviewCounter, 0);
  assert.equal(state.phaseIndex, 0);
  assert.equal(state.round, 1);
  assert.equal(state.branch, 'harness/r1');
  assert.equal(state.baseBranch, 'main');
  assert.equal(state.baseCommit, 'abc1234');
  assert.equal(state.createdAt, '2026-12-30T10:00:00.000Z');
  assert.equal(state.updatedAt, state.createdAt);
  assert.equal(state.error, null);
  assert.ok(!state.repo.includes('\\'), 'repo path is stored with forward slashes');

  const phases = buildPhaseStates(PLAN);
  assert.deepEqual(
    phases.map((p) => [p.index, p.title, p.status, p.commit, p.rounds]),
    [
      [0, 'One', 'pending', null, []],
      [1, 'Two', 'pending', null, []],
    ],
  );
});

test('initRunDir creates goal.md, state.json, events.jsonl; saveState/loadState round-trip', () => {
  const { repo, config, cleanup } = fixture();
  try {
    const { state, runDir } = initRunDir({
      id: 'run-one',
      goal: 'Build the thing',
      repo,
      config,
      branch: 'harness/run-one',
      baseBranch: 'main',
      baseCommit: 'deadbeef',
      now: new Date('2026-12-30T12:00:00.000Z'),
    });
    assert.equal(runDir, runDirFor(repo, config, 'run-one'));
    assert.equal(fs.readFileSync(path.join(runDir, 'goal.md'), 'utf8'), '# Goal\n\nBuild the thing\n');
    assert.ok(fs.existsSync(path.join(runDir, 'state.json')));

    const loaded = loadState(runDir);
    assert.equal(loaded.id, 'run-one');
    assert.equal(loaded.goal, 'Build the thing');
    assert.deepEqual(loaded.config, config);

    // initRunDir refuses to overwrite an existing run.
    assert.throws(() => initRunDir({ id: 'run-one', goal: 'x', repo, config, branch: 'b' }), StateError);

    const events = readEvents(runDir);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'run_created');
    assert.equal(events[0].stage, 'plan');
    assert.equal(events[0].data.branch, 'harness/run-one');

    // Mutate + save -> persisted.
    state.stage = 'planReview';
    state.planDraft = PLAN;
    saveState(state);
    const reloaded = loadState(path.join(runDir, 'state.json'));
    assert.equal(reloaded.stage, 'planReview');
    assert.deepEqual(reloaded.planDraft, PLAN);
    assert.ok(reloaded.updatedAt >= state.createdAt);
    assert.equal(loadRun(repo, config, 'run-one').stage, 'planReview');
  } finally {
    cleanup();
  }
});

test('appendEvent / readEvents tolerate corrupt lines and support limit', () => {
  const { repo, config, cleanup } = fixture();
  try {
    const { runDir } = initRunDir({ id: 'run-ev', goal: 'e', repo, config, branch: 'harness/run-ev' });
    appendEvent(runDir, { type: 'custom', stage: 'checks', phase: 1, round: 2, message: 'hi', data: { n: 1 } });
    fs.appendFileSync(path.join(runDir, 'events.jsonl'), '{not valid json\n');
    appendEvent(runDir, { type: 'last', message: 'bye' });
    const all = readEvents(runDir);
    assert.equal(all.length, 3);
    assert.equal(all[1].type, 'custom');
    assert.equal(all[1].phase, 1);
    assert.equal(all[1].round, 2);
    assert.deepEqual(all[1].data, { n: 1 });
    const lastTwo = readEvents(runDir, { limit: 2 });
    assert.deepEqual(lastTwo.map((e) => e.type), ['custom', 'last']);
    assert.equal(readEvents(runDir, { limit: 1 })[0].type, 'last');
    // Missing directory yields an empty list instead of throwing.
    assert.deepEqual(readEvents(path.join(repo, 'does-not-exist')), []);
  } finally {
    cleanup();
  }
});

test('listRuns lists valid runs sorted by createdAt and ignores invalid dirs', () => {
  const { repo, config, cleanup } = fixture();
  try {
    assert.deepEqual(listRuns(repo), []);
    const root = runsRoot(repo, config);
    fs.mkdirSync(path.join(root, 'junk'), { recursive: true });
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    const a = initRunDir({
      id: 'older',
      goal: 'Older goal',
      repo,
      config,
      branch: 'harness/older',
      now: new Date('2026-12-30T09:00:00.000Z'),
    });
    const b = initRunDir({
      id: 'newer',
      goal: 'Newer goal',
      repo,
      config,
      branch: 'harness/newer',
      now: new Date('2026-12-30T10:00:00.000Z'),
    });
    // Override createdAt to be independent of real-clock saveState writes.
    a.state.createdAt = '2026-12-30T09:00:00.000Z';
    saveState(a.state);
    b.state.createdAt = '2026-12-30T10:00:00.000Z';
    b.state.status = 'completed';
    b.state.plan = PLAN;
    b.state.phaseIndex = 1;
    b.state.round = 2;
    saveState(b.state);
    fs.writeFileSync(path.join(root, 'junk', 'state.json'), '{broken');

    const runs = listRuns(repo);
    assert.equal(runs.length, 2);
    assert.equal(runs[0].id, 'newer');
    assert.equal(runs[0].status, 'completed');
    assert.equal(runs[0].phaseCount, 2);
    assert.equal(runs[0].phaseIndex, 1);
    assert.equal(runs[0].round, 2);
    assert.equal(runs[0].goal, 'Newer goal');
    assert.equal(runs[1].id, 'older');
  } finally {
    cleanup();
  }
});

test('loadState errors are descriptive', () => {
  const dir = makeTempDir('harness-state-bad-');
  try {
    assert.throws(() => loadState(dir), /Run not found/);
    fs.writeFileSync(path.join(dir, 'state.json'), '{nope');
    assert.throws(() => loadState(dir), /Corrupt state\.json/);
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 99 }));
    assert.throws(() => loadState(dir), /Unsupported or corrupt state/);
  } finally {
    removeDir(dir);
  }
});

test('runArtifacts maps artifact paths', () => {
  const dir = path.resolve('some-run');
  const a = runArtifacts(dir);
  assert.equal(a.state, path.join(dir, 'state.json'));
  assert.equal(a.events, path.join(dir, 'events.jsonl'));
  assert.equal(a.finalPlan, path.join(dir, 'plan', 'final', 'plan.json'));
  assert.equal(a.phaseDir(0), path.join(dir, 'phases', 'phase-01'));
  assert.equal(a.roundDir(2, 3), path.join(dir, 'phases', 'phase-03', 'round-03'));
});
