import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatChecksForBrief } from './checks.js';
import { truncateHead } from './util.js';

const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts');

export class PromptError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PromptError';
  }
}

/** Load a raw prompt template from `prompts/<name>.md`. */
export function loadPrompt(name) {
  if (!/^[a-z][a-z0-9-]*$/.test(String(name))) {
    throw new PromptError(`Invalid prompt name: ${name}`);
  }
  const file = path.join(PROMPTS_DIR, `${name}.md`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw new PromptError(`Prompt template not found: ${file}`);
  }
}

/**
 * Render `{{key}}` placeholders in a prompt template.
 * Throws PromptError if the template references a variable that was not given.
 */
export function renderPrompt(name, vars = {}) {
  const template = loadPrompt(name);
  const missing = new Set();
  const rendered = template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) => {
    if (!(key in vars) || vars[key] === undefined || vars[key] === null) {
      missing.add(key);
      return match;
    }
    return String(vars[key]);
  });
  if (missing.size > 0) {
    throw new PromptError(
      `Prompt "${name}" is missing value(s) for: ${[...missing].map((k) => `{{${k}}}`).join(', ')}`,
    );
  }
  return rendered;
}

function bullets(items, emptyText = '(none)') {
  const list = (items || []).map((item) => String(item).trim()).filter(Boolean);
  if (list.length === 0) return emptyText;
  return list.map((item) => `- ${item}`).join('\n');
}

function numbered(items, emptyText = '(none)') {
  const list = (items || []).map((item) => String(item).trim()).filter(Boolean);
  if (list.length === 0) return emptyText;
  return list.map((item, i) => `${i + 1}. ${item}`).join('\n');
}

/** Format plan-review issues into actionable feedback text. */
export function formatReviewFeedback(review) {
  if (!review) return '';
  const lines = [];
  if (review.summary) lines.push(`Reviewer summary: ${review.summary}`);
  const issues = Array.isArray(review.issues) ? review.issues : [];
  if (issues.length > 0) {
    lines.push('');
    lines.push('Issues to fix:');
    issues.forEach((issue, i) => {
      const phase = issue.phase ? `phase ${issue.phase}` : 'plan';
      lines.push(
        `${i + 1}. [${issue.severity || 'medium'}] (${phase}) ${issue.issue}` +
          (issue.suggestion ? ` — Suggestion: ${issue.suggestion}` : ''),
      );
    });
  }
  return lines.join('\n');
}

/** Format any feedback object/string into text for implementer/gate briefs. */
export function formatFeedback(feedback, { firstAttemptText = 'None — this is the first attempt for this phase.' } = {}) {
  if (!feedback) return firstAttemptText;
  if (typeof feedback === 'string') return feedback.trim() || firstAttemptText;
  const sourceLabel = {
    checks: 'harness checks',
    audit: 'the auditor',
    gate: 'the gate',
    human: 'the human reviewer',
    reviewer: 'the plan reviewer',
  }[feedback.source] || feedback.source || 'the previous round';
  const header = feedback.round
    ? `The previous attempt (round ${feedback.round}) was rejected by ${sourceLabel}:`
    : `Feedback from ${sourceLabel}:`;
  const body = String(feedback.text || '').trim();
  return body ? `${header}\n\n${body}` : header;
}

function formatPlanOverview(plan, currentIndex) {
  const phases = plan?.phases || [];
  return phases
    .map((phase, i) => {
      let note = '';
      if (i < currentIndex) note = ' — already implemented in an earlier phase';
      else if (i === currentIndex) note = ' — CURRENT PHASE';
      else note = ' — future phase: do NOT implement now';
      return `${i + 1}. ${phase.title}${note}`;
    })
    .join('\n');
}

function priorFeedbackBlock(text) {
  if (!text) return '';
  return `## Prior round feedback (context — do not repeat these mistakes)\n\n${String(text).trim()}`;
}

// ------------------------------------------------------------------ builders

export function buildPlannerBrief({ goal, maxPhases }) {
  return renderPrompt('planner', {
    goal: String(goal).trim(),
    max_phases: String(maxPhases),
  });
}

export function buildPlanReviewBrief({ goal, plan, round = 1 }) {
  return renderPrompt('plan-review', {
    goal: String(goal).trim(),
    plan_json: JSON.stringify(plan, null, 2),
    round: String(round),
  });
}

export function buildPlanReviseBrief({ goal, plan, feedback, feedbackSource, maxPhases }) {
  return renderPrompt('plan-revise', {
    goal: String(goal).trim(),
    previous_plan_json: JSON.stringify(plan, null, 2),
    feedback: String(feedback).trim(),
    feedback_source: feedbackSource || 'reviewer',
    max_phases: String(maxPhases),
  });
}

