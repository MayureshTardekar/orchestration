import readline from 'node:readline/promises';
import { formatClock } from './util.js';

export class HumanInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HumanInputError';
  }
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

function colorsEnabled(output, env = process.env) {
  return Boolean(output && output.isTTY) && !env.NO_COLOR;
}

function paint(text, color, enabled) {
  if (!enabled) return text;
  const code = ANSI[color];
  if (!code) return text;
  return `${code}${text}${ANSI.reset}`;
}

/**
 * Create a console UI helper. All output goes through `output.write` so tests
 * can capture it and `--quiet`-style streams are easy to add later.
 *
 * @param {{yes?: boolean, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, env?: object}} [options]
 */
export function createUi({ yes = false, input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const color = colorsEnabled(output, env);
  const write = (line = '') => {
    output.write(`${line}\n`);
  };

  const ui = {
    yes: Boolean(yes),
    output,
    input,
    color,
    isInteractive() {
      return Boolean(output && output.isTTY && input && input.isTTY !== false);
    },
    write,
    banner(text) {
      write(paint(text, 'bold', color));
    },
    step(stage, detail) {
      write(
        `${paint(`[${formatClock()}]`, 'dim', color)} ${paint('▶', 'cyan', color)} ${paint(stage, 'bold', color)}${detail ? ` — ${detail}` : ''}`,
      );
    },
    info(message) {
      write(message);
    },
    ok(message) {
      write(`${paint('✓', 'green', color)} ${message}`);
    },
    warn(message) {
      write(`${paint('!', 'yellow', color)} ${message}`);
    },
    error(message) {
      write(`${paint('✗', 'red', color)} ${message}`);
    },
    result(label, message) {
      write(`  ${paint('↳', 'dim', color)} ${label}: ${message}`);
    },
    blank() {
      write('');
    },
    /**
     * Ask a free-text question. Requires an interactive TTY unless the UI was
     * constructed in --yes mode (in which case it throws, because free-text
     * answers cannot be auto-approved).
     */
    async askLine(promptText) {
      if (!output.isTTY) {
        throw new HumanInputError(
          'Human input is required, but this session is not interactive (no TTY). ' +
            'Run the command in a terminal, or pass --yes / set gates.plan and gates.commit to "auto" in harness.config.json.',
        );
      }
      const rl = readline.createInterface({ input, output });
      try {
        return (await rl.question(promptText)).trim();
      } finally {
        rl.close();
      }
    },
    /**
     * Yes/no confirmation. Returns true immediately when --yes was passed.
     */
    async confirm(promptText, { defaultYes = false } = {}) {
      if (yes) return true;
      if (!output.isTTY) {
        throw new HumanInputError(
          'Human approval is required, but this session is not interactive (no TTY). ' +
            'Run the command in a terminal, or pass --yes / set gates.plan and gates.commit to "auto" in harness.config.json.',
        );
      }
      const rl = readline.createInterface({ input, output });
      try {
        const suffix = defaultYes ? '[Y/n]' : '[y/N]';
        const answer = (await rl.question(`${promptText} ${suffix} `)).trim().toLowerCase();
        if (!answer) return defaultYes;
        return answer === 'y' || answer === 'yes';
      } finally {
        rl.close();
      }
    },
  };
  return ui;
}

/** Print a plan and plan-review summary for the human plan gate. */
export function printPlanForApproval(ui, plan, review) {
  ui.blank();
  ui.banner(`Plan: ${plan.title}`);
  ui.info(plan.summary);
  ui.blank();
  plan.phases.forEach((phase, i) => {
    ui.banner(`  Phase ${i + 1}: ${phase.title}`);
    ui.info(`    ${phase.description}`);
    ui.info(`    Acceptance (${phase.acceptance.length}):`);
    for (const criterion of phase.acceptance) ui.info(`      - ${criterion}`);
    if (phase.checks?.length) {
      ui.info(`    Checks: ${phase.checks.map((c) => `\`${c}\``).join(', ')}`);
    } else {
      ui.info('    Checks: (none)');
    }
  });
  if (review) {
    ui.blank();
    ui.info(`Plan reviewer verdict: ${review.verdict}${review.summary ? ` — ${review.summary}` : ''}`);
    for (const issue of review.issues || []) {
      ui.info(
        `  - [${issue.severity}] ${issue.phase ? `phase ${issue.phase}: ` : ''}${issue.issue}${issue.suggestion ? ` (suggestion: ${issue.suggestion})` : ''}`,
      );
    }
  }
  ui.blank();
}
