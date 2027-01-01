import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, isNonEmptyString, isPlainObject } from './util.js';

/**
 * JSON Schema definitions (for native enforcement via Codex `--output-schema`
 * and Antigravity `--json-schema`) plus hand-written validators/normalizers.
 * See PLAN.md §8.
 */

const SEVERITIES = ['high', 'medium', 'low'];

export function planSchema(maxPhases = 6) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'summary', 'phases'],
    properties: {
      title: { type: 'string' },
      summary: { type: 'string' },
      phases: {
        type: 'array',
        minItems: 1,
        maxItems: maxPhases,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'description', 'acceptance', 'checks'],
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            acceptance: {
              type: 'array',
              minItems: 1,
              items: { type: 'string' },
            },
            checks: {
              type: 'array',
              items: { type: 'string' },
            },
          },
        },
      },
    },
  };
}

export function planReviewSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'summary', 'issues'],
    properties: {
      verdict: { type: 'string', enum: ['approve', 'revise'] },
      summary: { type: 'string' },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['severity', 'phase', 'issue', 'suggestion'],
          properties: {
            severity: { type: 'string', enum: SEVERITIES },
            phase: { type: ['integer', 'null'] },
            issue: { type: 'string' },
            suggestion: { type: 'string' },
          },
        },
      },
    },
  };
}

export function auditSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'summary', 'criteria', 'issues'],
    properties: {
      verdict: { type: 'string', enum: ['approve', 'reject'] },
      summary: { type: 'string' },
      criteria: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['criterion', 'met', 'evidence'],
          properties: {
            criterion: { type: 'string' },
            met: { type: 'boolean' },
            evidence: { type: 'string' },
          },
        },
      },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['severity', 'title', 'file', 'detail', 'must_fix'],
          properties: {
            severity: { type: 'string', enum: SEVERITIES },
            title: { type: 'string' },
            file: { type: ['string', 'null'] },
            detail: { type: 'string' },
            must_fix: { type: 'boolean' },
          },
        },
      },
    },
  };
}

export function gateSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['decision', 'summary', 'must_fix', 'next_phase_notes'],
    properties: {
      decision: { type: 'string', enum: ['approve', 'reject'] },
      summary: { type: 'string' },
      must_fix: { type: 'array', items: { type: 'string' } },
      next_phase_notes: { type: 'string' },
    },
  };
}

/** Schema name → JSON Schema object. `name` is the file base name. */
export function buildSchema(name, options = {}) {
  switch (name) {
    case 'plan':
      return planSchema(options.maxPhases ?? 6);
    case 'plan-review':
      return planReviewSchema();
    case 'audit':
      return auditSchema();
    case 'gate':
      return gateSchema();
    default:
      throw new Error(`Unknown schema name: ${name}`);
  }
}

/**
 * Write a schema file into `dir` and return its absolute path.
 */
export function writeSchemaFile(dir, name, schema) {
  ensureDir(dir);
  const file = path.join(dir, `${name}.schema.json`);
  fs.writeFileSync(file, JSON.stringify(schema, null, 2) + '\n');
  return file;
}

function ok(value) {
  return { ok: true, value, errors: [] };
}

function failed(errors) {
  return { ok: false, value: null, errors };
}

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeSeverity(value) {
  if (typeof value === 'string' && SEVERITIES.includes(value.trim().toLowerCase())) {
    return value.trim().toLowerCase();
  }
  return 'medium';
}

/**
 * Validate + normalize a plan object.
 * @param {any} raw
 * @param {{maxPhases?: number}} [options]
 */
