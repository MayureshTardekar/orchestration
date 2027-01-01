import fs from 'node:fs';
import path from 'node:path';
import { newRunId, nowIso, toPosix, writeJsonAtomic } from './util.js';

export class StateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StateError';
  }
}

/** Absolute path of the runs root for a repo/config. */
export function runsRoot(repo, config) {
  const stateDir = config?.stateDir || '.harness/runs';
  return path.resolve(repo, stateDir);
}

/** Validate a run id so it can only ever be a single directory name. */
export function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !runId.trim()) {
    throw new StateError('Run id is required');
  }
  if (runId.includes('/') || runId.includes('\\') || runId.includes('..') || runId.startsWith('.')) {
    throw new StateError(`Invalid run id: ${runId}`);
  }
  return runId;
}

/** Absolute path of a run directory. */
export function runDirFor(repo, config, runId) {
  assertValidRunId(runId);
  return path.join(runsRoot(repo, config), runId);
}

/**
 * Pick a unique run id (appends -2, -3, ... if the directory already exists).
 */
export function uniqueRunId(repo, config, goal, date = new Date()) {
  const root = runsRoot(repo, config);
  const base = newRunId(goal, date);
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(root, id))) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

/** Build the initial phase state array for a plan. */
export function buildPhaseStates(plan) {
  return (plan?.phases || []).map((phase, index) => ({
    index,
    title: phase.title,
    status: 'pending',
    commit: null,
    rounds: [],
  }));
}

/**
 * Create the initial resumable state object (does not touch disk).
 */
export function createInitialState({
  id,
  goal,
  repo,
  runDir,
  config,
  branch,
  baseBranch,
  baseCommit,
  now = new Date(),
}) {
  const ts = nowIso(now);
  return {
    version: 1,
    id,
    goal,
    repo: toPosix(path.resolve(repo)),
    runDir: toPosix(path.resolve(runDir)),
    branch,
    baseBranch: baseBranch || null,
    baseCommit: baseCommit || null,
    config,
    status: 'running',
    stage: 'plan',
    planDraft: null,
    planReview: null,
    planReviews: [],
    planRevisionsLeft: config.limits.maxPlanRevisions,
    planCounter: 1,
    reviewCounter: 0,
    planFeedback: null,
    planFeedbackSource: null,
    plan: null,
    phaseIndex: 0,
    round: 1,
    maxRoundsPerPhase: config.limits.maxRoundsPerPhase,
    feedback: null,
    nextPhaseNotes: '',
    pendingCommit: false,
    currentChecks: null,
    currentAudit: null,
    currentGate: null,
    phases: [],
    error: null,
    createdAt: ts,
    updatedAt: ts,
  };
}

/**
 * Create the run directory on disk with `goal.md`, `state.json` and the first event.
 * @returns {{state: object, runDir: string}}
 */
export function initRunDir({ id, goal, repo, config, branch, baseBranch, baseCommit, now = new Date() }) {
  const runId = assertValidRunId(id);
  const runDir = runDirFor(repo, config, runId);
  if (fs.existsSync(runDir)) {
    throw new StateError(`Run directory already exists: ${runDir}`);
  }
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'goal.md'), `# Goal\n\n${goal}\n`);

  const state = createInitialState({
    id: runId,
    goal,
    repo,
    runDir,
    config,
    branch,
    baseBranch,
    baseCommit,
    now,
  });
  saveState(state);
  appendEvent(runDir, {
    type: 'run_created',
    stage: 'plan',
    phase: null,
    round: null,
    message: `Run created on branch ${branch}`,
    data: { branch, baseBranch: baseBranch || null, baseCommit: baseCommit || null },
  });
  return { state, runDir };
}

/**
 * Atomically persist state.json and refresh `updatedAt`.
 */
export function saveState(state, { touch = true } = {}) {
  if (touch) state.updatedAt = nowIso();
  const dir = path.resolve(state.runDir);
  writeJsonAtomic(path.join(dir, 'state.json'), state);
  return state;
}

