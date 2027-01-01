import fs from 'node:fs';
import path from 'node:path';

export function nowIso(date = new Date()) {
  return date.toISOString();
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepClone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/**
 * Recursively merge plain objects. Arrays and scalars from `override` replace
 * the base value. `undefined` values are ignored.
 */
export function deepMerge(base, override) {
  if (override === undefined) return deepClone(base);
  if (!isPlainObject(base) || !isPlainObject(override)) return deepClone(override);
  const out = deepClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = deepClone(value);
    }
  }
  return out;
}

export function slugify(text, maxWords = 4, maxLength = 40) {
  const words = String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const slug = words.slice(0, maxWords).join('-').slice(0, maxLength).replace(/-+$/g, '');
  return slug || 'run';
}

/** Local-time stamp: YYYYMMDD-HHmmss */
export function formatStamp(date = new Date()) {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

export function newRunId(goal, date = new Date()) {
  return `${formatStamp(date)}-${slugify(goal)}`;
}

export function formatClock(date = new Date()) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function truncateTail(text, max = 4000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `...[truncated ${s.length - max} chars]...\n` + s.slice(-max);
}

export function truncateHead(text, max = 4000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n...[truncated ${s.length - max} chars]...`;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
}

export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${pad2(rem)}s`;
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function uniqueStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}