export function buildImplementBrief({
  goal,
  plan,
  phaseIndex,
  round = 1,
  maxRounds,
  feedback = null,
  nextPhaseNotes = '',
  globalChecks = [],
}) {
  const phase = plan.phases[phaseIndex];
  if (!phase) throw new PromptError(`No phase at index ${phaseIndex}`);
  const notes = nextPhaseNotes
    ? `### Notes carried from the previous gate\n\n${String(nextPhaseNotes).trim()}`
    : '';
  return renderPrompt('implement', {
    goal: String(goal).trim(),
    phase_number: String(phaseIndex + 1),
    phase_count: String(plan.phases.length),
    phase_title: phase.title,
    phase_description: String(phase.description).trim(),
    acceptance_list: numbered(phase.acceptance),
    global_checks: bullets(globalChecks, '(none configured)'),
    phase_checks: bullets(phase.checks, '(none configured for this phase)'),
    feedback: formatFeedback(feedback),
    plan_overview: formatPlanOverview(plan, phaseIndex),
    next_phase_notes: notes,
    round: String(round),
    max_rounds: String(maxRounds),
  });
}

export function buildAuditBrief({
  goal,
  plan,
  phaseIndex,
  round = 1,
  maxRounds,
  checksResult,
  changesSummary,
  priorFeedback = null,
}) {
  const phase = plan.phases[phaseIndex];
  if (!phase) throw new PromptError(`No phase at index ${phaseIndex}`);
  return renderPrompt('audit', {
    goal: String(goal).trim(),
    phase_number: String(phaseIndex + 1),
    phase_count: String(plan.phases.length),
    phase_title: phase.title,
    phase_description: String(phase.description).trim(),
    acceptance_list: numbered(phase.acceptance),
    checks_report: formatChecksForBrief(checksResult),
    changes_summary: String(changesSummary || '').trim() || '(no uncommitted changes detected)',
    previous_feedback: priorFeedbackBlock(formatFeedback(priorFeedback, { firstAttemptText: '' })),
    round: String(round),
    max_rounds: String(maxRounds),
  });
}

export function buildGateBrief({
  goal,
  plan,
  phaseIndex,
  round = 1,
  maxRounds,
  checksResult,
  audit,
  changesSummary,
  priorFeedback = null,
}) {
  const phase = plan.phases[phaseIndex];
  if (!phase) throw new PromptError(`No phase at index ${phaseIndex}`);
  return renderPrompt('gate', {
    goal: String(goal).trim(),
    phase_number: String(phaseIndex + 1),
    phase_count: String(plan.phases.length),
    phase_title: phase.title,
    acceptance_list: numbered(phase.acceptance),
    checks_report: formatChecksForBrief(checksResult),
    audit_json: JSON.stringify(audit, null, 2),
    changes_summary: String(changesSummary || '').trim() || '(no uncommitted changes detected)',
    previous_feedback: priorFeedbackBlock(formatFeedback(priorFeedback, { firstAttemptText: '' })),
    round: String(round),
    max_rounds: String(maxRounds),
  });
}

export const EXPECTED_FORMATS = {
  plan: `{
  "title": "string",
  "summary": "string",
  "phases": [
    { "title": "string", "description": "string", "acceptance": ["string"], "checks": ["string"] }
  ]
}`,
  'plan-review': `{
  "verdict": "approve" | "revise",
  "summary": "string",
  "issues": [ { "severity": "high" | "medium" | "low", "phase": number | null, "issue": "string", "suggestion": "string" } ]
}`,
  audit: `{
  "verdict": "approve" | "reject",
  "summary": "string",
  "criteria": [ { "criterion": "string", "met": true | false, "evidence": "string" } ],
  "issues": [ { "severity": "high" | "medium" | "low", "title": "string", "file": "string" | null, "detail": "string", "must_fix": true | false } ]
}`,
  gate: `{
  "decision": "approve" | "reject",
  "summary": "string",
  "must_fix": ["string"],
  "next_phase_notes": "string"
}`,
};

export function buildRepairBrief({ roleName, errorMessage, previousOutput, expectedFormat }) {
  return renderPrompt('repair', {
    role_name: roleName || 'agent',
    error_message: String(errorMessage || 'invalid output').trim(),
    expected_format: expectedFormat || '(see original task brief)',
    previous_output: truncateHead(String(previousOutput || ''), 12000),
  });
}
