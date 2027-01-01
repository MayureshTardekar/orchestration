import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { callProvider } from '../src/providers/index.js';
import { fakeCli, makeStage } from '../test-utils/helpers.js';

const FAST_TIMEOUT = 20000;

function absPointer(briefPath) {
  return `The full task brief is at: ${path.resolve(briefPath)}`;
}

// ---------------------------------------------------------------- OpenCode

test('opencode adapter parses NDJSON events, usage, session and passes expected args', async () => {
  const stage = makeStage('run-oc');
  try {
    const res = await callProvider('planner', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('opencode', 'opencode-ok'), extraArgs: [] },
      roleConfig: { provider: 'opencode', agent: 'plan', model: 'opencode/deepseek-v4.1-flash-free' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.provider, 'opencode');
    assert.equal(res.text, 'Hello \n{"verdict":"approve"}');
    assert.equal(res.sessionId, 'ses_fake_123');
    assert.equal(res.cost, 0.0015);
    assert.deepEqual(res.tokens, { input: 13, output: 7, reasoning: 2 });

    // Arguments
    assert.deepEqual(res.args.slice(0, 7), [
      'run',
      '--format',
      'json',
      '--agent',
      'plan',
      '--model',
      'opencode/deepseek-v4.1-flash-free',
    ]);
    assert.ok(res.args.includes('--auto'));
    assert.equal(
      res.args[res.args.length - 1],
      'Read the task brief at .harness/runs/run-oc/brief.md and follow it exactly.',
    );

    // Logs saved
    assert.equal(res.stdoutPath, path.join(stage.stageDir, 'opencode.stdout.log'));
    assert.equal(res.stderrPath, path.join(stage.stageDir, 'opencode.stderr.log'));
    assert.match(fs.readFileSync(res.stdoutPath, 'utf8'), /ses_fake_123/);
    assert.equal(fs.readFileSync(res.stderrPath, 'utf8'), '');
  } finally {
    stage.cleanup();
  }
});

test('opencode adapter falls back to plain text when no JSON events are emitted', async () => {
  const stage = makeStage('run-oc2');
  try {
    const res = await callProvider('gate', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('opencode', 'opencode-plain') },
      roleConfig: { provider: 'opencode', agent: 'plan' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.text, 'PLAIN TEXT ANSWER');
    assert.equal(res.sessionId, null);
    assert.ok(!res.args.includes('--model'));
  } finally {
    stage.cleanup();
  }
});

