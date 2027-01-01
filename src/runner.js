import fs from 'node:fs';
import path from 'node:path';
import { post, sharedBrief, handoff, recordCall } from './talk.js';
import { checksSummary, formatCheckFeedback, runChecks } from './checks.js';
import {
  addExclude,
  changesSummary as gitChangesSummary,
  commitAll,
  createBranch,
  currentBranch,
  headCommit,
  matchesBase,
  reviewTree,
  gitRoot,
  repoStatus,
  switchBranch,
} from './git.js';
import { extractJson } from './json.js';
import {
  EXPECTED_FORMATS,
  buildAuditBrief,
  buildGateBrief,
  buildImplementBrief,
  buildPlannerBrief,
  buildPlanReviewBrief,
  buildPlanReviseBrief,
  buildRepairBrief,
  formatReviewFeedback,
} from './prompts.js';
import { callProvider } from './providers/index.js';
import {
  buildSchema,
  validateAudit,
  validateGate,
  validatePlan,
  validatePlanReview,
  writeSchemaFile,
} from './schemas.js';
import {
  appendEvent,
  buildPhaseStates,
  initRunDir,
  loadState,
  runArtifacts,
  saveState,
  uniqueRunId,
} from './state.js';
import { HumanInputError, createUi, printPlanForApproval } from './ui.js';
import {
  ensureDir,
  isNonEmptyString,
  nowIso,
  pad2,
  toPosix,
  writeJsonAtomic,
} from './util.js';

export class RunnerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RunnerError';
  }
}

export class ProviderCallError extends Error {
  constructor(message, { artifactDir = null } = {}) {
    super(message);
    this.name = 'ProviderCallError';
    this.artifactDir = artifactDir;
  }
}

export class StructuredOutputError extends Error {
  constructor(message, { errors = [], rawOutput = '', artifactDir = null } = {}) {
    super(message);
    this.name = 'StructuredOutputError';
    this.errors = errors;
    this.rawOutput = rawOutput;
    this.artifactDir = artifactDir;
  }
}

