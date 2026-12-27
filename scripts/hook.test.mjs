import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'normalize.mjs');
const SKILL_DIR = dirname(dirname(SCRIPT));

// The hook's check compares the co-author with the agent session that runs
// git commit, so the tests must not inherit the session of whoever runs them.
const SIGNAL_NAMES = new Set(JSON.parse(readFileSync(join(SKILL_DIR, 'references', 'detect.json'), 'utf8')).agents.flatMap((signal) => signal.env));
const NO_SESSION = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SIGNAL_NAMES.has(name.toUpperCase())));

function run(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd });
}

// The hook is a POSIX shell script, so exercising it needs a shell. Node on
// Windows cannot spawn the MSYS path `command -v bash` reports, so it is
// converted through cygpath where that exists.
const bashProbe = spawnSync('bash', ['-c', 'p=$(command -v bash) && command -v cygpath >/dev/null 2>&1 && p=$(cygpath -w "$p"); printf %s "$p"']);
const bash = bashProbe.status === 0 ? bashProbe.stdout.toString().trim() : null;
const canRunHooks = Boolean(bash);

// git runs hooks with the working directory set to the repository, so the
// tests do the same.
function runHook(path, msgPath, env) {
  return spawnSync(bash, [path, msgPath], { encoding: 'utf8', env: env ?? process.env, cwd: repo });
}

const BAD = 'feat: x\n\nBody.\n\nCo-authored-by: Prime Agent <noreply@github.com>\n';
const MISPLACED = 'fix: x\n\nCo-authored-by: Trae <trae-agent@users.noreply.github.com>\n\nBody.\n';
// A WorkBuddy session that credits DeepSeek Harness, the agent its model is named after.
const OTHER_HOST = 'chore: x\n\nCo-authored-by: DeepSeek Harness <noreply@deepseek.com>\nAssisted-by: DeepSeek Harness:deepseek-v4.1-flash\n';

describe('hook', () => {
  let repo;
  let gitDir;

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'hook-test-'));
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
    spawnSync('git', ['-C', repo, 'config', 'user.email', 't@example.com']);
    spawnSync('git', ['-C', repo, 'config', 'user.name', 't']);
    gitDir = spawnSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir']).stdout.toString().trim();
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  const msg = (name, text) => {
    const path = join(gitDir, name);
    writeFileSync(path, text, 'utf8');
    return path;
  };

  // git runs hooks with the working directory set to the repository, so the
  // tests do the same.
  const runHook = (path, msgPath, env) => spawnSync(bash, [path, msgPath], { encoding: 'utf8', env: env ?? NO_SESSION, cwd: repo });

  test('install writes a marked executable hook', () => {
    const r = run(['hook', '--install'], repo);
    assert.equal(r.status, 0, r.stderr);
    const hook = join(gitDir, 'hooks', 'commit-msg');
    const text = readFileSync(hook, 'utf8');
    assert.match(text, /^#!\/bin\/sh\n# ai-commit-trailer commit-msg hook/m);
    assert.match(text, /check --message "\$msg"/);
    assert.match(text, /fix --message "\$msg" --write/);
    chmodSync(hook, 0o755);
  });

  test('a failing message blocks the commit', { skip: !canRunHooks }, () => {
    const hook = join(gitDir, 'hooks', 'commit-msg');
    const path = msg('COMMIT_EDITMSG', BAD);
    const r = runHook(hook, path);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /misattributed-identity/);
    assert.equal(readFileSync(path, 'utf8'), BAD, 'a message check cannot repair must stay as written');
  });

  test('fix repairs a misplaced trailer before the check', { skip: !canRunHooks }, () => {
    const hook = join(gitDir, 'hooks', 'commit-msg');
    const path = msg('COMMIT_EDITMSG', MISPLACED);
    const r = runHook(hook, path);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(readFileSync(path, 'utf8'), /\n\nCo-authored-by: Trae <trae-agent@users\.noreply\.github\.com>\n$/);
  });

  test('--strict blocks a commit that credits another agent than the session', { skip: !canRunHooks }, () => {
    assert.equal(run(['hook', '--install', '--strict'], repo).status, 0);
    const hook = join(gitDir, 'hooks', 'commit-msg');
    chmodSync(hook, 0o755);
    const path = msg('COMMIT_EDITMSG', OTHER_HOST);
    const r = runHook(hook, path, { ...NO_SESSION, WORKBUDDY_PRODUCT_NAME: 'WorkBuddy AI' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /session-host-mismatch .*checked in a WorkBuddy session, but the AI co-author is DeepSeek Harness/);
    assert.equal(readFileSync(path, 'utf8'), OTHER_HOST, 'a message check cannot repair must stay as written');
  });

  test('--warn reports but lets the commit through', { skip: !canRunHooks }, () => {
    assert.equal(run(['hook', '--install', '--warn', '--no-fix'], repo).status, 0);
    const hook = join(gitDir, 'hooks', 'commit-msg');
    assert.match(readFileSync(hook, 'utf8'), /# normalization skipped at install time/);
    const path = msg('COMMIT_EDITMSG', BAD);
    const r = runHook(hook, path);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /misattributed-identity/);
    assert.equal(readFileSync(path, 'utf8'), BAD);
  });

  test('a non-UTF-8 commit encoding skips the hook entirely', { skip: !canRunHooks }, () => {
    spawnSync('git', ['-C', repo, 'config', 'i18n.commitEncoding', 'UTF-16']);
    const hook = join(gitDir, 'hooks', 'commit-msg');
    const path = msg('COMMIT_EDITMSG', BAD);
    assert.equal(runHook(hook, path).status, 0);
    assert.equal(readFileSync(path, 'utf8'), BAD);
    spawnSync('git', ['-C', repo, 'config', '--unset', 'i18n.commitEncoding']);
  });

  test('a missing node or skill lets the commit through', { skip: !canRunHooks }, () => {
    const hook = join(gitDir, 'hooks', 'commit-msg');
    const path = msg('COMMIT_EDITMSG', BAD);
    const bare = { ...NO_SESSION, PATH: '' };
    assert.equal(runHook(hook, path, bare).status, 0);
    assert.equal(runHook(hook, join(repo, 'no-such-msg'), bare).status, 0);
  });

  test('install refuses a foreign hook, uninstall removes only ours', () => {
    const hook = join(gitDir, 'hooks', 'commit-msg');
    writeFileSync(hook, '#!/bin/sh\n# someone else\nexit 0\n', 'utf8');
    const refused = run(['hook', '--install'], repo);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /refusing to overwrite/);
    assert.match(readFileSync(hook, 'utf8'), /someone else/);
    assert.equal(run(['hook', '--uninstall'], repo).status, 2, 'a foreign hook is not uninstalled');
    assert.equal(existsSync(hook), true);
    rmSync(hook);
    const gone = run(['hook', '--uninstall'], repo);
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /No commit-msg hook/);
    assert.equal(run(['hook', '--install'], repo).status, 0);
    assert.match(readFileSync(hook, 'utf8'), /ai-commit-trailer/);
    assert.equal(run(['hook', '--install'], repo).status, 0, 'reinstalling over our own hook replaces it');
    assert.equal(run(['hook', '--uninstall'], repo).status, 0);
    assert.equal(existsSync(hook), false);
  });

  test('hook outside a repository fails cleanly', () => {
    const outside = mkdtempSync(join(tmpdir(), 'hook-orphan-'));
    try {
      const r = run(['hook', '--install'], outside);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /needs a git repository/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
