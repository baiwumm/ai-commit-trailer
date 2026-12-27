import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, detectAgent, detectHost } from './normalize.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'normalize.mjs');
const registry = loadRegistry();
const signals = JSON.parse(readFileSync(join(dirname(SCRIPT), '..', 'references', 'detect.json'), 'utf8')).agents;

// A child process needs little. Starting from an almost empty environment
// keeps the tests honest when they run inside an agent session of their own.
const KEEP = new Set(['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATHEXT']);
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([name]) => KEEP.has(name.toUpperCase())));

function run(args, vars = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...CLEAN, ...vars } });
}

function capture() {
  const out = [];
  const err = [];
  return { out, err, say: (line) => out.push(line), warn: (line) => err.push(line) };
}

const detect = (opts, vars, io = capture()) => ({ code: detectHost({ model: undefined, json: false, ...opts }, vars, registry, io.say, io.warn), out: io.out.join('\n'), err: io.err.join('\n') });

// --- the signal file ---

describe('references/detect.json', () => {
  test('lists one registry identity, at least one variable and one source per entry', () => {
    for (const signal of signals) {
      const agent = registry.find((a) => a.id === signal.id);
      assert.ok(agent, `${signal.id} is a registry id`);
      assert.ok(Array.isArray(signal.env) && signal.env.length > 0, `${signal.id} lists variables`);
      assert.ok(Array.isArray(signal.sources) && signal.sources.length > 0, `${signal.id} cites a source`);
    }
  });

  test('gives every variable to one host only, as an upper-case name', () => {
    const seen = new Map();
    for (const signal of signals) {
      for (const name of signal.env) {
        assert.match(name, /^[A-Z][A-Z0-9_]*$/, name);
        assert.equal(seen.get(name), undefined, `${name} is listed under ${seen.get(name)} and ${signal.id}`);
        seen.set(name, signal.id);
      }
    }
  });

  test('never relies on a name that another host sets as well', () => {
    // ZCode sets CLAUDE_PROJECT_DIR and CLAUDE_CODE_SESSION_ID with its own values; Grok Build documents CLAUDE_PROJECT_DIR for hooks;
    // OpenCode, Crush, Goose and Hermes Agent all set AGENT or AI_AGENT to their own name, and detect does not read values.
    const listed = signals.flatMap((signal) => signal.env);
    for (const shared of ['CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'GEMINI_PROJECT_DIR', 'AGENT', 'AI_AGENT']) assert.ok(!listed.includes(shared), shared);
  });

  test('keeps WorkBuddy on WORKBUDDY_ names only, because its sessions set CodeBuddy names too', () => {
    // Observed 2026-12-25: a WorkBuddy command carried CODEBUDDY_HOST, CODEBUDDY_ENV_FILE and more, so those names cannot tell the two hosts apart.
    for (const name of signals.find((signal) => signal.id === 'workbuddy').env) assert.match(name, /^WORKBUDDY_/, name);
  });
});

// --- detection ---

describe('detectAgent', () => {
  const table = [{ id: 'one', env: ['ONE_ID', 'ONE_DIR'] }, { id: 'two', env: ['TWO_ID'] }];

  test('reports each signal whose variable is set, with the names that matched', () => {
    assert.deepEqual(detectAgent({ ONE_DIR: '/repo', UNRELATED: 'x' }, table), [{ id: 'one', via: ['ONE_DIR'] }]);
    assert.deepEqual(detectAgent({ ONE_ID: 'a', ONE_DIR: '/repo', TWO_ID: 'b' }, table), [
      { id: 'one', via: ['ONE_ID', 'ONE_DIR'] },
      { id: 'two', via: ['TWO_ID'] },
    ]);
  });

  test('treats an empty value as unset', () => {
    assert.deepEqual(detectAgent({ ONE_ID: '', TWO_ID: undefined }, table), []);
  });
});

describe('detectHost', () => {
  const zcode = { ZCODE_SESSION_ID: 's', ZCODE_PROJECT_DIR: '/repo' };

  test('prints the trailers of the one agent whose variable is set, and its caveats', () => {
    const { code, out, err } = detect({ model: 'GLM-5.4' }, zcode);
    assert.equal(code, 0);
    assert.equal(out, 'Co-authored-by: ZCode <noreply@zcode.ai>\nAssisted-by: ZCode:GLM-5.4');
    assert.match(err, /ZCode's email is not linked to a GitHub account/);
  });

  test('asks for the model instead of guessing it, like resolve does', () => {
    const { code, out, err } = detect({}, { CLAUDECODE: '1' });
    assert.equal(code, 0);
    assert.equal(out, 'Co-authored-by: Claude <noreply@anthropic.com>');
    assert.equal(err, '# add the disclosure line: Assisted-by: Claude:<model> — the model name comes from the user or the UI; ask when unknown, never guess');
  });

  test('maps a host to the identity its surface writes', () => {
    // Copilot CLI writes the Copilot bot identity, not the older GitHub Copilot one.
    assert.equal(detect({}, { COPILOT_CLI: '1' }).out, 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
    assert.equal(detect({}, { GEMINI_CLI_IN_SHELL: '1' }).out, 'Co-authored-by: Gemini <noreply@google.com>');
    assert.equal(detect({}, { CODEX_TOOL_CALL_ID: 'call_1' }).out, 'Co-authored-by: Codex <noreply@openai.com>');
    for (const [vars, line] of [
      [{ OPENCODE: '1' }, 'Co-authored-by: OpenCode <noreply@opencode.ai>'],
      [{ QWEN_CODE: '1' }, 'Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>'],
      [{ CRUSH: '1' }, 'Co-authored-by: Crush <crush@charm.land>'],
      [{ GOOSE_TERMINAL: '1' }, 'Co-authored-by: Goose <noreply+goose@block.xyz>'],
      [{ HERMES_TURN_LINEAGE: '1' }, 'Co-authored-by: Hermes Agent <noreply@nousresearch.com>'],
      [{ OPENCLAW_SHELL: 'exec' }, 'Co-authored-by: OpenClaw <bot@openclaw.ai>'],
      [{ PI_SESSION_ID: 's' }, 'Co-authored-by: pi <noreply@pi.dev>'],
      [{ CLINE_ACTIVE: 'true' }, 'Co-authored-by: Cline <noreply@cline.bot>'],
      [{ ROO_ACTIVE: 'true' }, 'Co-authored-by: Roo Code <noreply@roocode.com>'],
      [{ WORKBUDDY_PRODUCT_NAME: 'WorkBuddy AI' }, 'Co-authored-by: WorkBuddy <noreply@workbuddy.cn>'],
    ]) {
      assert.equal(detect({}, vars).out, line, Object.keys(vars)[0]);
    }
  });

  test('reports a human terminal as no agent and exits 1', () => {
    const { code, out, err } = detect({}, { PATH: '/bin', TERM: 'xterm' });
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /^No agent session is detected: no variable listed in references\/detect\.json is set\./);
  });

  test('refuses to pick between two visible sessions and exits 2', () => {
    const { code, out, err } = detect({}, { CLAUDECODE: '1', COPILOT_CLI: '1' });
    assert.equal(code, 2);
    assert.equal(out, '');
    assert.match(err, /Several agent sessions are visible[\s\S]*Claude \(CLAUDECODE\)\n\s+Copilot \(COPILOT_CLI\)\nName the agent that ran the session with `resolve <product>` instead of guessing\./);
  });

  test('--json returns the decision as data', () => {
    assert.equal(detect({ json: true }, zcode).out, JSON.stringify({ status: 'detected', matches: [{ id: 'zcode', via: ['ZCODE_SESSION_ID', 'ZCODE_PROJECT_DIR'] }] }, null, 2));
    const none = detect({ json: true }, {});
    assert.equal(none.code, 1);
    assert.equal(none.out, JSON.stringify({ status: 'none', matches: [] }, null, 2));
    const both = detect({ json: true }, { CLAUDECODE: '1', COPILOT_CLI: '1' });
    assert.equal(both.code, 2);
    assert.equal(JSON.parse(both.out).status, 'ambiguous');
  });

  test('fails on a signal that names no registry entry', () => {
    const io = capture();
    const code = detectHost({ model: undefined, json: false }, { GHOST_ID: '1' }, registry, io.say, io.warn, [{ id: 'ghost', env: ['GHOST_ID'] }]);
    assert.equal(code, 2);
    assert.deepEqual(io.out, []);
    assert.deepEqual(io.err, ['references/detect.json lists "ghost", which is not in the registry.']);
  });
});

// --- CLI ---

describe('detect CLI', () => {
  test('prints the trailers for the session it runs in', () => {
    const r = run(['detect', '--model', 'GLM-5.4'], { ZCODE_SESSION_ID: 's' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'Co-authored-by: ZCode <noreply@zcode.ai>\nAssisted-by: ZCode:GLM-5.4\n');
  });

  test('exits 1 without output when no session variable is set', () => {
    const r = run(['detect']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /No agent session is detected/);
  });

  test('exits 2 on an unexpected argument', () => {
    const r = run(['detect', 'Warp'], { ZCODE_SESSION_ID: 's' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Unexpected argument: Warp/);
  });
});
