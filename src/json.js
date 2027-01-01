/**
 * Robust extraction of a JSON value from an LLM response that may contain
 * prose, markdown fences, or several candidate objects.
 */

export class JsonExtractError extends Error {
  constructor(message, snippet = '') {
    super(message);
    this.name = 'JsonExtractError';
    this.snippet = snippet;
  }
}

export function previewText(text, max = 240) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max) + '…';
}

function tryParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Find the index of the `}` matching the `{` at `start`, respecting strings
 * and escapes. Returns -1 when unbalanced.
 */
export function findMatchingBrace(text, start) {
  if (text[start] !== '{') return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extract a JSON value from arbitrary text.
 *
 * Order of attempts:
 *   1. Markdown code fences (last valid one wins).
 *   2. The whole trimmed text.
 *   3. Balanced top-level `{...}` candidates scanned left to right
 *      (the last valid candidate wins).
 *
 * @param {string} input
 * @returns {unknown}
 * @throws {JsonExtractError}
 */
export function extractJson(input) {
  const text = String(input ?? '');
  if (!text.trim()) {
    throw new JsonExtractError('Empty response; expected a JSON object', '');
  }

  // 1. Fenced blocks, last to first.
  const fenceRe = /```[ \t]*(?:jsonc?|json)?[ \t]*\r?\n([\s\S]*?)```/gi;
  const blocks = [];
  let match;
  while ((match = fenceRe.exec(text)) !== null) blocks.push(match[1]);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = tryParse(blocks[i].trim());
    if (parsed.ok) return parsed.value;
  }

  // 2. Whole text.
  const whole = tryParse(text.trim());
  if (whole.ok) return whole.value;

  // 3. Balanced brace scan.
  const candidates = [];
  let start = text.indexOf('{');
  while (start !== -1) {
    const end = findMatchingBrace(text, start);
    if (end === -1) {
      start = text.indexOf('{', start + 1);
      continue;
    }
    const parsed = tryParse(text.slice(start, end + 1));
    if (parsed.ok) {
      candidates.push(parsed.value);
      // Skip nested `{` inside a successfully parsed object.
      start = text.indexOf('{', end + 1);
    } else {
      start = text.indexOf('{', start + 1);
    }
  }
  if (candidates.length > 0) return candidates[candidates.length - 1];

  throw new JsonExtractError(
    'Could not find a valid JSON object in the response',
    previewText(text),
  );
}
