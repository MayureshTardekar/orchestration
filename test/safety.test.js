import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeGitRepo, makeTempDir, git, removeDir } from '../test-utils/helpers.js';
import { resolveCommand } from '../src/exec.js';
import { validateAudit } from '../src/schemas.js';
import { addExclude } from '../src/git.js';

test('Windows copied environment supports arbitrary PATH casing', { skip: process.platform !== 'win32' }, () => {
  assert.equal(resolveCommand('node', { path: path.dirname(process.execPath) }), process.execPath);
});

test('audit requires actual criteria and all must pass before approval', () => {
  const c = { criterion:'A', evidence:'See test', met:true };
  for (const criteria of [[c,c], [c,{...c,criterion:'B',met:false}]]) {
    assert.equal(validateAudit({ verdict:'approve', summary:'Done', criteria }, {acceptance:['A','B']}).ok,false);
  }
});

test('linked worktrees ignore local transcripts', async () => {
  const {repo,cleanup}=makeGitRepo();
  const other=makeTempDir();
  try {
    git(repo,['worktree','add','-b','other',other]);
    assert.equal((await addExclude(other)).ok,true);
    fs.mkdirSync(path.join(other,'.harness'));
    fs.writeFileSync(path.join(other,'.harness','agent-talk.md'),'private');
    assert.equal(git(other,['status','--porcelain']),'');
  } finally {removeDir(other);cleanup();}
});