function normalizeLoadedState(state, dir) {
  if (!state || typeof state !== 'object' || state.version !== 1) {
    throw new StateError(`Unsupported or corrupt state file in ${dir}`);
  }
  // Keep runDir/repo absolute POSIX paths for the current machine.
  state.runDir = toPosix(path.resolve(dir));
  return state;
}

/** Load state from a run directory (or directly from a state.json path). */
export function loadState(runDirOrFile) {
  let file = runDirOrFile;
  let dir = runDirOrFile;
  if (path.basename(runDirOrFile) !== 'state.json') {
    file = path.join(runDirOrFile, 'state.json');
  } else {
    dir = path.dirname(runDirOrFile);
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new StateError(`Run not found (no state.json at ${file})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StateError(`Corrupt state.json at ${file}: ${err.message}`);
  }
  return normalizeLoadedState(parsed, dir);
}

/** Load a run by id under a repo/config runs root. */
export function loadRun(repo, config, runId) {
  assertValidRunId(runId);
  const dir = runDirFor(repo, config, runId);
  return loadState(dir);
}

/**
 * Append an event line to `<runDir>/events.jsonl`.
 * `event` = { type, stage?, phase?, round?, message?, data? }
 */
export function appendEvent(runDir, event) {
  const dir = path.resolve(runDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
      ts: nowIso(),
      type: event.type || 'event',
      stage: event.stage ?? null,
      phase: event.phase ?? null,
      round: event.round ?? null,
      message: event.message || '',
      ...(event.data !== undefined ? { data: event.data } : {}),
    };
    fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(entry) + '\n');
    return entry;
  } catch {
    return null;
  }
}

/** Read events from `<runDir>/events.jsonl` (tolerates missing/corrupt lines). */
export function readEvents(runDir, { limit = null } = {}) {
  const file = path.join(path.resolve(runDir), 'events.jsonl');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip corrupt line */
    }
  }
  return limit ? events.slice(-limit) : events;
}

/**
 * List runs under `<repo>/<stateDir>`.
 * @returns {Array<{id: string, runDir: string, goal: string, status: string, stage: string,
 *   phaseIndex: number, phaseCount: number, round: number, branch: string,
 *   createdAt: string, updatedAt: string, error: string|null}>}
 */
export function listRuns(repo, stateDir = '.harness/runs') {
  const root = path.resolve(repo, stateDir);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (!fs.existsSync(path.join(dir, 'state.json'))) continue;
    try {
      const s = loadState(dir);
      runs.push({
        id: s.id,
        runDir: dir,
        goal: s.goal,
        status: s.status,
        stage: s.stage,
        phaseIndex: s.phaseIndex ?? 0,
        phaseCount: s.plan?.phases?.length ?? s.phases?.length ?? 0,
        round: s.round ?? 1,
        branch: s.branch,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        error: s.error?.message || null,
      });
    } catch {
      /* ignore directories without valid state */
    }
  }
  runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return runs;
}

/** Convenience path helpers relative to a run dir. */
export function runArtifacts(runDir) {
  const dir = path.resolve(runDir);
  return {
    dir,
    state: path.join(dir, 'state.json'),
    events: path.join(dir, 'events.jsonl'),
    goal: path.join(dir, 'goal.md'),
    summary: path.join(dir, 'summary.md'),
    schemas: path.join(dir, 'schemas'),
    planDir: path.join(dir, 'plan'),
    finalPlan: path.join(dir, 'plan', 'final', 'plan.json'),
    phasesDir: path.join(dir, 'phases'),
    phaseDir: (phaseIndex) => path.join(dir, 'phases', `phase-${String(phaseIndex + 1).padStart(2, '0')}`),
    roundDir: (phaseIndex, round) =>
      path.join(dir, 'phases', `phase-${String(phaseIndex + 1).padStart(2, '0')}`, `round-${String(round).padStart(2, '0')}`),
  };
}
