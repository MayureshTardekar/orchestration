// Fake provider CLIs used by adapter tests. Simulates the real stdout/stderr
// contracts of `opencode`, `codex` and `agy` without making any model calls.
//
// Invoked by the generated shims as: node fake-cli.js <scenario> <adapter args...>
import fs from 'node:fs';

const [scenario, ...args] = process.argv.slice(2);

function argAfter(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (c) => (data += c.toString('utf8')));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (args.includes('--version')) {
  console.log(`${scenario} version 9.9.9`);
  process.exit(0);
}

switch (scenario) {
  case 'opencode-ok': {
    const sessionID = 'ses_fake_123';
    const lines = [
      { type: 'step_start', sessionID, part: { id: 'p1', messageID: 'm1', type: 'step-start' } },
      {
        type: 'text',
        sessionID,
        part: { id: 'p2', messageID: 'm1', type: 'text', text: 'Hello ' },
      },
      {
        type: 'text',
        sessionID,
        part: { id: 'p3', messageID: 'm1', type: 'text', text: '{"verdict":"approve"}' },
      },
      {
        type: 'step_finish',
        sessionID,
        part: {
          id: 'p4',
          messageID: 'm1',
          type: 'step-finish',
          cost: 0.00125,
          tokens: { input: 10, output: 5, reasoning: 2 },
        },
      },
      {
        type: 'step_finish',
        sessionID,
        part: {
          id: 'p5',
          messageID: 'm1',
          type: 'step-finish',
          cost: 0.00025,
          tokens: { input: 3, output: 2 },
        },
      },
    ];
    for (const line of lines) console.log(JSON.stringify(line));
    process.exit(0);
    break;
  }
  case 'opencode-plain': {
    console.log('PLAIN TEXT ANSWER');
    process.exit(0);
    break;
  }
  case 'opencode-fail': {
    console.error('Error: model not found: opencode/nope');
    process.exit(1);
    break;
  }
  case 'opencode-empty': {
    process.exit(0);
    break;
  }
  case 'opencode-sleep': {
    await sleep(60000);
    break;
  }
  case 'codex-ok': {
    const stdin = await readStdin();
    const out = argAfter('-o');
    if (out) fs.writeFileSync(out, 'FINAL_FROM_CODEX\n');
    console.log(JSON.stringify({ args, stdin }));
    process.exit(0);
    break;
  }
  case 'codex-json': {
    await readStdin();
    const out = argAfter('-o');
    const schemaPath = argAfter('--output-schema');
    const schema = schemaPath ? JSON.parse(fs.readFileSync(schemaPath, 'utf8')) : null;
    const payload = schema && schema.properties && schema.properties.verdict
      ? { verdict: 'approve', summary: 'Looks good', issues: [] }
      : { decision: 'approve', summary: 'Ship it', must_fix: [], next_phase_notes: '' };
    if (out) fs.writeFileSync(out, JSON.stringify(payload));
    process.exit(0);
    break;
  }
  case 'codex-no-output': {
    await readStdin();
    console.log('did some work but wrote no final message');
    process.exit(0);
    break;
  }
  case 'codex-fail': {
    await readStdin();
    console.error('codex: authentication expired');
    process.exit(2);
    break;
  }
  case 'codex-sleep': {
    await sleep(60000);
    break;
  }
  case 'agy-ok': {
    console.log(
      JSON.stringify({
        conversation_id: 'conv-1',
        status: 'SUCCESS',
        response: 'Done summary',
        error: null,
        duration_seconds: 1.5,
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
        structured_output: { decision: 'approve', summary: 'ok', must_fix: [], next_phase_notes: '' },
      }),
    );
    process.exit(0);
    break;
  }
  case 'agy-error': {
    console.log(
      JSON.stringify({
        conversation_id: 'conv-2',
        status: 'ERROR',
        response: '',
        error: 'quota exceeded for this model',
      }),
    );
    process.exit(0);
    break;
  }
  case 'agy-auth': {
    console.log(
      JSON.stringify({
        conversation_id: null,
        status: 'ERROR',
        response: '',
        error: 'Authentication required: please sign in',
      }),
    );
    process.exit(0);
    break;
  }
  case 'agy-garbage': {
    console.log('not json at all');
    process.exit(0);
    break;
  }
  case 'agy-fail': {
    console.error('agy crashed');
    process.exit(4);
    break;
  }
  case 'agy-sleep': {
    await sleep(60000);
    break;
  }
  default: {
    console.error(`fake-cli: unknown scenario ${scenario}`);
    process.exit(99);
  }
}