test('opencode adapter reports failures, empty output, timeouts and missing binaries', async () => {
  const stage = makeStage('run-oc3');
  try {
    const fail = await callProvider('planner', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('opencode', 'opencode-fail') },
      roleConfig: { provider: 'opencode', agent: 'plan' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'fail'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 1);
    assert.match(fail.error, /exited with code 1/);
    assert.match(fail.error, /model not found/);

    const empty = await callProvider('planner', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('opencode', 'opencode-empty') },
      roleConfig: { provider: 'opencode', agent: 'plan' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'empty'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(empty.ok, false);
    assert.match(empty.error, /empty response/i);

    const slow = await callProvider('planner', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('opencode', 'opencode-sleep') },
      roleConfig: { provider: 'opencode', agent: 'plan' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'slow'),
      timeoutMs: 600,
    });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
    assert.match(slow.error, /timed out/);

    const missing = await callProvider('planner', {
      repo: stage.repo,
      providerConfig: { command: 'definitely-missing-opencode-xyz' },
      roleConfig: { provider: 'opencode', agent: 'plan' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'missing'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.notFound, true);
    assert.match(missing.error, /OpenCode CLI command 'definitely-missing-opencode-xyz' was not found/);
    assert.ok(fs.existsSync(path.join(stage.stageDir, 'missing', 'opencode.stderr.log')));
  } finally {
    stage.cleanup();
  }
});

// ------------------------------------------------------------------- Codex

test('codex adapter runs read-only with stdin pointer, schema and -o output', async () => {
  const stage = makeStage('run-cx');
  try {
    const schemaPath = path.join(stage.stageDir, 'gate.schema.json');
    fs.writeFileSync(schemaPath, JSON.stringify({ type: 'object' }));
    const res = await callProvider('auditor', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-ok') },
      roleConfig: { provider: 'codex', model: 'gpt-5.2-codex' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      schemaPath,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.provider, 'codex');
    assert.equal(res.text, 'FINAL_FROM_CODEX');

    const args = res.args;
    assert.deepEqual(args.slice(0, 3), ['exec', '--sandbox', 'read-only']);
    assert.deepEqual(args.slice(3, 5), ['--color', 'never']);
    assert.ok(args.includes('--ephemeral'));
    assert.ok(args.includes('--skip-git-repo-check'));
    assert.equal(args[args.indexOf('-c') + 1], 'approval_policy="never"');
    assert.equal(args[args.indexOf('-C') + 1], stage.repo);
    assert.equal(args[args.indexOf('-m') + 1], 'gpt-5.2-codex');
    assert.equal(args[args.indexOf('--output-schema') + 1], schemaPath);
    const lastMessagePath = args[args.indexOf('-o') + 1];
    assert.equal(lastMessagePath, path.join(stage.stageDir, 'codex.last.txt'));
    assert.equal(args[args.length - 1], '-');

    // The fake CLI echoes what it received on stdout; check stdin.
    const seen = JSON.parse(fs.readFileSync(res.stdoutPath, 'utf8').trim());
    assert.deepEqual(seen.args.slice(0, 2), ['exec', '--sandbox']);
    assert.match(seen.stdin, /Read the task brief at \.harness\/runs\/run-cx\/brief\.md/);
    assert.ok(seen.stdin.includes(absPointer(stage.briefPath)));
  } finally {
    stage.cleanup();
  }
});

test('codex adapter passes workspace-write when acting as implementer', async () => {
  const stage = makeStage('run-cx2');
  try {
    const res = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-ok') },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.args[res.args.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(!res.args.includes('-m'));
  } finally {
    stage.cleanup();
  }
});

test('codex adapter parses structured final message when schema is used', async () => {
  const stage = makeStage('run-cx3');
  try {
    const schemaPath = path.join(stage.stageDir, 'gate.schema.json');
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({ type: 'object', properties: { verdict: { type: 'string' } } }),
    );
    const res = await callProvider('planReviewer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-json') },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      schemaPath,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(JSON.parse(res.text), { verdict: 'approve', summary: 'Looks good', issues: [] });
  } finally {
    stage.cleanup();
  }
});

