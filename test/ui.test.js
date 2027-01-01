import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  HumanInputError,
  createUi,
  printPlanForApproval,
} from '../src/ui.js';

function captureStream({ tty = false } = {}) {
  const stream = new PassThrough();
  stream.isTTY = tty;
  let text = '';
  stream.on('data', (chunk) => {
    text += chunk.toString('utf8');
  });
  return { stream, text: () => text };
}

function inputStream() {
  const stream = new PassThrough();
  stream.isTTY = true;
  return stream;
}

test('ui output helpers write plain text when not a TTY', () => {
  const out = captureStream({ tty: false });
  const ui = createUi({ output: out.stream, input: inputStream(), env: {} });
  assert.equal(ui.color, false);
  ui.banner('Title');
  ui.step('plan', 'OpenCode');
  ui.info('info line');
  ui.ok('good');
  ui.warn('careful');
  ui.error('bad');
  ui.result('plan', '2 phases');
  ui.blank();
  const text = out.text();
  assert.match(text, /Title/);
  assert.match(text, /▶ plan — OpenCode/);
  assert.match(text, /info line/);
  assert.match(text, /✓ good/);
  assert.match(text, /! careful/);
  assert.match(text, /✗ bad/);
  assert.match(text, /↳ plan: 2 phases/);
  assert.doesNotMatch(text, /\x1b\[/);
});

test('ui colors are enabled on TTY and disabled by NO_COLOR', () => {
  const colorOut = captureStream({ tty: true });
  const colorUi = createUi({ output: colorOut.stream, input: inputStream(), env: {} });
  assert.equal(colorUi.color, true);
  colorUi.banner('Colored');
  colorUi.ok('yay');
  assert.match(colorOut.text(), /\x1b\[1mColored\x1b\[0m/);
  assert.match(colorOut.text(), /\x1b\[32m✓\x1b\[0m/);

  const plainOut = captureStream({ tty: true });
  const plainUi = createUi({ output: plainOut.stream, input: inputStream(), env: { NO_COLOR: '1' } });
  assert.equal(plainUi.color, false);
  plainUi.banner('Plain');
  plainUi.ok('ok');
  assert.doesNotMatch(plainOut.text(), /\x1b\[/);
});

test('confirm returns true immediately with --yes (even without TTY)', async () => {
  const out = captureStream({ tty: false });
  const ui = createUi({ yes: true, output: out.stream, input: inputStream(), env: {} });
  assert.equal(ui.yes, true);
  assert.equal(await ui.confirm('Commit this phase?'), true);
  assert.equal(out.text(), '');
});

test('confirm and askLine reject in non-interactive sessions', async () => {
  const out = captureStream({ tty: false });
  const ui = createUi({ output: out.stream, input: inputStream(), env: {} });
  assert.equal(ui.isInteractive(), false);
  await assert.rejects(() => ui.confirm('Proceed?'), HumanInputError);
  await assert.rejects(() => ui.askLine('Why? '), HumanInputError);
});

test('confirm handles yes, no, default and empty answers on a TTY', async () => {
  for (const [answer, defaultYes, expected] of [
    ['y\n', false, true],
    ['yes\n', false, true],
    ['YES\n', false, true],
    ['n\n', true, false],
    ['no\n', true, false],
    ['\n', true, true],
    ['\n', false, false],
    ['maybe\n', true, false],
  ]) {
    const out = captureStream({ tty: true });
    const input = inputStream();
    const ui = createUi({ output: out.stream, input, env: {} });
    const pending = ui.confirm('Proceed?', { defaultYes });
    input.write(answer);
    assert.equal(await pending, expected, `answer ${JSON.stringify(answer)} default=${defaultYes}`);
    assert.match(out.text(), /Proceed\? \[(Y\/n|y\/N)\] /);
  }
});

test('askLine returns trimmed input on a TTY', async () => {
  const out = captureStream({ tty: true });
  const input = inputStream();
  const ui = createUi({ output: out.stream, input, env: {} });
  assert.equal(ui.isInteractive(), true);
  const pending = ui.askLine('Feedback: ');
  input.write('  change phase 2  \n');
  assert.equal(await pending, 'change phase 2');
  assert.match(out.text(), /Feedback: /);
});

test('printPlanForApproval prints phases, checks and review notes', () => {
  const out = captureStream({ tty: false });
  const ui = createUi({ output: out.stream, input: inputStream(), env: {} });
  const plan = {
    title: 'Add login',
    summary: 'Login endpoint with tests.',
    phases: [
      {
        title: 'Endpoint',
        description: 'Create the endpoint.',
        acceptance: ['returns 200'],
        checks: ['node --test'],
      },
      {
        title: 'Docs',
        description: 'Document it.',
        acceptance: ['README mentions /login', 'example included'],
        checks: [],
      },
    ],
  };
  const review = {
    verdict: 'revise',
    summary: 'Minor notes',
    issues: [
      { severity: 'low', phase: 2, issue: 'Add an example', suggestion: 'Show curl output' },
      { severity: 'low', phase: null, issue: 'General note', suggestion: '' },
    ],
  };
  printPlanForApproval(ui, plan, review);
  const text = out.text();
  assert.match(text, /Plan: Add login/);
  assert.match(text, /Login endpoint with tests\./);
  assert.match(text, /Phase 1: Endpoint/);
  assert.match(text, /- returns 200/);
  assert.match(text, /Checks: `node --test`/);
  assert.match(text, /Phase 2: Docs/);
  assert.match(text, /Checks: \(none\)/);
  assert.match(text, /Plan reviewer verdict: revise — Minor notes/);
  assert.match(text, /\[low\] phase 2: Add an example \(suggestion: Show curl output\)/);
  assert.match(text, /\[low\] General note/);

  // Works with no review too.
  const out2 = captureStream({ tty: false });
  const ui2 = createUi({ output: out2.stream, input: inputStream(), env: {} });
  printPlanForApproval(ui2, plan, null);
  assert.doesNotMatch(out2.text(), /Plan reviewer verdict/);
});
