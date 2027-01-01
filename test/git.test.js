import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  addExclude,
  branchExists,
  changesSummary,
  commitAll,
  createBranch,
  currentBranch,
  diffNameStatus,
  diffStat,
  gitRoot,
  headCommit,
  isGitRepo,
  logOneline,
  parseStatus,
  repoStatus,
  switchBranch,
  untrackedFiles,
} from '../src/git.js';
import { git, makeGitRepo, makeTempDir, removeDir } from '../test-utils/helpers.js';

function real(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return fs.realpathSync(p);
  }
}

test('isGitRepo / gitRoot / headCommit / currentBranch on a temp repo', async () => {
  const nonRepo = makeTempDir('harness-nonrepo-');
  try {
    assert.equal(await isGitRepo(nonRepo), false);
    assert.equal(await headCommit(nonRepo), null);
  } finally {
    removeDir(nonRepo);
  }

  const { repo, branch, commit, cleanup } = makeGitRepo();
  try {
    assert.equal(await isGitRepo(repo), true);
    assert.equal(real(await gitRoot(repo)), real(repo));
    assert.equal(await headCommit(repo), commit);
    assert.equal(await currentBranch(repo), branch);
    assert.match(commit, /^[0-9a-f]{40}$/);
  } finally {
    cleanup();
  }
});

test('parseStatus handles modified, untracked, renamed and quoted paths', () => {
  const porcelain = [
    ' M src/app.js',
    '?? notes with spaces.md',
    'A  new-file.txt',
    'R  old.txt -> new.txt',
    ' D deleted.txt',
    '',
  ].join('\n');
  const parsed = parseStatus(porcelain);
  assert.equal(parsed.clean, false);
  assert.deepEqual(parsed.entries, [
    { status: ' M', path: 'src/app.js' },
    { status: '??', path: 'notes with spaces.md' },
    { status: 'A ', path: 'new-file.txt' },
    { status: 'R ', path: 'new.txt' },
    { status: ' D', path: 'deleted.txt' },
  ]);
  assert.deepEqual(parseStatus(''), { clean: true, entries: [] });
});

test('repoStatus reports clean and dirty trees', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const clean = await repoStatus(repo);
    assert.equal(clean.clean, true);
    assert.deepEqual(clean.entries, []);

    fs.writeFileSync(path.join(repo, 'README.md'), '# changed\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
    const dirty = await repoStatus(repo);
    assert.equal(dirty.clean, false);
    const paths = dirty.entries.map((e) => e.path).sort();
    assert.deepEqual(paths, ['README.md', 'new.txt']);

    // A non-repo directory surfaces an error instead of throwing.
    const nonRepo = makeTempDir('harness-nonrepo-');
    try {
      const res = await repoStatus(nonRepo);
      assert.equal(res.clean, false);
      assert.ok(res.error);
    } finally {
      removeDir(nonRepo);
    }
  } finally {
    cleanup();
  }
});

test('addExclude adds .harness/ to .git/info/exclude once and keeps status clean', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const first = await addExclude(repo, '.harness/');
    assert.equal(first.ok, true);
    assert.equal(first.added, true);
    assert.ok(fs.existsSync(first.file));
    assert.match(fs.readFileSync(first.file, 'utf8'), /^\.harness\/$/m);

    const second = await addExclude(repo, '.harness/');
    assert.equal(second.ok, true);
    assert.equal(second.added, false);
    const lines = fs
      .readFileSync(second.file, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() === '.harness/');
    assert.equal(lines.length, 1);

    // Run artifacts under .harness/ are ignored and don't dirty the repo.
    fs.mkdirSync(path.join(repo, '.harness', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.harness', 'runs', 'r1', 'state.json'), '{}\n');
    const status = await repoStatus(repo);
    assert.equal(status.clean, true);
    assert.deepEqual(await untrackedFiles(repo), []);
    // The exclude file itself lives inside .git and is not tracked.
    assert.equal((await repoStatus(repo)).clean, true);
  } finally {
    cleanup();
  }
});

test('branchExists / createBranch / switchBranch', async () => {
  const { repo, branch, cleanup } = makeGitRepo();
  try {
    assert.equal(await branchExists(repo, 'harness/test-run'), false);
    const created = await createBranch(repo, 'harness/test-run');
    assert.equal(created.ok, true);
    assert.equal(await currentBranch(repo), 'harness/test-run');
    assert.equal(await branchExists(repo, 'harness/test-run'), true);

    const dup = await createBranch(repo, 'harness/test-run');
    assert.equal(dup.ok, false);
    assert.match(dup.error, /already exists/);

    const switched = await switchBranch(repo, branch);
    assert.equal(switched.ok, true);
    assert.equal(await currentBranch(repo), branch);

    const missing = await switchBranch(repo, 'does-not-exist');
    assert.equal(missing.ok, false);
    assert.ok(missing.error);
  } finally {
    cleanup();
  }
});

test('diff helpers, changesSummary, commitAll and logOneline', async () => {
  const { repo, commit, cleanup } = makeGitRepo();
  try {
    fs.writeFileSync(path.join(repo, 'README.md'), '# Test repo\n\nmore text\n');
    fs.writeFileSync(path.join(repo, 'added.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'hello\n');

    assert.match(await diffStat(repo), /README\.md/);
    assert.match(await diffNameStatus(repo), /M\tREADME\.md/);
    assert.deepEqual(await untrackedFiles(repo), ['added.js', 'untracked.txt']);

    const summary = await changesSummary(repo);
    assert.match(summary, /README\.md/);
    assert.match(summary, /## Changed files \(name-status\)/);
    assert.match(summary, /M\tREADME\.md/);
    assert.match(summary, /## Untracked files \(not yet added\)/);
    assert.match(summary, /A\tadded\.js/);
    assert.match(summary, /A\tuntracked\.txt/);

    const committed = await commitAll(repo, 'harness(test): phase 1 - add stuff');
    assert.equal(committed.ok, true);
    assert.match(committed.commit, /^[0-9a-f]{40}$/);
    assert.notEqual(committed.commit, commit);
    assert.equal((await repoStatus(repo)).clean, true);
    assert.equal(await logOneline(repo, '-1'), `${committed.commit.slice(0, 7)} harness(test): phase 1 - add stuff`);

    // Nothing to commit -> clear failure.
    const nothing = await commitAll(repo, 'empty commit');
    assert.equal(nothing.ok, false);
    assert.match(nothing.error, /git commit failed/);
  } finally {
    cleanup();
  }
});

test('changesSummary handles a clean working tree', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    const summary = await changesSummary(repo);
    assert.match(summary, /\(no tracked changes\)/);
    assert.doesNotMatch(summary, /Untracked files/);
    assert.equal(await diffStat(repo), '');
    assert.equal(await diffNameStatus(repo), '');
  } finally {
    cleanup();
  }
});

test('commitAll failure reports git commit failure', async () => {
  const { repo, cleanup } = makeGitRepo();
  try {
    // A failing pre-commit hook deterministically makes the commit fail on
    // every platform (hooks run through git's bundled sh on Windows).
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "pre-commit says no" >&2\nexit 1\n');
    if (process.platform !== 'win32') fs.chmodSync(hook, 0o755);
    fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
    const res = await commitAll(repo, 'should fail');
    assert.equal(res.ok, false);
    assert.match(res.error, /git commit failed/);
    assert.equal((await repoStatus(repo)).clean, false);
  } finally {
    cleanup();
  }
});