const PROVIDER_LABELS = {
  opencode: 'OpenCode',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

function describeRole(state, role) {
  const r = state.config.roles[role] || {};
  const base = PROVIDER_LABELS[r.provider] || r.provider || 'unknown';
  const hints = [];
  if (r.agent) hints.push(String(r.agent));
  if (r.model) hints.push(String(r.model));
  return hints.length > 0 ? `${base} (${hints.join(', ')})` : base;
}

/** Default role runner: dispatches to the configured CLI provider adapter. */
export async function defaultRunRole(req) {
  const { state, role, briefPath, stageDir, schemaPath, timeoutMs, write } = req;
  const roleConfig = state.config.roles[role];
  const providerConfig = state.config.providers[roleConfig.provider] || {};
  return callProvider(role, {
    repo: path.resolve(state.repo),
    providerConfig,
    roleConfig,
    briefPath,
    stageDir,
    schemaPath,
    timeoutMs,
    write,
  });
}

/**
 * Preflight + create a new resumable run: verifies git cleanliness, creates a
 * dedicated branch, initializes the run directory and (optionally) loads a
 * pre-approved plan JSON (skipping the planning loop).
 */
export async function createRun({ repo, goal, config, plan = null, now = new Date(), callLimit = 24, instructions = '' }) {
  if (!isNonEmptyString(goal)) throw new RunnerError('Goal must be a non-empty string');
  if (!config || typeof config !== 'object') throw new RunnerError('Config is required');

  const target = path.resolve(repo || process.cwd());
  const root = await gitRoot(target);
  if (!root) {
    throw new RunnerError(
      `Not a git repository: ${target}\n` +
        '`harness run` needs a git repo with at least one commit. Run `git init` and commit your project first.',
    );
  }
  const baseCommit = await headCommit(root);
  if (!baseCommit) {
    throw new RunnerError(
      `Repository ${root} has no commits yet. Make an initial commit before running the harness.`,
    );
  }
  const status = await repoStatus(root);
  if (status.error) throw new RunnerError(`git status failed: ${status.error}`);
  if (!status.clean) {
    const preview = status.entries
      .slice(0, 8)
      .map((e) => `${e.status.trim() || '?'} ${e.path}`)
      .join('\n  ');
    throw new RunnerError(
      `Working tree is not clean (${status.entries.length} changed path${status.entries.length === 1 ? '' : 's'}):\n  ${preview}\n` +
        'Commit or stash your changes before running the harness (or run it on a separate clean clone).',
    );
  }

  let validatedPlan = null;
  if (plan) {
    const v = validatePlan(plan, { maxPhases: config.limits.maxPhases });
    if (!v.ok) throw new RunnerError(`Invalid plan (--plan-file): ${v.errors.join('; ')}`);
    validatedPlan = v.value;
  }

  const baseBranch = await currentBranch(root);
  const excludePattern = `${toPosix(config.stateDir || '.harness/runs').split('/')[0]}/`;
  const excluded = await addExclude(root, excludePattern);
  if (!excluded.ok) throw new RunnerError(excluded.error || 'Could not update .git/info/exclude');

  const id = uniqueRunId(root, config, goal, now);
  const branch = `${config.branchPrefix}${id}`;
  const created = await createBranch(root, branch);
  if (!created.ok) throw new RunnerError(created.error || `Could not create branch ${branch}`);

  let run;
  try {
    run = initRunDir({
      id,
      goal,
      repo: root,
      config,
      branch,
      baseBranch,
      baseCommit,
      now,
    });
  } catch (err) {
    // Best-effort rollback so the repo is left on its original branch.
    await switchBranch(root, baseBranch).catch(() => {});
    throw err;
  }

  const state = run.state;
  state.callLimit = callLimit;
  state.instructions = instructions;
  post(state, 'user', 'team', goal, 'goal');
  if (validatedPlan) {
    state.planDraft = validatedPlan;
    state.plan = validatedPlan;
    state.phases = buildPhaseStates(validatedPlan);
    state.stage = 'implement';
    state.phaseIndex = 0;
    state.round = 1;
    state.pendingCommit = false;
    const artifacts = runArtifacts(state.runDir);
    ensureDir(path.dirname(artifacts.finalPlan));
    writeJsonAtomic(artifacts.finalPlan, validatedPlan);
    saveState(state);
    appendEvent(state.runDir, {
      type: 'plan_loaded',
      stage: 'implement',
      phase: 0,
      round: 1,
      message: `Loaded plan from file: ${validatedPlan.title} (${validatedPlan.phases.length} phase(s))`,
    });
  }
  return state;
}

/**
 * The deterministic state machine (PLAN.md §4). Persists state after every
 * transition and returns the final state object.
 *
 * @param {object} state
 * @param {{runRole?: Function, ui?: object, yes?: boolean}} [options]
 */
export async function runLoop(state, options = {}) {
  const ui = options.ui || createUi({ yes: Boolean(options.yes) });
  const runRole = async req => {
    try { recordCall(state, req.role); }
    catch (err) { throw new ProviderCallError(err.message); }
    const label = describeRole(state, req.role).split(' (')[0];
    ui.info('  [' + state.calls.length + '/' + (state.callLimit || '∞') + '] ' + label + ' · ' + req.role + ' working…');
    try {
      return await (options.runRole || defaultRunRole)(req);
    } finally {
      state.activeRole = null;
    }
  };
  const repo = path.resolve(state.repo);
  const artifacts = runArtifacts(state.runDir);
  const cfg = state.config;
  const maxPhases = cfg.limits.maxPhases;
  const agentTimeoutMs = cfg.limits.agentTimeoutMinutes * 60_000;
  const checkTimeoutMs = cfg.limits.checkTimeoutMinutes * 60_000;

  if (!state.nextPhaseNotes) state.nextPhaseNotes = '';
  if (state.pendingCommit === undefined) state.pendingCommit = false;

  const relToRun = (abs) => toPosix(path.relative(path.resolve(state.runDir), abs));
  const currentPhase = () => state.plan.phases[state.phaseIndex];
  const currentPhaseState = () => state.phases[state.phaseIndex];
  const phaseCount = () => state.plan?.phases?.length || 0;

  const persist = (event) => {
    saveState(state);
    if (event) {
      appendEvent(state.runDir, {
        ...event,
        stage: event.stage !== undefined ? event.stage : state.stage,
        phase: event.phase !== undefined ? event.phase : state.plan ? state.phaseIndex : null,
        round: event.round !== undefined ? event.round : state.plan ? state.round : null,
      });
    }
  };

  const upsertRound = (entry) => {
    const ps = currentPhaseState();
    if (!ps) return;
    if (!Array.isArray(ps.rounds)) ps.rounds = [];
    const i = ps.rounds.findIndex((r) => r.round === entry.round);
    if (i >= 0) ps.rounds[i] = entry;
    else ps.rounds.push(entry);
  };

  const markAwaitingHuman = (message) => {
    state.status = 'awaiting_human';
    state.error = { message, stage: state.stage, artifactDir: null, reason: 'human-gate' };
    persist({ type: 'awaiting_human', message });
    ui.warn(message);
  };

  const blockRun = (message, { artifactDir = null, phaseStatus = null, reason = null } = {}) => {
    state.status = 'blocked';
    if (phaseStatus) {
      const ps = currentPhaseState();
      if (ps) ps.status = phaseStatus;
    }
    state.error = { message, stage: state.stage, artifactDir, reason };
    persist({ type: 'run_blocked', message, data: { artifactDir, reason } });
  };

  /** Call a role that must return structured JSON; validates + 1 repair retry. */
  const callStructuredRole = async ({
    role,
    callDir,
    briefContent,
    schemaName,
    validate,
    expectedFormatKey,
    repairRoleName,
  }) => {
    ensureDir(callDir);
    const briefPath = path.join(callDir, 'brief.md');
    const schema = buildSchema(schemaName, { maxPhases });
    fs.writeFileSync(briefPath, sharedBrief(state, briefContent));
    const schemaPath = writeSchemaFile(artifacts.schemas, schemaName, schema);
    const roleLabel = describeRole(state, role);

    const invoke = async (dir, file) => {
      const res = await runRole({
        state,
        role,
        briefPath: file,
        stageDir: dir,
        schemaPath,
        write: false,
        timeoutMs: agentTimeoutMs,
      });
      const text = typeof res?.text === 'string' ? res.text : '';
      fs.writeFileSync(path.join(dir, 'response.txt'), text);
      if (res && res.json !== null && res.json !== undefined) {
        writeJsonAtomic(path.join(dir, 'native-output.json'), res.json);
      }
      if (!res || !res.ok) {
        throw new ProviderCallError(
          `${roleLabel} call failed (${role}): ${res?.error || 'unknown provider error'}`,
          { artifactDir: relToRun(dir) },
        );
      }
      return { res, text };
    };

    const evaluate = (res, text) => {
      let raw;
      if (res && res.json !== null && res.json !== undefined) {
        raw = res.json;
      } else {
        try {
          raw = extractJson(text);
        } catch (err) {
          return { ok: false, errors: [err.message], rawText: text };
        }
      }
      const checked = validate(raw);
      if (checked.ok) return { ok: true, value: checked.value, raw };
      return { ok: false, errors: checked.errors, raw, rawText: text };
    };

    const first = await invoke(callDir, briefPath);
    const eval1 = evaluate(first.res, first.text);
    if (eval1.ok) {
      handoff(state, role, eval1.value);
      return eval1.value;
    }

    // Repair retry (once), inside the same stage dir.
    fs.writeFileSync(
      path.join(callDir, 'parse-error.txt'),
      `Errors:\n${eval1.errors.join('\n')}\n\nRaw output:\n${first.text || ''}\n`,
    );
    const repairDir = path.join(callDir, 'repair-1');
    ensureDir(repairDir);
    const repairBrief = buildRepairBrief({
      roleName: repairRoleName,
      errorMessage: eval1.errors.join('; '),
      previousOutput: first.text || '',
      expectedFormat: EXPECTED_FORMATS[expectedFormatKey],
    });
    const repairBriefPath = path.join(repairDir, 'brief.md');
    fs.writeFileSync(repairBriefPath, sharedBrief(state, repairBrief));
    const second = await invoke(repairDir, repairBriefPath);
    const eval2 = evaluate(second.res, second.text);
    if (eval2.ok) {
      handoff(state, role, eval2.value);
      return eval2.value;
    }

    fs.writeFileSync(
      path.join(repairDir, 'parse-error.txt'),
      `Errors:\n${eval2.errors.join('\n')}\n\nRaw output:\n${second.text || ''}\n`,
    );
    throw new StructuredOutputError(
      `${roleLabel} (${role}) did not return valid structured output after one repair retry: ${eval2.errors.join('; ')}`,
      { errors: eval2.errors, rawOutput: second.text, artifactDir: relToRun(repairDir) },
    );
  };

  const approvePlan = (source) => {
    const plan = state.planDraft;
    post(state, source === 'human' ? 'user' : 'harness', 'implementer',
      'Plan approved. Writer: ' + cfg.roles.implementer.provider + '.', 'decision');
    state.plan = plan;
    state.phases = buildPhaseStates(plan);
    state.phaseIndex = 0;
    state.round = 1;
    state.feedback = null;
    state.nextPhaseNotes = '';
    state.pendingCommit = false;
    state.currentChecks = null;
    state.currentAudit = null;
    state.currentGate = null;
    state.stage = 'implement';
    state.error = null;
    ensureDir(path.dirname(artifacts.finalPlan));
    writeJsonAtomic(artifacts.finalPlan, plan);
    persist({
      type: 'plan_approved',
      message: `Plan approved (${source}): ${plan.title} (${plan.phases.length} phase(s))`,
      data: { source, phases: plan.phases.length },
    });
    ui.ok(`Plan approved (${plan.phases.length} phase(s))`);
  };

  // ------------------------------------------------------------- stages

  const stagePlan = async () => {
    ui.step('plan', describeRole(state, 'planner'));
    const callDir = path.join(artifacts.planDir, `round-${pad2(Math.max(1, state.planCounter || 1))}`);
    const brief = buildPlannerBrief({ goal: state.goal, maxPhases });
    const plan = await callStructuredRole({
      role: 'planner',
      callDir,
      briefContent: brief,
      schemaName: 'plan',
      validate: (raw) => validatePlan(raw, { maxPhases }),
      expectedFormatKey: 'plan',
      repairRoleName: 'Planner',
    });
    writeJsonAtomic(path.join(callDir, 'plan-draft.json'), plan);
    state.planDraft = plan;
    state.planReview = null;
    state.stage = 'planReview';
    persist({
      type: 'plan_drafted',
      message: `Plan drafted: ${plan.title} (${plan.phases.length} phase(s))`,
      data: { title: plan.title, phases: plan.phases.length, artifactDir: relToRun(callDir) },
    });
    ui.result('plan', `${plan.phases.length} phase(s) — ${plan.title}`);
  };

  const stagePlanReview = async () => {
    ui.step('planReview', describeRole(state, 'planReviewer'));
    const reviewNumber = (state.reviewCounter || 0) + 1;
    const callDir = path.join(artifacts.planDir, `review-${pad2(reviewNumber)}`);
    const brief = buildPlanReviewBrief({ goal: state.goal, plan: state.planDraft, round: reviewNumber });
    const review = await callStructuredRole({
      role: 'planReviewer',
      callDir,
      briefContent: brief,
      schemaName: 'plan-review',
      validate: (raw) => validatePlanReview(raw),
      expectedFormatKey: 'plan-review',
      repairRoleName: 'Plan Reviewer',
    });
    writeJsonAtomic(path.join(callDir, 'plan-review.json'), review);
    state.reviewCounter = reviewNumber;
    state.planReview = review;
    state.planReviews = [...(state.planReviews || []), review];
    const issueCount = (review.issues || []).length;
    if (review.verdict === 'revise' && state.planRevisionsLeft > 0) {
      state.planRevisionsLeft -= 1;
      state.planFeedback = formatReviewFeedback(review);
      state.planFeedbackSource = 'reviewer';
      state.stage = 'planRevise';
      persist({
        type: 'plan_reviewed',
        message: `Plan review: revise (${issueCount} issue(s)); revisions left: ${state.planRevisionsLeft}`,
        data: { verdict: review.verdict, issues: issueCount, revisionsLeft: state.planRevisionsLeft },
      });
      ui.result('planReview', `revise (${issueCount} issue(s)); revising the plan`);
    } else {
      state.stage = 'planGate';
      persist({
        type: 'plan_reviewed',
        message: `Plan review: ${review.verdict} (${issueCount} issue(s))`,
        data: { verdict: review.verdict, issues: issueCount },
      });
      ui.result('planReview', `${review.verdict} (${issueCount} issue(s))`);
    }
  };

  const stagePlanRevise = async () => {
    ui.step('planRevise', describeRole(state, 'planner'));
    const callDir = path.join(artifacts.planDir, `revise-${pad2(Math.max(1, state.planCounter || 1))}`);
    const brief = buildPlanReviseBrief({
      goal: state.goal,
      plan: state.planDraft,
      feedback: state.planFeedback || 'No specific feedback was provided. Improve the plan and address obvious weaknesses.',
      feedbackSource: state.planFeedbackSource || 'reviewer',
      maxPhases,
    });
    const plan = await callStructuredRole({
      role: 'planner',
      callDir,
      briefContent: brief,
      schemaName: 'plan',
      validate: (raw) => validatePlan(raw, { maxPhases }),
      expectedFormatKey: 'plan',
      repairRoleName: 'Planner',
    });
    writeJsonAtomic(path.join(callDir, 'plan-draft.json'), plan);
    state.planDraft = plan;
    state.planCounter = Math.max(1, state.planCounter || 1) + 1;
    state.planFeedback = null;
    state.planFeedbackSource = null;
    state.planReview = null;
    state.stage = 'planReview';
    persist({
      type: 'plan_revised',
      message: `Plan revised: ${plan.title} (${plan.phases.length} phase(s))`,
      data: { title: plan.title, phases: plan.phases.length, artifactDir: relToRun(callDir) },
    });
    ui.result('planRevise', `${plan.phases.length} phase(s) — ${plan.title}`);
  };

  const stagePlanGate = async () => {
    if (cfg.gates.plan === 'auto' || ui.yes) {
      ui.step('planGate', 'auto-approved');
      approvePlan(cfg.gates.plan === 'auto' ? 'auto gate' : '--yes');
      return;
    }
    ui.step('planGate', 'waiting for human approval');
    printPlanForApproval(ui, state.planDraft, state.planReview);
    let approved;
    try {
      approved = await ui.confirm('Approve this plan?', { defaultYes: false });
    } catch (err) {
      if (err instanceof HumanInputError) {
        markAwaitingHuman(err.message);
        return;
      }
      throw err;
    }
    if (approved) {
      approvePlan('human');
      return;
    }
    let feedback;
    try {
      feedback = await ui.askLine('Feedback for the planner (what should change?): ');
    } catch (err) {
      if (err instanceof HumanInputError) {
        markAwaitingHuman(err.message);
        return;
      }
      throw err;
    }
    state.planFeedback =
      feedback || 'Plan rejected by the human reviewer. Please revise the plan so it is ready to execute.';
    state.planFeedbackSource = 'human';
    post(state, 'user', 'planner', state.planFeedback, 'revision');
    state.stage = 'planRevise';
    persist({
      type: 'plan_gate_rejected',
      message: 'Human rejected the plan; revising it',
      data: { feedback: state.planFeedback },
    });
    ui.warn('Plan rejected — asking the planner to revise it');
  };

  const stageImplement = async () => {
    const p = currentPhase();
    const ps = currentPhaseState();
    ps.status = 'implementing';
    const roundDir = artifacts.roundDir(state.phaseIndex, state.round);
    const callDir = path.join(roundDir, 'implement');
    ensureDir(callDir);
    ui.step(
      `phase ${state.phaseIndex + 1}/${phaseCount()} · implement (round ${state.round}/${state.maxRoundsPerPhase})`,
      describeRole(state, 'implementer'),
    );
    const brief = buildImplementBrief({
      goal: state.goal,
      plan: state.plan,
      phaseIndex: state.phaseIndex,
      round: state.round,
      maxRounds: state.maxRoundsPerPhase,
      feedback: state.feedback,
      nextPhaseNotes: state.nextPhaseNotes || '',
      globalChecks: cfg.checks || [],
    });
    const key = state.phaseIndex + '-' + state.round;
    const consultation = state.consultation?.key === key ? state.consultation : null;
    if (consultation && !consultation.answer) {
      const { role, question } = consultation;
      const dir = ensureDir(path.join(callDir, 'consult'));
      const file = path.join(dir, 'brief.md');
      fs.writeFileSync(file, sharedBrief(state,
        'You are the ' + role + '. Read-only consultation. Do not modify files or run checks. Answer the writer directly in a few sentences.\nGoal: ' +
        state.goal + '\nPhase: ' + JSON.stringify(p) + '\nQuestion: ' + question));
      const reply = await runRole({ state, role, briefPath: file, stageDir: dir, write: false, timeoutMs: agentTimeoutMs });
      if (!reply?.ok || !reply.text?.trim()) throw new ProviderCallError(reply?.error || 'No reply to writer', { artifactDir: relToRun(dir) });
      consultation.answer = reply.text.trim().slice(0, 3000);
      post(state, role, 'implementer', consultation.answer, 'answer');
    }
    const canAsk = !consultation && state.callLimit - (state.calls?.length || 0) >= 5;
    const note = consultation ? '\nYour question: ' + consultation.question + '\nReply: ' + consultation.answer +
      '\nNow finish the work. No further questions this attempt.' : canAsk ?
      '\nOnly if blocked before editing, you may instead return one line "ASK @planner: your question" or "ASK @auditor: your question". You get one reply and another turn. Otherwise implement now.' : '';
    const writerDir = consultation ? ensureDir(path.join(callDir, 'follow-up')) : callDir;
    const briefPath = path.join(writerDir, 'brief.md');
    fs.writeFileSync(briefPath, sharedBrief(state, brief + note));
    const res = await runRole({
      state,
      role: 'implementer',
      briefPath,
      stageDir: writerDir,
      schemaPath: null,
      write: true,
      timeoutMs: agentTimeoutMs,
    });
    const text = typeof res?.text === 'string' ? res.text : '';
    fs.writeFileSync(path.join(writerDir, 'response.txt'), text);
    if (!res || !res.ok) {
      throw new ProviderCallError(
        `Implementer (${describeRole(state, 'implementer')}) call failed: ${res?.error || 'unknown provider error'}`,
        { artifactDir: relToRun(callDir) },
      );
    }
    const question = /^ASK @(planner|auditor):\s*(.+)$/i.exec(text.trim());
    if (question) {
      if (!canAsk) throw new ProviderCallError('Writer asked beyond the consultation limit.');
      const role = question[1].toLowerCase();
      state.consultation = { key, role, question: question[2].slice(0, 1500) };
      post(state, 'implementer', role, state.consultation.question, 'question');
      return;
    }
    post(state, 'implementer', 'auditor', text, 'implementation');
    fs.writeFileSync(path.join(callDir, 'summary.txt'), text.trim() + '\n');
    state.feedback = null; // consumed by this implementation attempt
    state.currentChecks = null;
    state.currentAudit = null;
    state.currentGate = null;
    state.pendingCommit = false;
    state.stage = 'checks';
    persist({
      type: 'phase_implemented',
      message: `Implementer finished phase ${state.phaseIndex + 1} round ${state.round}`,
      data: { artifactDir: relToRun(callDir) },
    });
    const firstLine = text.trim().split(/\r?\n/).find((l) => l.trim()) || 'done';
    ui.result('implement', firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine);
  };

  const stageChecks = async () => {
    const p = currentPhase();
    const roundDir = artifacts.roundDir(state.phaseIndex, state.round);
    ensureDir(roundDir);
    const commands = [...(cfg.checks || []), ...(p.checks || [])];
    ui.step('checks', commands.length ? [...new Set(commands)].join(' · ') : 'none configured');
    const beforeChecks = await reviewTree(repo);
    const result = await runChecks(commands, {
      cwd: repo,
      timeoutMs: checkTimeoutMs,
      logFile: path.join(roundDir, 'checks.log'),
    });
    writeJsonAtomic(path.join(roundDir, 'checks.json'), result);
    state.currentChecks = result;
    post(state, 'harness', result.ok ? 'auditor' : 'implementer',
      result.skipped ? 'No checks configured' : checksSummary(result), 'checks', result);
    const relDir = relToRun(roundDir);
    if (!result.ok) {
      state.feedback = { source: 'checks', text: formatCheckFeedback(result), round: state.round };
      upsertRound({
        round: state.round,
        checksOk: false,
        auditVerdict: null,
        gateDecision: null,
        mustFix: [],
        artifactDir: relDir,
        finishedAt: nowIso(),
        source: 'checks',
      });
      if (state.round < state.maxRoundsPerPhase) {
        state.round += 1;
        state.stage = 'implement';
        persist({
          type: 'checks_failed',
          message: `Checks FAILED — ${checksSummary(result)}; starting round ${state.round}`,
          data: { artifactDir: relDir },
        });
        ui.warn(`Checks FAILED — ${checksSummary(result)}; retrying (round ${state.round}/${state.maxRoundsPerPhase})`);
      } else {
        state.stage = 'checks';
        blockRun(`Checks failed after ${state.round} round(s) in phase ${state.phaseIndex + 1}`, {
          artifactDir: relDir,
          phaseStatus: 'blocked',
          reason: 'checks',
        });
        ui.error(`Checks FAILED — ${checksSummary(result)}; no rounds left (blocked)`);
      }
      return;
    }
    const snapshot = await reviewTree(repo);
    if (beforeChecks.tree !== snapshot.tree) {
      blockRun('Files changed during checks. Inspect the changes and resume to run the checks again.', { reason: 'stale-review' });
      return;
    }
    state.checkedTree = snapshot.tree;
    state.currentGate = null;
    state.currentAudit = null;
    state.stage = 'audit';
    persist({
      type: 'checks_passed',
      message: `Checks PASSED — ${checksSummary(result)}`,
      data: { artifactDir: relDir },
    });
    ui.result('checks', checksSummary(result));
  };

  const stageAudit = async () => {
    const p = currentPhase();
    const roundDir = artifacts.roundDir(state.phaseIndex, state.round);
    const callDir = path.join(roundDir, 'audit');
    ensureDir(callDir);
    ui.step(
      `phase ${state.phaseIndex + 1}/${phaseCount()} · audit (round ${state.round}/${state.maxRoundsPerPhase})`,
      describeRole(state, 'auditor'),
    );
    const changes = await gitChangesSummary(repo);
    fs.writeFileSync(path.join(callDir, 'changes.txt'), changes + '\n');
    const brief = buildAuditBrief({
      goal: state.goal,
      plan: state.plan,
      phaseIndex: state.phaseIndex,
      round: state.round,
      maxRounds: state.maxRoundsPerPhase,
      checksResult: state.currentChecks,
      changesSummary: changes,
      priorFeedback: null,
    });
    const audit = await callStructuredRole({
      role: 'auditor',
      callDir,
      briefContent: brief,
      schemaName: 'audit',
      validate: (raw) => validateAudit(raw, { acceptance: p.acceptance }),
      expectedFormatKey: 'audit',
      repairRoleName: 'Auditor',
    });
    writeJsonAtomic(path.join(callDir, 'audit.json'), audit);
    state.currentAudit = audit;
    state.stage = 'gate';
    const mustFixCount = (audit.issues || []).filter((i) => i.must_fix).length;
    persist({
      type: 'audit_completed',
      message: `Audit: ${audit.verdict} (${mustFixCount} must-fix)`,
      data: { verdict: audit.verdict, mustFixCount, artifactDir: relToRun(callDir) },
    });
    ui.result('audit', `${audit.verdict} (${mustFixCount} must-fix)`);
  };

  const auditMustFixItems = () => {
    const audit = state.currentAudit;
    return ((audit && audit.issues) || [])
      .filter((issue) => issue.must_fix)
      .map((issue) => {
        const where = issue.file ? ` (${issue.file})` : '';
        return `[${issue.severity}] ${issue.title}${where}: ${issue.detail}`;
      });
  };

  const applyGateRejection = ({ source, mustFix, roundDir, audit }) => {
    const n = state.phaseIndex + 1;
    const items = (mustFix || []).map((s) => String(s).trim()).filter(Boolean);
    const finalItems = items.length > 0 ? items : ['The gate rejected this phase without details; re-check the acceptance criteria.'];
    const header =
      source === 'human'
        ? 'The human reviewer declined to commit this phase. Address the feedback below:'
        : 'The gate rejected this phase. Fix every item below:';
    state.feedback = {
      source,
      text: [header, ...finalItems.map((item, i) => `${i + 1}. ${item}`)].join('\n'),
      round: state.round,
    };
    upsertRound({
      round: state.round,
      checksOk: true,
      auditVerdict: audit?.verdict || null,
      gateDecision: 'reject',
      mustFix: finalItems,
      artifactDir: relToRun(roundDir),
      finishedAt: nowIso(),
      source,
    });
    if (state.round < state.maxRoundsPerPhase) {
      state.round += 1;
      state.stage = 'implement';
      state.pendingCommit = false;
      persist({
        type: source === 'human' ? 'commit_gate_rejected' : 'gate_rejected',
        message: `Phase ${n} rejected by ${source === 'human' ? 'human commit gate' : 'gate'} (${finalItems.length} must-fix); starting round ${state.round}`,
        data: { mustFix: finalItems, artifactDir: relToRun(roundDir) },
      });
      ui.warn(
        `${source === 'human' ? 'Human commit gate' : 'Gate'} rejected — retrying (round ${state.round}/${state.maxRoundsPerPhase})`,
      );
    } else {
      state.stage = 'gate';
      state.pendingCommit = false;
      blockRun(
        `Phase ${n} rejected by ${source === 'human' ? 'the human commit gate' : 'the gate'} after ${state.round} round(s)`,
        { artifactDir: relToRun(roundDir), phaseStatus: 'blocked', reason: 'gate' },
      );
      ui.error('Rejected — no rounds left (blocked)');
    }
  };

  const stageGate = async () => {
    const p = currentPhase();
    const roundDir = artifacts.roundDir(state.phaseIndex, state.round);
    const callDir = path.join(roundDir, 'gate');
    ensureDir(callDir);
    const audit = state.currentAudit;
    const auditMustFix = auditMustFixItems();
    const changes = await gitChangesSummary(repo);
    fs.writeFileSync(path.join(callDir, 'changes.txt'), changes + '\n');

    let gate = state.currentGate;
    // If the gate already approved this round and we were interrupted (human
    // commit gate, waiting for human, or a failed commit), do not call the
    // gate provider again — finish the commit step.
    const resumingApprovedGate = Boolean(
      gate && gate.decision === 'approve' && state.currentAudit && state.currentChecks && !state.feedback,
    );
    if (resumingApprovedGate) {
      state.pendingCommit = Boolean(cfg.gates.commit === 'human' && !ui.yes);
    }

    if (!resumingApprovedGate) {
      ui.step(
        `phase ${state.phaseIndex + 1}/${phaseCount()} · gate (round ${state.round}/${state.maxRoundsPerPhase})`,
        describeRole(state, 'gate'),
      );
      const brief = buildGateBrief({
        goal: state.goal,
        plan: state.plan,
        phaseIndex: state.phaseIndex,
        round: state.round,
        maxRounds: state.maxRoundsPerPhase,
        checksResult: state.currentChecks,
        audit,
        changesSummary: changes,
        priorFeedback: null,
      });
      gate = await callStructuredRole({
        role: 'gate',
        callDir,
        briefContent: brief,
        schemaName: 'gate',
        validate: (raw) =>
          validateGate(raw, {
            auditMustFix,
            auditVerdict: audit?.verdict || null,
          }),
        expectedFormatKey: 'gate',
        repairRoleName: 'Gate',
      });
      writeJsonAtomic(path.join(callDir, 'gate.json'), gate);
      state.currentGate = gate;
      state.pendingCommit = Boolean(
        gate.decision === 'approve' && cfg.gates.commit === 'human' && !ui.yes,
      );
      persist({
        type: 'gate_decided',
        message: `Gate: ${gate.decision}${gate.decision === 'reject' ? ` (${gate.must_fix.length} must-fix)` : ''}`,
        data: { decision: gate.decision, mustFix: gate.must_fix, artifactDir: relToRun(callDir) },
      });
      ui.result(
        'gate',
        gate.decision === 'reject'
          ? `reject (${gate.must_fix.length} must-fix)`
          : 'approve',
      );
    }

    if (gate.decision === 'reject') {
      applyGateRejection({ source: 'gate', mustFix: gate.must_fix, roundDir, audit });
      return;
    }

    // Gate approved — optional human commit gate.
    if (state.pendingCommit) {
      ui.info(`Ready to commit phase ${state.phaseIndex + 1}: ${p.title}`);
      let proceed;
      try {
        proceed = await ui.confirm('Commit this phase?', { defaultYes: false });
      } catch (err) {
        if (err instanceof HumanInputError) {
          markAwaitingHuman(err.message);
          return;
        }
        throw err;
      }
      if (!proceed) {
        let feedback;
        try {
          feedback = await ui.askLine('Commit declined. Feedback for the implementer: ');
        } catch (err) {
          if (err instanceof HumanInputError) {
            markAwaitingHuman(err.message);
            return;
          }
          throw err;
        }
        state.pendingCommit = false;
        post(state, 'user', 'implementer', feedback || 'Please revise this phase.', 'revision');
        applyGateRejection({
          source: 'human',
          mustFix: [feedback || 'Human reviewer declined to commit this phase without additional details.'],
          roundDir,
          audit,
        });
        return;
      }
      state.pendingCommit = false;
    }

    // Commit the approved phase.
    const status = await repoStatus(repo);
    if (status.error) {
      blockRun(`git status failed: ${status.error}`, {
        artifactDir: relToRun(roundDir),
        reason: 'commit-failed',
      });
      ui.error(`Could not inspect repository status: ${status.error}`);
      return;
    }
    if (status.clean) {
      blockRun(
        `Phase ${state.phaseIndex + 1} was approved by the gate but there are no changes to commit in the working tree`,
        { artifactDir: relToRun(roundDir), reason: 'no-changes' },
      );
      ui.error('Gate approved the phase but there are no changes to commit');
      return;
    }
    const title = String(p.title).replace(/\s+/g, ' ').trim();
    const message = `harness(${state.id}): phase ${state.phaseIndex + 1} - ${title}`;
    if (!state.checkedTree || state.checkedTree !== (await reviewTree(repo)).tree) {
      state.stage = 'checks';
      state.currentGate = state.currentAudit = state.currentChecks = null;
      state.pendingCommit = false;
      blockRun('Files changed since checks. Resume to run checks and review again.', { reason: 'stale-review' });
      return;
    }
    const commit = await commitAll(repo, message, { ...expectedBase(), tree: state.checkedTree });
    if (!commit.ok) {
      blockRun(commit.error || 'git commit failed', {
        artifactDir: relToRun(roundDir),
        reason: 'commit-failed',
      });
      ui.error(commit.error || 'git commit failed');
      return;
    }

    const completedIndex = state.phaseIndex;
    const completedNumber = completedIndex + 1;
    const completedRound = state.round;
    const completedCount = phaseCount();
    const ps = currentPhaseState();
    ps.status = 'approved';
    ps.commit = commit.commit;
    post(state, 'harness', 'team', 'Committed ' + commit.commit.slice(0, 8) + ' · ' + p.title, 'commit');
    upsertRound({
      round: completedRound,
      checksOk: true,
      auditVerdict: audit?.verdict || null,
      gateDecision: 'approve',
      mustFix: [],
      artifactDir: relToRun(roundDir),
      finishedAt: nowIso(),
      commit: commit.commit,
    });
    state.feedback = null;
    state.nextPhaseNotes = gate.next_phase_notes || '';
    state.pendingCommit = false;
    state.currentChecks = null;
    state.currentAudit = null;
    state.currentGate = null;
    const isLast = completedNumber >= completedCount;
    if (isLast) {
      state.stage = 'finalize';
    } else {
      state.phaseIndex = completedIndex + 1;
      state.round = 1;
      state.stage = 'implement';
    }
    persist({
      type: 'phase_committed',
      phase: completedIndex,
      round: completedRound,
      message: `Phase ${completedNumber} committed: ${String(commit.commit).slice(0, 8)}${isLast ? ' (last phase)' : ''}`,
      data: { commit: commit.commit, artifactDir: relToRun(roundDir), next: state.stage },
    });
    ui.ok(`Phase ${completedNumber}/${completedCount} committed (${String(commit.commit).slice(0, 8)})`);
  };

  const stageFinalize = async () => {
    state.status = 'completed';
    state.stage = 'finalize';
    state.error = null;
    state.pendingCommit = false;
    const summary = renderSummary(state);
    ensureDir(path.dirname(artifacts.summary));
    fs.writeFileSync(artifacts.summary, summary + '\n');
    persist({
      type: 'run_completed',
      message: `Run completed: ${phaseCount()} phase(s) committed on ${state.branch}`,
    });
    ui.ok(`Completed — ${phaseCount()} phase(s) committed on branch ${state.branch}`);
    ui.info(`  summary: ${artifacts.summary}`);
  };

  // ----------------------------------------------------------- main loop

  const stages = {
    plan: stagePlan,
    planReview: stagePlanReview,
    planRevise: stagePlanRevise,
    planGate: stagePlanGate,
    implement: stageImplement,
    checks: stageChecks,
    audit: stageAudit,
    gate: stageGate,
    finalize: stageFinalize,
  };

  const expectedBase = () => ({
    branch: state.branch,
    head: state.phases.filter(p => p.commit).at(-1)?.commit || state.baseCommit,
  });
  try {
    while (state.status === 'running') {
      if (['implement', 'checks', 'gate'].includes(state.stage) && !(await matchesBase(repo, expectedBase()))) {
        blockRun('Branch or HEAD changed. Return to the saved run branch and commit before resuming.', { reason: 'branch' });
        break;
      }
      const handler = stages[state.stage];
      if (!handler) throw new RunnerError(`Unknown stage: ${state.stage}`);
      const count = state.messages?.length || 0;
      await handler();
      for (const message of (state.messages || []).slice(count)) {
        if (['checks', 'commit', 'decision', 'revision'].includes(message.kind)) continue;
        const sender = PROVIDER_LABELS[message.provider] || message.from;
        const recipient = PROVIDER_LABELS[cfg.roles[message.to]?.provider] || message.to;
        ui.info('  ' + sender + ' → ' + recipient + '  ' + message.text.slice(0, 600));
      }
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    const artifactDir = err && err.artifactDir ? err.artifactDir : null;
    if (err instanceof HumanInputError) {
      markAwaitingHuman(message);
    } else if (err instanceof ProviderCallError || err instanceof StructuredOutputError) {
      state.status = 'blocked';
      state.error = {
        message,
        stage: state.stage,
        artifactDir,
        ...(err instanceof StructuredOutputError ? { errors: err.errors } : {}),
      };
      persist({ type: 'run_blocked', message, data: { artifactDir } });
      ui.error(`Blocked: ${message}`);
    } else {
      state.status = 'failed';
      state.error = { message, stage: state.stage, artifactDir, stack: err?.stack || null };
      persist({ type: 'run_failed', message });
      ui.error(`Failed: ${message}`);
    }
  }

  return state;
}

/**
 * Resume a saved run (PLAN.md §9). `--extra-rounds N` adds N rounds to the
 * phase round budget before re-entering the implement stage with the saved
 * feedback.
 */
export async function resumeRun(stateOrPath, options = {}) {
  const state = typeof stateOrPath === 'string' ? loadState(stateOrPath) : stateOrPath;
  const ui = options.ui || createUi({ yes: Boolean(options.yes) });
  const extraRounds = Number.isFinite(options.extraRounds) ? Math.max(0, Math.trunc(options.extraRounds)) : 0;

  if (state.status === 'completed') {
    ui.info(`Run ${state.id} is already completed.`);
    return state;
  }

  // Verify the repository is still on the run's branch before doing anything.
  if (!options.skipBranchCheck) {
    const branch = await currentBranch(path.resolve(state.repo));
    if (branch !== state.branch) {
      throw new RunnerError(
        `Repository is on branch "${branch || 'unknown'}" but run ${state.id} expects "${state.branch}". ` +
          `Switch back with: git -C "${state.repo}" switch ${state.branch}`,
      );
    }
  }

  if (Number.isSafeInteger(options.extraCalls) && options.extraCalls > 0) {
    state.callLimit = (state.callLimit ?? state.calls?.length ?? 0) + options.extraCalls;
  }
  if (state.status === 'awaiting_human') {
    state.status = 'running';
    state.error = null;
  } else if (state.status === 'blocked' || state.status === 'failed') {
    if (extraRounds > 0) state.maxRoundsPerPhase += extraRounds;
    const exhausted =
      state.feedback && (state.stage === 'checks' || state.stage === 'gate') && state.round >= state.maxRoundsPerPhase;
    if (exhausted) {
      const message = `No rounds left for phase ${state.phaseIndex + 1} (round ${state.round} of ${state.maxRoundsPerPhase}). Resume with --extra-rounds N (for example --extra-rounds 2).`;
      state.status = 'blocked';
      state.error = { ...(state.error || {}), message, stage: state.stage, reason: state.error?.reason || 'rounds' };
      saveState(state);
      appendEvent(state.runDir, {
        type: 'resume_refused',
        stage: state.stage,
        phase: state.phaseIndex,
        round: state.round,
        message,
      });
      ui.error(message);
      return state;
    }
    state.status = 'running';
    state.error = null;
    if (state.feedback && (state.stage === 'checks' || state.stage === 'gate')) {
      state.round += 1;
      state.stage = 'implement';
    }
  } else {
    throw new RunnerError(`Run ${state.id} has status ${state.status} and cannot be resumed`);
  }

  saveState(state);
  appendEvent(state.runDir, {
    type: 'run_resumed',
    stage: state.stage,
    phase: state.plan ? state.phaseIndex : null,
    round: state.plan ? state.round : null,
    message: `Resumed at stage ${state.stage}${state.plan ? ` (phase ${state.phaseIndex + 1}, round ${state.round}/${state.maxRoundsPerPhase})` : ''}${extraRounds > 0 ? `; +${extraRounds} extra round(s)` : ''}`,
  });
  ui.step('resume', `run ${state.id} at stage ${state.stage}`);
  return runLoop(state, { ...options, ui });
}

/** Render `summary.md` content for a run. */
export function renderSummary(state) {
  const plan = state.plan;
  const lines = [];
  lines.push('# Harness run summary', '');
  lines.push(`- **Run:** \`${state.id}\``);
  lines.push(`- **Goal:** ${state.goal}`);
  lines.push(`- **Status:** ${state.status}`);
  if (plan) lines.push(`- **Plan:** ${plan.title} — ${plan.summary}`);
  lines.push(
    `- **Branch:** \`${state.branch}\` (from \`${state.baseBranch || '?'}\` @ \`${String(state.baseCommit || '').slice(0, 10)}\`)`,
  );
  lines.push(`- **Repo:** \`${state.repo}\``);
  lines.push(`- **Created:** ${state.createdAt}`);
  lines.push('');

  if (state.phases && state.phases.length > 0) {
    lines.push('## Phases', '');
    lines.push('| # | Phase | Status | Rounds | Commit |');
    lines.push('|---|-------|--------|--------|--------|');
    for (const ps of state.phases) {
      const title = String(ps.title || '').replace(/\|/g, '\\|');
      lines.push(
        `| ${ps.index + 1} | ${title} | ${ps.status} | ${(ps.rounds || []).length} | ${ps.commit ? `\`${ps.commit.slice(0, 10)}\`` : '—'} |`,
      );
    }
    lines.push('');
    for (const ps of state.phases) {
      lines.push(`### Phase ${ps.index + 1}: ${ps.title} — ${ps.status}`, '');
      if (ps.commit) lines.push(`- Commit: \`${ps.commit}\``);
      if ((ps.rounds || []).length === 0) lines.push('- No completed rounds recorded.');
      for (const r of ps.rounds || []) {
        const parts = [
          `checks ${r.checksOk ? 'PASS' : 'FAIL'}`,
          `audit ${r.auditVerdict || 'not run'}`,
          `gate ${r.gateDecision || 'not run'}`,
        ];
        let line = `- Round ${r.round}: ${parts.join(' · ')}`;
        if (r.commit) line += ` · commit \`${String(r.commit).slice(0, 10)}\``;
        if (r.mustFix && r.mustFix.length > 0) line += ` · must-fix: ${r.mustFix.join('; ')}`;
        line += ` · artifacts: \`${r.artifactDir}\``;
        lines.push(line);
      }
      lines.push('');
    }
  }

  if (state.plan?.phases && state.status !== 'completed') {
    const current = state.plan.phases[state.phaseIndex];
    if (current) {
      lines.push('## In progress', '');
      lines.push(`- Current phase: ${state.phaseIndex + 1} — ${current.title}`);
      lines.push(`- Current round: ${state.round} of ${state.maxRoundsPerPhase}`);
      lines.push(`- Current stage: ${state.stage}`);
      lines.push('');
    }
  }

  if (state.error) {
    lines.push(`## ${state.status === 'blocked' ? 'Blocked' : state.status === 'awaiting_human' ? 'Waiting for human' : 'Error'}`, '');
    lines.push(String(state.error.message || '').trim());
    if (state.error.stage) lines.push('', `- Stage: ${state.error.stage}`);
    if (state.error.artifactDir) lines.push(`- Artifacts: \`${state.error.artifactDir}\``);
    const extra = state.status === 'blocked' && state.feedback ? ' --extra-rounds 2' : '';
    lines.push('', `Resume with: \`harness resume ${state.id} --repo "${state.repo}"${extra}\``);
    lines.push('');
  }

  lines.push(`Run artifacts: \`${state.runDir}\``);
  return lines.join('\n');
}
