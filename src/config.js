import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_MODES,
  DEFAULT_CONFIG,
  GATE_MODES,
  PROVIDERS,
  ROLE_NAMES,
} from './defaults.js';
import { deepClone, deepMerge, isNonEmptyString, isPlainObject } from './util.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function exampleConfig() {
  return deepClone(DEFAULT_CONFIG);
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

/**
 * Validate a fully merged config object. Returns an array of error strings
 * (empty = valid).
 * @param {any} config
 * @returns {string[]}
 */
export function validateConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ['Config must be a JSON object'];

  // roles
  if (!isPlainObject(config.roles)) {
    errors.push('`roles` must be an object');
  } else {
    for (const role of ROLE_NAMES) {
      const r = config.roles[role];
      if (!isPlainObject(r)) {
        errors.push(`\`roles.${role}\` must be an object with a "provider"`);
        continue;
      }
      if (!PROVIDERS.includes(r.provider)) {
        errors.push(
          `\`roles.${role}.provider\` is ${JSON.stringify(r.provider)}; expected one of: ${PROVIDERS.join(', ')}`,
        );
      }
      if (r.model !== null && r.model !== undefined && !isNonEmptyString(r.model)) {
        errors.push(`\`roles.${role}.model\` must be null or a non-empty string`);
      }
      if (r.agent !== undefined && r.agent !== null && !isNonEmptyString(r.agent)) {
        errors.push(`\`roles.${role}.agent\` must be a non-empty string when set`);
      }
    }
  }

  // providers
  if (!isPlainObject(config.providers)) {
    errors.push('`providers` must be an object');
  } else {
    for (const name of PROVIDERS) {
      const p = config.providers[name];
      if (!isPlainObject(p)) {
        errors.push(`\`providers.${name}\` must be an object`);
        continue;
      }
      if (!isNonEmptyString(p.command)) {
        errors.push(`\`providers.${name}.command\` must be a non-empty string`);
      }
      if (!Array.isArray(p.extraArgs) || p.extraArgs.some((a) => typeof a !== 'string')) {
        errors.push(`\`providers.${name}.extraArgs\` must be an array of strings`);
      }
    }
    const agy = config.providers.antigravity;
    if (isPlainObject(agy)) {
      if (!ANTIGRAVITY_MODES.includes(agy.mode)) {
        errors.push(
          `\`providers.antigravity.mode\` must be one of: ${ANTIGRAVITY_MODES.join(', ')}`,
        );
      }
      if (typeof agy.skipPermissions !== 'boolean') {
        errors.push('`providers.antigravity.skipPermissions` must be true or false');
      }
    }
  }

  // checks
  if (!Array.isArray(config.checks) || config.checks.some((c) => !isNonEmptyString(c))) {
    errors.push('`checks` must be an array of non-empty command strings');
  }

  // limits
  if (!isPlainObject(config.limits)) {
    errors.push('`limits` must be an object');
  } else {
    const l = config.limits;
    if (!isPositiveInt(l.maxPhases) || l.maxPhases > 50) {
      errors.push('`limits.maxPhases` must be an integer between 1 and 50');
    }
    if (!isPositiveInt(l.maxRoundsPerPhase) || l.maxRoundsPerPhase > 20) {
      errors.push('`limits.maxRoundsPerPhase` must be an integer between 1 and 20');
    }
    if (!Number.isInteger(l.maxPlanRevisions) || l.maxPlanRevisions < 0 || l.maxPlanRevisions > 10) {
      errors.push('`limits.maxPlanRevisions` must be an integer between 0 and 10');
    }
    if (!isPositiveInt(l.agentTimeoutMinutes) || l.agentTimeoutMinutes > 600) {
      errors.push('`limits.agentTimeoutMinutes` must be an integer between 1 and 600');
    }
    if (!isPositiveInt(l.checkTimeoutMinutes) || l.checkTimeoutMinutes > 600) {
      errors.push('`limits.checkTimeoutMinutes` must be an integer between 1 and 600');
    }
  }

  // gates
  if (!isPlainObject(config.gates)) {
    errors.push('`gates` must be an object');
  } else {
    if (!GATE_MODES.includes(config.gates.plan)) {
      errors.push('`gates.plan` must be "human" or "auto"');
    }
    if (!GATE_MODES.includes(config.gates.commit)) {
      errors.push('`gates.commit` must be "human" or "auto"');
    }
  }

  // stateDir
  if (!isNonEmptyString(config.stateDir)) {
    errors.push('`stateDir` must be a non-empty relative path');
  } else if (path.isAbsolute(config.stateDir) || config.stateDir.split(/[\\/]/).includes('..')) {
    errors.push('`stateDir` must be a relative path inside the repo (no absolute paths, no "..")');
  }

  // branchPrefix
  if (!isNonEmptyString(config.branchPrefix)) {
    errors.push('`branchPrefix` must be a non-empty string');
  } else if (/[\s~^:?*[\]\\]/.test(config.branchPrefix) || config.branchPrefix.startsWith('-')) {
    errors.push('`branchPrefix` contains characters that are not valid in git branch names');
  }

  return errors;
}

/**
 * Merge user config over defaults and validate.
 * @param {Record<string, any>} [userConfig]
 * @returns {Record<string, any>} resolved config
 * @throws {ConfigError}
 */
export function normalizeConfig(userConfig = {}) {
  if (userConfig !== undefined && userConfig !== null && !isPlainObject(userConfig)) {
    throw new ConfigError('Config file must contain a JSON object');
  }
  const merged = deepMerge(DEFAULT_CONFIG, userConfig || {});
  const errors = validateConfig(merged);
  if (errors.length > 0) {
    throw new ConfigError(`Invalid harness config:\n - ${errors.join('\n - ')}`);
  }
  return merged;
}

/**
 * Load config for a repo: explicit --config path > <repo>/harness.config.json > defaults.
 * @param {{repo?: string, configPath?: string, cwd?: string}} [options]
 * @returns {{config: Record<string, any>, source: string|null, raw: Record<string, any>}}
 */
export function loadConfig({ repo, configPath, cwd = process.cwd() } = {}) {
  let file = null;
  if (configPath) {
    file = path.resolve(cwd, configPath);
    if (!fs.existsSync(file)) {
      throw new ConfigError(`Config file not found: ${file}`);
    }
  } else if (repo) {
    const candidate = path.join(repo, 'harness.config.json');
    if (fs.existsSync(candidate)) file = candidate;
  }

  if (!file) {
    return { config: normalizeConfig({}), source: null, raw: {} };
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Could not parse config file ${file}: ${err.message}`);
  }
  const config = normalizeConfig(raw);
  return { config, source: file, raw };
}

/**
 * Apply CLI limit overrides to a config clone.
 * @param {Record<string, any>} config
 * @param {{phases?: number, rounds?: number, planRevisions?: number}} overrides
 */
export function applyLimitOverrides(config, overrides = {}) {
  const next = deepClone(config);
  if (overrides.phases !== undefined) next.limits.maxPhases = overrides.phases;
  if (overrides.rounds !== undefined) next.limits.maxRoundsPerPhase = overrides.rounds;
  if (overrides.planRevisions !== undefined) next.limits.maxPlanRevisions = overrides.planRevisions;
  const errors = validateConfig(next);
  if (errors.length > 0) throw new ConfigError(`Invalid overrides:\n - ${errors.join('\n - ')}`);
  return next;
}
