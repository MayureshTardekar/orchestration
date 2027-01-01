import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyLimitOverrides,
  ConfigError,
  exampleConfig,
  loadConfig,
  normalizeConfig,
  validateConfig,
} from '../src/config.js';
import { DEFAULT_CONFIG, FREE_OPENCODE_MODEL, ROLE_NAMES } from '../src/defaults.js';
import { makeTempDir, removeDir } from '../test-utils/helpers.js';

test('default config is valid and has the expected role routing', () => {
  const config = normalizeConfig({});
  assert.deepEqual(validateConfig(config), []);
  assert.equal(config.roles.planner.provider, 'opencode');
  assert.equal(config.roles.planner.model, FREE_OPENCODE_MODEL);
  assert.equal(config.roles.planReviewer.provider, 'codex');
  assert.equal(config.roles.implementer.provider, 'antigravity');
  assert.equal(config.roles.auditor.provider, 'codex');
  assert.equal(config.roles.gate.provider, 'opencode');
  for (const role of ROLE_NAMES) assert.ok(config.roles[role], `missing role ${role}`);
});

test('exampleConfig returns independent clones', () => {
  const a = exampleConfig();
  const b = exampleConfig();
  a.roles.planner.model = 'changed';
  a.limits.maxPhases = 99;
  assert.equal(b.roles.planner.model, DEFAULT_CONFIG.roles.planner.model);
  assert.equal(b.limits.maxPhases, DEFAULT_CONFIG.limits.maxPhases);
});

test('normalizeConfig deep-merges partial user config over defaults', () => {
  const config = normalizeConfig({
    limits: { maxRoundsPerPhase: 5 },
    roles: { implementer: { provider: 'codex', model: 'gpt-5.2-codex' } },
    checks: ['npm test'],
  });
  assert.equal(config.limits.maxRoundsPerPhase, 5);
  assert.equal(config.limits.maxPhases, DEFAULT_CONFIG.limits.maxPhases);
  assert.equal(config.roles.implementer.provider, 'codex');
  assert.equal(config.roles.implementer.model, 'gpt-5.2-codex');
  assert.equal(config.roles.planner.provider, 'opencode');
  assert.deepEqual(config.checks, ['npm test']);
});

test('normalizeConfig rejects unknown providers and produces clear messages', () => {
  assert.throws(
    () => normalizeConfig({ roles: { planner: { provider: 'claude' } } }),
    (err) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /roles\.planner\.provider/);
      assert.match(err.message, /opencode, codex, antigravity/);
      return true;
    },
  );
});

test('validateConfig reports invalid limits, gates, checks, stateDir and branchPrefix', () => {
  const errors = validateConfig({
    ...exampleConfig(),
    checks: ['ok', ''],
    limits: {
      maxPhases: 0,
      maxRoundsPerPhase: 99,
      maxPlanRevisions: -1,
      agentTimeoutMinutes: 0,
      checkTimeoutMinutes: 1.5,
    },
    gates: { plan: 'maybe', commit: 'never' },
    stateDir: '../outside',
    branchPrefix: 'bad prefix',
    providers: {
      ...exampleConfig().providers,
      antigravity: { command: '', mode: 'yolo', skipPermissions: 'yes', extraArgs: [1] },
    },
  });
  const text = errors.join('\n');
  for (const needle of [
    'checks',
    'limits.maxPhases',
    'limits.maxRoundsPerPhase',
    'limits.maxPlanRevisions',
    'limits.agentTimeoutMinutes',
    'limits.checkTimeoutMinutes',
    'gates.plan',
    'gates.commit',
    'stateDir',
    'branchPrefix',
    'providers.antigravity.command',
    'providers.antigravity.mode',
    'providers.antigravity.skipPermissions',
    'providers.antigravity.extraArgs',
  ]) {
    assert.ok(text.includes(needle), `expected error mentioning ${needle}:\n${text}`);
  }
});

test('loadConfig uses defaults when no config file exists', () => {
  const repo = makeTempDir();
  try {
    const { config, source } = loadConfig({ repo });
    assert.equal(source, null);
    assert.equal(config.roles.implementer.provider, 'antigravity');
  } finally {
    removeDir(repo);
  }
});

test('loadConfig reads <repo>/harness.config.json and explicit configPath wins', () => {
  const repo = makeTempDir();
  const elsewhere = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(repo, 'harness.config.json'),
      JSON.stringify({ checks: ['npm test'], limits: { maxPhases: 3 } }),
    );
    const fromRepo = loadConfig({ repo });
    assert.equal(fromRepo.source, path.join(repo, 'harness.config.json'));
    assert.deepEqual(fromRepo.config.checks, ['npm test']);
    assert.equal(fromRepo.config.limits.maxPhases, 3);

    const explicit = path.join(elsewhere, 'custom.json');
    fs.writeFileSync(explicit, JSON.stringify({ checks: ['node --test'] }));
    const fromExplicit = loadConfig({ repo, configPath: explicit });
    assert.equal(fromExplicit.source, explicit);
    assert.deepEqual(fromExplicit.config.checks, ['node --test']);
    assert.equal(fromExplicit.config.limits.maxPhases, DEFAULT_CONFIG.limits.maxPhases);
  } finally {
    removeDir(repo);
    removeDir(elsewhere);
  }
});

test('loadConfig throws ConfigError for missing or malformed config files', () => {
  const repo = makeTempDir();
  try {
    assert.throws(
      () => loadConfig({ repo, configPath: path.join(repo, 'missing.json') }),
      /Config file not found/,
    );
    fs.writeFileSync(path.join(repo, 'harness.config.json'), '{oops');
    assert.throws(() => loadConfig({ repo }), /Could not parse config file/);
  } finally {
    removeDir(repo);
  }
});

test('applyLimitOverrides returns a validated clone', () => {
  const base = normalizeConfig({});
  const next = applyLimitOverrides(base, { phases: 2, rounds: 4, planRevisions: 0 });
  assert.equal(next.limits.maxPhases, 2);
  assert.equal(next.limits.maxRoundsPerPhase, 4);
  assert.equal(next.limits.maxPlanRevisions, 0);
  assert.equal(base.limits.maxPhases, DEFAULT_CONFIG.limits.maxPhases);
  assert.throws(() => applyLimitOverrides(base, { phases: 0 }), ConfigError);
});