export function validatePlan(raw, { maxPhases = 6 } = {}) {
  if (!isPlainObject(raw)) return failed(['plan: expected a JSON object']);
  const errors = [];
  const title = cleanStr(raw.title);
  if (!title) errors.push('title must be a non-empty string');
  const summary = cleanStr(raw.summary);
  if (!summary) errors.push('summary must be a non-empty string');

  const phases = [];
  if (!Array.isArray(raw.phases)) {
    errors.push('phases must be an array');
  } else if (raw.phases.length === 0) {
    errors.push('phases must contain at least 1 phase');
  } else if (raw.phases.length > maxPhases) {
    errors.push(
      `phases must contain at most ${maxPhases} phases (got ${raw.phases.length}); merge or drop phases`,
    );
  } else {
    raw.phases.forEach((phase, i) => {
      const label = `phases[${i}]`;
      if (!isPlainObject(phase)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const pTitle = cleanStr(phase.title);
      if (!pTitle) errors.push(`${label}.title must be a non-empty string`);
      const pDescription = cleanStr(phase.description);
      if (!pDescription) errors.push(`${label}.description must be a non-empty string`);

      const acceptance = [];
      if (!Array.isArray(phase.acceptance) || phase.acceptance.length === 0) {
        errors.push(`${label}.acceptance must be a non-empty array of verifiable criteria`);
      } else {
        phase.acceptance.forEach((criterion, j) => {
          const s = cleanStr(criterion);
          if (!s) errors.push(`${label}.acceptance[${j}] must be a non-empty string`);
          else acceptance.push(s);
        });
      }

      const checks = [];
      if (phase.checks !== undefined && phase.checks !== null) {
        if (!Array.isArray(phase.checks)) {
          errors.push(`${label}.checks must be an array of command strings`);
        } else {
          phase.checks.forEach((cmd, j) => {
            const s = cleanStr(cmd);
            if (!s) errors.push(`${label}.checks[${j}] must be a non-empty string`);
            else checks.push(s);
          });
        }
      }

      phases.push({ title: pTitle, description: pDescription, acceptance, checks });
    });
  }

  if (errors.length > 0) return failed(errors);
  return ok({ title, summary, phases });
}

/**
 * Validate + normalize a plan review.
 */
export function validatePlanReview(raw) {
  if (!isPlainObject(raw)) return failed(['planReview: expected a JSON object']);
  const errors = [];
  const verdict = cleanStr(raw.verdict).toLowerCase();
  if (!['approve', 'revise'].includes(verdict)) {
    errors.push('verdict must be "approve" or "revise"');
  }
  const summary = cleanStr(raw.summary);
  if (!summary) errors.push('summary must be a non-empty string');

  const issues = [];
  if (raw.issues !== undefined && raw.issues !== null) {
    if (!Array.isArray(raw.issues)) {
      errors.push('issues must be an array');
    } else {
      raw.issues.forEach((issue, i) => {
        const label = `issues[${i}]`;
        if (!isPlainObject(issue)) {
          errors.push(`${label} must be an object`);
          return;
        }
        const text = cleanStr(issue.issue);
        if (!text) errors.push(`${label}.issue must be a non-empty string`);
        const phase = Number.isInteger(issue.phase) && issue.phase >= 1 ? issue.phase : null;
        issues.push({
          severity: normalizeSeverity(issue.severity),
          phase,
          issue: text,
          suggestion: cleanStr(issue.suggestion),
        });
      });
    }
  }

  if (errors.length > 0) return failed(errors);
  return ok({ verdict, summary, issues });
}

/**
 * Validate + normalize an audit result.
 * @param {any} raw
 * @param {{acceptance?: string[]}} [options]
 */
export function validateAudit(raw, { acceptance = [] } = {}) {
  if (!isPlainObject(raw)) return failed(['audit: expected a JSON object']);
  const errors = [];
  const verdict = cleanStr(raw.verdict).toLowerCase();
  if (!['approve', 'reject'].includes(verdict)) {
    errors.push('verdict must be "approve" or "reject"');
  }
  const summary = cleanStr(raw.summary);
  if (!summary) errors.push('summary must be a non-empty string');

  const criteria = [];
  if (!Array.isArray(raw.criteria) || raw.criteria.length === 0) {
    errors.push('criteria must be a non-empty array (one entry per acceptance criterion)');
  } else {
    raw.criteria.forEach((entry, i) => {
      const label = `criteria[${i}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const criterion = cleanStr(entry.criterion);
      if (!criterion) errors.push(`${label}.criterion must be a non-empty string`);
      if (typeof entry.met !== 'boolean') errors.push(`${label}.met must be true or false`);
      const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
      if (!evidence) errors.push(`${label}.evidence must be a non-empty string`);
      criteria.push({ criterion, met: entry.met === true, evidence });
    });
    if (acceptance.length && (criteria.length !== acceptance.length ||
        criteria.some((item, i) => item.criterion !== acceptance[i].trim()))) {
      errors.push(
        `criteria must cover every acceptance criterion verbatim in order: ${JSON.stringify(acceptance)}`,
      );
    }
    if (verdict === 'approve' && criteria.some(item => !item.met)) {
      errors.push('An audit cannot approve an unmet criterion');
    }
  }

  const issues = [];
  if (raw.issues !== undefined && raw.issues !== null) {
    if (!Array.isArray(raw.issues)) {
      errors.push('issues must be an array');
    } else {
      raw.issues.forEach((issue, i) => {
        const label = `issues[${i}]`;
        if (!isPlainObject(issue)) {
          errors.push(`${label} must be an object`);
          return;
        }
        const severity = normalizeSeverity(issue.severity);
        const title = cleanStr(issue.title);
        if (!title) errors.push(`${label}.title must be a non-empty string`);
        const detail = cleanStr(issue.detail);
        if (!detail) errors.push(`${label}.detail must be a non-empty string`);
        const file =
          typeof issue.file === 'string' && issue.file.trim() ? issue.file.trim() : null;
        // High severity is always must-fix; otherwise honour the boolean.
        const mustFix = severity === 'high' ? true : issue.must_fix === true;
        issues.push({ severity, title, file, detail, must_fix: mustFix });
      });
    }
  }

  if (verdict === 'approve' && issues.some((issue) => issue.must_fix)) {
    errors.push('verdict is "approve" but issues contain must_fix=true entries; use "reject" instead');
  }

  if (errors.length > 0) return failed(errors);

  if (verdict === 'reject' && !issues.some((issue) => issue.must_fix)) {
    // Guarantee the implementer receives actionable feedback.
    issues.push({
      severity: 'high',
      title: 'Audit rejected the phase',
      file: null,
      detail: summary,
      must_fix: true,
    });
  }

  return ok({ verdict, summary, criteria, issues });
}

/**
 * Validate + normalize a gate decision.
 * @param {any} raw
 * @param {{auditMustFix?: string[], auditVerdict?: string|null}} [options]
 */
export function validateGate(raw, { auditMustFix = [], auditVerdict = null } = {}) {
  if (!isPlainObject(raw)) return failed(['gate: expected a JSON object']);
  const errors = [];
  const decision = cleanStr(raw.decision).toLowerCase();
  if (!['approve', 'reject'].includes(decision)) {
    errors.push('decision must be "approve" or "reject"');
  }
  const summary = cleanStr(raw.summary);
  if (!summary) errors.push('summary must be a non-empty string');
  if (decision === 'approve' && auditVerdict === 'reject') {
    errors.push(
      'decision is "approve" but the auditor verdict is "reject"; the gate cannot approve a rejected audit — use "reject" and list the must_fix items',
    );
  }

  const mustFix = [];
  if (raw.must_fix !== undefined && raw.must_fix !== null) {
    if (!Array.isArray(raw.must_fix)) {
      errors.push('must_fix must be an array of strings');
    } else {
      raw.must_fix.forEach((item, i) => {
        const s = cleanStr(item);
        if (!s) errors.push(`must_fix[${i}] must be a non-empty string`);
        else mustFix.push(s);
      });
    }
  }
  const nextPhaseNotes =
    typeof raw.next_phase_notes === 'string' ? raw.next_phase_notes.trim() : '';

  if (errors.length > 0) return failed(errors);

  if (decision === 'approve') {
    return ok({ decision, summary, must_fix: [], next_phase_notes: nextPhaseNotes });
  }

  let finalMustFix = mustFix;
  if (finalMustFix.length === 0) {
    const fallback = auditMustFix.map(cleanStr).filter(Boolean);
    finalMustFix = fallback.length > 0 ? fallback : [summary];
  }
  return ok({
    decision,
    summary,
    must_fix: finalMustFix,
    next_phase_notes: nextPhaseNotes,
  });
}

export { SEVERITIES };