test('codex adapter reports missing output, non-zero exits, timeouts and missing binary', async () => {
  const stage = makeStage('run-cx4');
  try {
    const noOut = await callProvider('auditor', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-no-output') },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'noout'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(noOut.ok, false);
    assert.match(noOut.error, /without writing a final message/);

    const fail = await callProvider('auditor', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-fail') },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'fail'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 2);
    assert.match(fail.error, /exited with code 2/);
    assert.match(fail.error, /authentication expired/);

    const slow = await callProvider('auditor', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('codex', 'codex-sleep') },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'slow'),
      timeoutMs: 600,
    });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
    assert.match(slow.error, /timed out/);

    const missing = await callProvider('auditor', {
      repo: stage.repo,
      providerConfig: { command: 'definitely-missing-codex-xyz' },
      roleConfig: { provider: 'codex' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'missing'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.notFound, true);
    assert.match(missing.error, /Codex CLI/);
    assert.match(missing.error, /@openai\/codex/);
  } finally {
    stage.cleanup();
  }
});

// -------------------------------------------------------------- Antigravity

test('antigravity adapter reads the JSON envelope and builds plan-mode args for read-only roles', async () => {
  const stage = makeStage('run-ag');
  try {
    const res = await callProvider('gate', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-ok'), mode: 'auto', skipPermissions: false },
      roleConfig: { provider: 'antigravity', model: 'gemini-3-pro', effort: 'high' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.provider, 'antigravity');
    assert.equal(res.text, 'Done summary');
    assert.deepEqual(res.json, {
      decision: 'approve',
      summary: 'ok',
      must_fix: [],
      next_phase_notes: '',
    });
    assert.equal(res.sessionId, 'conv-1');
    assert.deepEqual(res.usage, { input_tokens: 10, output_tokens: 5 });

    const args = res.args;
    assert.equal(args[0], '-p');
    assert.equal(args[1], 'Read the task brief at .harness/runs/run-ag/brief.md and follow it exactly.');
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-3-pro');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.ok(args.includes('--mode=plan'));
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('--print-timeout'));
    assert.ok(fs.existsSync(res.stdoutPath));
  } finally {
    stage.cleanup();
  }
});

test('antigravity adapter uses write mode, schema, model and skipPermissions for implementer', async () => {
  const stage = makeStage('run-ag2');
  try {
    const schemaPath = path.join(stage.stageDir, 's.json');
    fs.writeFileSync(schemaPath, '{}');
    const res = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: {
        command: fakeCli('agy', 'agy-ok'),
        mode: 'auto',
        skipPermissions: true,
        extraArgs: ['--foo'],
      },
      roleConfig: { provider: 'antigravity', model: 'claude-opus-4-6' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      schemaPath,
      timeoutMs: 90_000,
    });
    assert.equal(res.ok, true, res.error);
    const args = res.args;
    assert.ok(args.includes('--mode=auto'));
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.equal(args[args.indexOf('--json-schema') + 1], schemaPath);
    assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-4-6');
    assert.equal(args[args.indexOf('--print-timeout') + 1], '2m');
    assert.ok(args.includes('--foo'));
  } finally {
    stage.cleanup();
  }
});

test('antigravity adapter prefers providerConfig.mode and role mode overrides', async () => {
  const stage = makeStage('run-ag3');
  try {
    const res = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-ok'), mode: 'accept-edits', skipPermissions: false },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: stage.stageDir,
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.args.includes('--mode=accept-edits'));
    assert.ok(!res.args.includes('--dangerously-skip-permissions'));
  } finally {
    stage.cleanup();
  }
});

test('antigravity adapter surfaces run errors, auth hints, garbage output, timeout and missing binary', async () => {
  const stage = makeStage('run-ag4');
  try {
    const errored = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-error') },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'err'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(errored.ok, false);
    assert.match(errored.error, /status: ERROR/);
    assert.match(errored.error, /quota exceeded/);

    const auth = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-auth') },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'auth'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(auth.ok, false);
    assert.match(auth.error, /not signed in/);
    assert.match(auth.error, /Run `agy` once in an interactive terminal/);

    const garbage = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-garbage') },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'garbage'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(garbage.ok, false);
    assert.match(garbage.error, /no JSON envelope/);

    const crashed = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-fail') },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'crash'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(crashed.ok, false);
    assert.match(crashed.error, /exited with code 4/);

    const slow = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: fakeCli('agy', 'agy-sleep') },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'slow'),
      timeoutMs: 600,
    });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
    assert.match(slow.error, /timed out/);

    const missing = await callProvider('implementer', {
      repo: stage.repo,
      providerConfig: { command: 'definitely-missing-agy-xyz' },
      roleConfig: { provider: 'antigravity' },
      briefPath: stage.briefPath,
      stageDir: path.join(stage.stageDir, 'missing'),
      timeoutMs: FAST_TIMEOUT,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.notFound, true);
    assert.match(missing.error, /Antigravity CLI/);
    assert.match(missing.error, /antigravity\.google\/cli\/install\.ps1/);
    assert.match(missing.error, /run `agy` once/);
  } finally {
    stage.cleanup();
  }
});

// ---------------------------------------------------------------- Dispatch

test('callProvider rejects unknown providers and missing provider config', async () => {
  await assert.rejects(
    callProvider('planner', { roleConfig: { provider: 'claude' } }),
    /Unknown provider "claude" for role "planner"/,
  );
  await assert.rejects(callProvider('planner', {}), /Unknown provider undefined/);
});
