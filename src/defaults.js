/**
 * Built-in defaults. Keep in sync with PLAN.md §6 and
 * harness.config.example.json.
 */

export const PROVIDERS = ['opencode', 'codex', 'antigravity'];

export const ROLE_NAMES = ['planner', 'planReviewer', 'implementer', 'auditor', 'gate'];

/** Free OpenCode model verified during discovery (2026-12-30). */
export const FREE_OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free';

export const ANTIGRAVITY_MODES = ['auto', 'accept-edits', 'plan'];

export const GATE_MODES = ['human', 'auto'];

export const DEFAULT_CONFIG = {
  roles: {
    planner: { provider: 'opencode', agent: 'plan', model: FREE_OPENCODE_MODEL },
    planReviewer: { provider: 'codex', model: null },
    implementer: { provider: 'antigravity', model: null },
    auditor: { provider: 'codex', model: null },
    gate: { provider: 'opencode', agent: 'plan', model: FREE_OPENCODE_MODEL },
  },
  providers: {
    opencode: { command: 'opencode', extraArgs: [] },
    codex: { command: 'codex', extraArgs: [] },
    antigravity: { command: 'agy', mode: 'auto', skipPermissions: false, extraArgs: [] },
  },
  checks: [],
  limits: {
    maxPhases: 6,
    maxRoundsPerPhase: 3,
    maxPlanRevisions: 2,
    agentTimeoutMinutes: 30,
    checkTimeoutMinutes: 15,
  },
  gates: {
    plan: 'human',
    commit: 'auto',
  },
  stateDir: '.harness/runs',
  branchPrefix: 'harness/',
};
