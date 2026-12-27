import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, copyFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, resolveAgent, classifyCoAuthor, checkMessage, fixMessage, sessionHost } from './normalize.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'normalize.mjs');
const registry = loadRegistry();
const signals = JSON.parse(readFileSync(join(dirname(SCRIPT), '..', 'references', 'detect.json'), 'utf8')).agents;

// check --message compares the co-author with the agent session that runs it,
// so a child process must not inherit the session of whoever runs the tests.
const SIGNAL_NAMES = new Set(signals.flatMap((signal) => signal.env));
const NO_SESSION = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SIGNAL_NAMES.has(name.toUpperCase())));

function run(args, input, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8', env: NO_SESSION, ...opts });
}

const T = 'trae-agent@users.noreply.github.com';
const CLEAN = `feat: x\n\nBody.\n\nCo-authored-by: Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`;

// --- registry-driven unit tests (no subprocess) ---

// One product may write several GitHub identities; these names are shared by
// design and resolve ambiguously on purpose (the trailer email decides).
const SHARED_NAMES = new Set(['copilot', 'github copilot']);

test('every canonical name resolves uniquely to its own entry', () => {
  for (const agent of registry) {
    const { agent: hit, ambiguous } = resolveAgent(agent.name, '', registry);
    if (SHARED_NAMES.has(agent.name.toLowerCase())) {
      assert.ok(ambiguous, `${agent.name} is expected to be shared and ambiguous`);
    } else {
      assert.equal(hit?.id, agent.id, `${agent.name} -> ${hit?.id ?? 'nothing'}${ambiguous ? ' (ambiguous)' : ''}`);
    }
  }
});

test('every alias matches at least its own entry', () => {
  for (const agent of registry) {
    for (const alias of agent.aliases) {
      const matches = registry.filter((a) => a.aliases.includes(alias) || a.regexes.some((re) => re.test(alias)));
      assert.ok(matches.some((m) => m.id === agent.id), `${agent.id} alias ${alias}`);
    }
  }
});

test('the github noreply login decides human-likeness, not the domain', () => {
  const human = classifyCoAuthor('Jules <jules.dupont@users.noreply.github.com>', registry);
  assert.equal(human.humanLike, true, 'a personal users.noreply address is not the bot');
  const botVariant = classifyCoAuthor('Devin <devin-ai-integration[bot]@users.noreply.github.com>', registry);
  assert.equal(botVariant.humanLike, false, 'the login-only bot form is still the bot');
  const vendorVariant = classifyCoAuthor('Claude <claude@anthropic.com>', registry);
  assert.equal(vendorVariant.humanLike, false, 'a same-vendor-domain address is a variant');
});

test('a known email resolves even under an unknown display name', () => {
  for (const [name, email, id] of [
    ['Sonnet 4.5', 'noreply@anthropic.com', 'claude-code'],
    ['GPT-5', 'noreply@openai.com', 'codex'],
    ['Trae SOLO', T, 'trae'],
    ['Devin', 'noreply@cognition.ai', 'devin'],
  ]) {
    const { agent } = classifyCoAuthor(`${name} <${email}>`, registry);
    assert.equal(agent?.id, id, `${name} <${email}>`);
  }
});

// --- CLI: check --message ---

test('check passes a clean message', () => {
  const r = run(['check', '--message', '-'], CLEAN);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /OK/);
});

test('check errors on missing email', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: ZCode\n');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing-email/);
});

test('check lists candidates when an ambiguous name has no email', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot\n');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing-email/);
  assert.match(r.stdout, /candidates: GitHub Copilot <copilot@github\.com> or Copilot <223556219\+Copilot@users\.noreply\.github\.com>/);
});

test('check errors on malformed email', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: ZCode <agent@zcode>\n');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /invalid-email/);
});

test('check errors on an empty co-author value', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nSigned-off-by: H <h@example.com>\nCo-authored-by:\n');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing-email/);
});

test('check errors on a co-author outside the final trailer block', () => {
  const r = run(['check', '--message', '-'], `fix: x\nBody\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not-in-trailer-block/);
});

test('check errors when trailers are glued to the subject line', () => {
  // git interpret-trailers treats this as having no trailer block; so must we.
  const r = run(['check', '--message', '-'], `fix: x\nCo-authored-by: Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not-in-trailer-block/);
});

test('check accepts a colon without a following space, like git', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nCo-authored-by:Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /OK/);
});

test('check accepts folded continuation lines inside the trailer block', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nSigned-off-by: H <h@example.com>\n  folded continuation\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /missing-assisted-by/);
});

test('check warns on non-canonical name even when the email matches', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nCo-authored-by: Trae Agent <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /non-canonical-name/);
});

test('check warns possible-human instead of suggesting a rewrite', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Claude <claude.dupont@example.com>\n');
  assert.match(r.stdout, /possible-human/);
  assert.doesNotMatch(r.stdout, /non-canonical-email/);
});

test('check keeps a human on the shared noreply domain out of the rewrite path', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Jules <jules.dupont@users.noreply.github.com>\n');
  assert.match(r.stdout, /possible-human/);
  assert.doesNotMatch(r.stdout, /google-labs-jules/);
});

test('check warns ambiguous-identity without guessing between identities', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot <copilot.person@gmail.com>\n');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /ambiguous-identity/);
  assert.doesNotMatch(r.stdout, /possible-human/);
});

test('check warns when an AI co-author has no Assisted-by', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /missing-assisted-by/);
});

test('--require-assisted-by makes the missing disclosure an error', () => {
  const r = run(['check', '--message', '-', '--require-assisted-by'], `fix: x\n\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing-assisted-by/);
});

test('check flags an Assisted-by value without host:model, without a second mismatch warning', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Qoder <noreply@qoder.com>\nAssisted-by: Qoder\n');
  assert.match(r.stdout, /assisted-by-format/);
  assert.doesNotMatch(r.stdout, /assisted-by-host-mismatch/);
});

test('check reports dependency bots as info, not warnings', () => {
  const msg = 'fix: x\n\nCo-authored-by: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>\n';
  const plain = run(['check', '--message', '-'], msg);
  assert.equal(plain.status, 0);
  assert.doesNotMatch(plain.stdout, /unknown-agent/);
  assert.match(run(['check', '--message', '-', '--verbose'], msg).stdout, /known-automation/);
  const strict = run(['check', '--message', '-', '--strict'], msg);
  assert.equal(strict.status, 0);
  assert.doesNotMatch(strict.stdout, /missing-assisted-by/);
  const renovate = run(['check', '--message', '-', '--verbose'], 'fix: x\n\nCo-authored-by: renovate[bot] <renovate[bot]@users.noreply.github.com>\n');
  assert.match(renovate.stdout, /known-automation/);
});

test('check flags an Assisted-by host that matches no AI co-author', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nCo-authored-by: Trae <${T}>\nAssisted-by: Claude Code:Opus\n`);
  assert.match(r.stdout, /assisted-by-host-mismatch/);
});

// --- the agent session that runs the check ---

// A WorkBuddy session driven by a DeepSeek model that credits DeepSeek Harness:
// the host taken from the model or from an earlier commit, not from the session.
const IN_WORKBUDDY = { WORKBUDDY_PRODUCT_NAME: 'WorkBuddy AI' };
const WRONG_HOST = 'chore: x\n\nCo-authored-by: DeepSeek Harness <noreply@deepseek.com>\nAssisted-by: DeepSeek Harness:deepseek-v4.1-flash\n';
const OWN_HOST = 'chore: x\n\nCo-authored-by: WorkBuddy <noreply@workbuddy.cn>\nAssisted-by: WorkBuddy:DeepSeek-V4.1-Flash\n';

test('check --message compares the co-author with the agent session that runs it', () => {
  const env = { ...NO_SESSION, ...IN_WORKBUDDY };
  const r = run(['check', '--message', '-'], WRONG_HOST, { env });
  assert.equal(r.status, 0, 'a warning on its own does not fail the check');
  assert.match(r.stdout, /warn\s+session-host-mismatch\s+stdin — this message is checked in a WorkBuddy session, but the AI co-author is DeepSeek Harness; the trailer names the product that ran the session \(WorkBuddy <noreply@workbuddy\.cn>\)/);
  assert.equal(run(['check', '--message', '-', '--strict'], WRONG_HOST, { env }).status, 1, '--strict fails on it');
  const own = run(['check', '--message', '-'], OWN_HOST, { env });
  assert.equal(own.status, 0);
  assert.doesNotMatch(own.stdout, /session-host-mismatch/);
});

test('check --message compares only when exactly one session is visible', () => {
  const terminal = run(['check', '--message', '-'], WRONG_HOST);
  assert.equal(terminal.status, 0);
  assert.doesNotMatch(terminal.stdout, /session-host-mismatch/, 'a person\'s terminal and a CI job name no host');
  const nested = run(['check', '--message', '-'], WRONG_HOST, { env: { ...NO_SESSION, ...IN_WORKBUDDY, ZCODE_SESSION_ID: 's' } });
  assert.equal(nested.status, 0);
  assert.doesNotMatch(nested.stdout, /session-host-mismatch/, 'two visible sessions leave the host undecided');
});

test('resolve warns when the session runs another agent', () => {
  const env = { ...NO_SESSION, ...IN_WORKBUDDY };
  const other = run(['resolve', 'DeepSeek Harness', '--model', 'deepseek-v4.1-flash'], undefined, { env });
  assert.equal(other.status, 0, 'the lookup itself is not wrong');
  assert.equal(other.stdout, 'Co-authored-by: DeepSeek Harness <noreply@deepseek.com>\nAssisted-by: DeepSeek Harness:deepseek-v4.1-flash\n');
  assert.match(other.stderr, /# warning: this command runs in a WorkBuddy session, but you asked for DeepSeek Harness; the trailer names the product that ran the session/);
  const own = run(['resolve', 'WorkBuddy', '--model', 'DeepSeek-V4.1-Flash'], undefined, { env });
  assert.equal(own.stdout, 'Co-authored-by: WorkBuddy <noreply@workbuddy.cn>\nAssisted-by: WorkBuddy:DeepSeek-V4.1-Flash\n');
  assert.doesNotMatch(own.stderr, /# warning/);
});

test('sessionHost returns the one visible agent, and nothing otherwise', () => {
  assert.equal(sessionHost({ WORKBUDDY_PRODUCT_NAME: 'WorkBuddy AI', PATH: '/bin' }, signals, registry)?.id, 'workbuddy');
  assert.equal(sessionHost({}, signals, registry), undefined);
  assert.equal(sessionHost({ WORKBUDDY_PRODUCT_NAME: 'x', ZCODE_SESSION_ID: 's' }, signals, registry), undefined, 'several sessions leave the host undecided');
  assert.equal(sessionHost({ GHOST_ID: '1' }, signals, [{ id: 'ghost', env: ['GHOST_ID'] }], registry), undefined, 'a signal without a registry entry names no host');
});

test('checkMessage judges the co-author against the session only where it can', () => {
  const workbuddy = registry.find((a) => a.id === 'workbuddy');
  const harness = registry.find((a) => a.id === 'deepseek-harness');
  const mismatches = (text, host) => checkMessage('stdin', text, registry, { host }).issues.filter(([, code]) => code === 'session-host-mismatch');

  assert.deepEqual(mismatches(WRONG_HOST, workbuddy), [
    ['warn', 'session-host-mismatch', 'stdin — this message is checked in a WorkBuddy session, but the AI co-author is DeepSeek Harness; the trailer names the product that ran the session (WorkBuddy <noreply@workbuddy.cn>)'],
  ]);
  assert.equal(checkMessage('stdin', WRONG_HOST, registry, { host: workbuddy }).failed, false);
  assert.equal(checkMessage('stdin', WRONG_HOST, registry, { host: workbuddy, strict: true }).failed, true);
  assert.equal(mismatches(WRONG_HOST, harness).length, 0, 'the session\'s own agent is no mismatch');
  assert.equal(mismatches(OWN_HOST, workbuddy).length, 0);
  assert.equal(mismatches(`${WRONG_HOST}Co-authored-by: WorkBuddy <noreply@workbuddy.cn>\n`, workbuddy).length, 0, 'the host among several AI co-authors is enough');
  for (const [line, why] of [
    ['Some Agent <agent@unknown.dev>', 'an unregistered agent has no entry to compare'],
    ['Claude <claude.dupont@example.com>', 'a possible human is not an agent'],
  ]) {
    assert.equal(mismatches(`chore: x\n\nCo-authored-by: ${line}\n`, workbuddy).length, 0, why);
  }
  assert.equal(mismatches('chore: x\n\nBody.\n', workbuddy).length, 0, 'a human-only commit');
});

test('check does not demand Assisted-by for human-only co-authors', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Human <human@example.com>\n');
  assert.doesNotMatch(r.stdout, /missing-assisted-by/);
});

// --- unregistered noreply and role mailboxes ---

test('--require-assisted-by demands the disclosure for an unregistered noreply or role mailbox', () => {
  const line = 'Co-authored-by: SomeBot <bot@somebot.dev>';
  const missing = run(['check', '--message', '-', '--require-assisted-by'], `fix: x\n\n${line}\n`);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /missing-assisted-by/);
  assert.match(missing.stdout, /unknown-agent .*role mailbox/);
  const disclosed = run(['check', '--message', '-', '--require-assisted-by'], `fix: x\n\n${line}\nAssisted-by: SomeBot:model\n`);
  assert.equal(disclosed.status, 0);
  assert.doesNotMatch(disclosed.stdout, /missing-assisted-by|host-mismatch/);
  // Without the flag the disclosure is a warning, as for any other AI co-author.
  const plain = run(['check', '--message', '-'], `fix: x\n\n${line}\n`);
  assert.equal(plain.status, 0);
});

test('an unknown personal address is not mistaken for an agent', () => {
  for (const line of ['Human <human@example.com>', 'bors[bot] <bors[bot]@users.noreply.github.com>']) {
    const r = run(['check', '--message', '-', '--require-assisted-by'], `fix: x\n\nCo-authored-by: ${line}\n`);
    assert.equal(r.status, 0, line);
    assert.doesNotMatch(r.stdout, /missing-assisted-by/, line);
  }
});

// --- hosts that share one GitHub identity ---

// The shipped registry may hold no shared identity, so these run on a minimal
// registry in the loaded shape.
function loadedRegistry(entries) {
  return entries.map((agent) => ({
    link: { status: 'unknown', checkedAt: '2026-12-19' },
    ...agent,
    aliases: (agent.aliases ?? []).map((a) => a.toLowerCase()),
    regexes: (agent.patterns ?? []).map((p) => new RegExp(p, 'i')),
    emails: [agent.email, ...(agent.emails ?? [])].map((e) => e.toLowerCase()),
  }));
}
const SHARED = 'cursoragent@cursor.com';
const sharedRegistry = loadedRegistry([
  { id: 'cursor', name: 'Cursor', email: SHARED, aliases: ['cursor', 'cursor agent'], patterns: [] },
  { id: 'grok-build', name: 'Grok Build', email: SHARED, aliases: ['grok', 'grok build'], patterns: [] },
]);

test('a host writing its parent identity keeps its own name and passes the host check', () => {
  const msg = `fix: x\n\nCo-authored-by: Grok Build <${SHARED}>\nAssisted-by: Grok Build:Grok 4.7\n`;
  const { issues, failed } = checkMessage('stdin', msg, sharedRegistry, { requireAssistedBy: true });
  assert.equal(failed, false);
  assert.deepEqual(issues, []);
  assert.equal(classifyCoAuthor(`Cursor Agent <${SHARED}>`, sharedRegistry).agent.id, 'cursor');
  const fixed = fixMessage(`fix: x\n\nCo-authored-by: grok build <${SHARED}>\n`, sharedRegistry);
  assert.match(fixed.text, /Co-authored-by: Grok Build <cursoragent@cursor\.com>/);
});

test('a shared identity whose name selects no host stays ambiguous', () => {
  const msg = `fix: x\n\nCo-authored-by: Sonnet <${SHARED}>\n`;
  const { issues } = checkMessage('stdin', msg, sharedRegistry, {});
  assert.ok(issues.some(([, code]) => code === 'ambiguous-identity'));
  const kept = fixMessage(msg, sharedRegistry);
  assert.equal(kept.text, msg);
  assert.match(kept.notes.join('\n'), /Ambiguous identity/);
});

test('a borrowed address under a name nobody owns falls back to the entry that owns it', () => {
  const borrowed = loadedRegistry([
    { id: 'gemini', name: 'Gemini', email: 'noreply@google.com', aliases: ['gemini'], patterns: [] },
    { id: 'antigravity', name: 'Antigravity', email: 'antigravity@google.com', emails: ['noreply@google.com'], aliases: ['antigravity'], patterns: [] },
  ]);
  assert.equal(classifyCoAuthor('Some Model <noreply@google.com>', borrowed).agent.id, 'gemini');
  assert.equal(classifyCoAuthor('Antigravity <noreply@google.com>', borrowed).agent.id, 'antigravity');
});

// --- role mailboxes under a registry name ---

test('a noreply or role mailbox on another domain is a wrong address, not another author', () => {
  for (const [line, canonical] of [
    ['ZCode <noreply@zcode.dev>', 'ZCode <noreply@zcode.ai>'],
    ['TraeCode <noreply@trae.ai>', 'Trae <trae-agent@users.noreply.github.com>'],
    ['Trae <solo-agent@trae.ai>', 'Trae <trae-agent@users.noreply.github.com>'],
    ['QoderCN <noreply@qoder.cn>', 'Qoder <noreply@qoder.com>'],
  ]) {
    const msg = `fix: x\n\nCo-authored-by: ${line}\n`;
    const checked = run(['check', '--message', '-'], msg);
    assert.match(checked.stdout, /non-canonical-email/, line);
    assert.doesNotMatch(checked.stdout, /possible-human/, line);
    const fixed = run(['fix', '--message', '-'], msg);
    assert.equal(fixed.stdout, `fix: x\n\nCo-authored-by: ${canonical}\n`, line);
  }
});

test('a personal address still keeps a same-named human out of the rewrite path', () => {
  for (const line of ['Trae <trae.young@gmail.com>', 'ZCode <zcode.person@gmail.com>', 'Jules <jules.dupont@users.noreply.github.com>']) {
    const msg = `fix: x\n\nCo-authored-by: ${line}\n`;
    const fixed = run(['fix', '--message', '-'], msg);
    assert.equal(fixed.stdout, msg, line);
    assert.match(fixed.stderr, /possibly a human co-author/, line);
  }
});

// --- addresses registered to someone else's account ---

test('an address registered to someone else\'s account is an error and is never normalized', () => {
  const msg = 'fix: x\n\nCo-authored-by: Prime Agent <noreply@github.com>\nAssisted-by: Prime Agent:x\n';
  const checked = run(['check', '--message', '-'], msg);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /misattributed-identity/);
  assert.match(checked.stdout, /web-flow/);
  const fixed = run(['fix', '--message', '-'], msg);
  assert.equal(fixed.stdout, msg);
  assert.match(fixed.stderr, /Credits the GitHub account web-flow/);
});

// --- link status ---

test('resolve and fix say when a canonical identity is not linked on GitHub', () => {
  const unlinked = run(['resolve', 'Freebuff']);
  assert.match(unlinked.stderr, /not linked to a GitHub account/);
  const linked = run(['resolve', 'Trae']);
  assert.doesNotMatch(linked.stderr, /not linked/);
  const fixed = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Freebuff\n');
  assert.match(fixed.stdout, /Co-authored-by: Freebuff <noreply@freebuff\.com>/);
  assert.match(fixed.stderr, /not linked to a GitHub account/);
});

test('check --verbose reports an unlinked identity on an otherwise canonical message', () => {
  const msg = 'fix: x\n\nCo-authored-by: Freebuff <noreply@freebuff.com>\nAssisted-by: Freebuff:x\n';
  assert.match(run(['check', '--message', '-'], msg).stdout, /^OK/m);
  assert.match(run(['check', '--message', '-', '--verbose'], msg).stdout, /unlinked-identity/);
});

// --- identities that share or borrow an address ---

test('hosts that credit a parent account keep their own name and pass the host check', () => {
  for (const [line, host, model] of [
    ['Grok Build <cursoragent@cursor.com>', 'Grok Build', 'Grok 4.7'],
    ['Antigravity <antigravity@google.com>', 'Antigravity', 'gemini-4-neon'],
  ]) {
    const msg = `fix: x\n\nCo-authored-by: ${line}\nAssisted-by: ${host}:${model}\n`;
    const r = run(['check', '--message', '-', '--require-assisted-by'], msg);
    assert.equal(r.status, 0, line);
    assert.match(r.stdout, /^OK/m, line);
    const fixed = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${line}\n`);
    assert.equal(fixed.stdout, `fix: x\n\nCo-authored-by: ${line}\n`, line);
  }
});

test('fix moves borrowed and older addresses onto the registry identity', () => {
  for (const [line, expected] of [
    ['Antigravity gemini-4-neon <noreply@google.com>', 'Antigravity <antigravity@google.com>'],
    ['Gemini <noreply@google.com>', 'Gemini <noreply@google.com>'],
    ['Zed <zed@zed.dev>', 'Zed <253101093+zed-agent@users.noreply.github.com>'],
    ['Kimi Code <noreply@moonshot.ai>', 'Kimi <noreply@moonshot.cn>'],
    ['QoderCN <noreply@qoder.cn>', 'Qoder <noreply@qoder.com>'],
    ['WorkBuddy <noreply@workbuddy.ai>', 'WorkBuddy <noreply@workbuddy.cn>'],
    ['deepseek-flash <service@deepseek.com>', 'DeepSeek Harness <noreply@deepseek.com>'],
  ]) {
    const fixed = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${line}\n`);
    assert.equal(fixed.stdout, `fix: x\n\nCo-authored-by: ${expected}\n`, line);
  }
});

test('an address variant that resolves to a personal account folds into the canonical one', () => {
  // Same vendor domain: an address variant of the agent, whoever registered it.
  const fixed = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Hermes Agent <hermes@nousresearch.com>\n');
  assert.equal(fixed.stdout, 'fix: x\n\nCo-authored-by: Hermes Agent <noreply@nousresearch.com>\n');
});

test('check warns on an Assisted-by line outside the trailer block', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nAssisted-by: Trae Agent:GLM-4.6\n\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /assisted-by-outside-block/);
  assert.match(r.stdout, /missing-assisted-by/);
});

test('check warns on near-miss attribution keys', () => {
  const spaced = run(['check', '--message', '-'], `fix: x\n\nCo-authored by: Trae <${T}>\n`);
  assert.match(spaced.stdout, /wrong-trailer-key/);
  const glued = run(['check', '--message', '-'], `fix: x\n\nCoauthored-by: Trae <${T}>\n`);
  assert.match(glued.stdout, /wrong-trailer-key/);
  const dco = run(['check', '--message', '-'], 'fix: x\n\nCo-developed-by: iFlow <noreply@iflow.cn>\n');
  assert.match(dco.stdout, /wrong-trailer-key/);
});

test('check --strict fails on warnings', () => {
  const r = run(['check', '--message', '-', '--strict'], `fix: x\n\nCo-authored-by: Trae Agent <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(r.status, 1);
});

test('check flags model-in-name for resolved AI agents', () => {
  const r = run(['check', '--message', '-'], `fix: x\n\nCo-authored-by: Trae (GLM-4.6) <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.match(r.stdout, /model-in-name/);
});

test('check does not flag parentheses in an unresolved human name', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: Zhang San (Legal) <zhang@example.com>\n');
  assert.doesNotMatch(r.stdout, /model-in-name/);
});

test('check hides info notes unless --verbose', () => {
  const msg = 'fix: x\n\nCo-authored-by: ZCode <noreply@zcode.ai>\nAssisted-by: ZCode:x\n';
  const plain = run(['check', '--message', '-'], msg);
  const verbose = run(['check', '--message', '-', '--verbose'], msg);
  assert.doesNotMatch(plain.stdout, /unverified-link/);
  assert.match(verbose.stdout, /unverified-link/);
});

test('check prints OK, not a count line, for messages without findings', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nJust prose.\n');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^OK/m);
  assert.doesNotMatch(r.stdout, /error\(s\)/);
});

test('check diagnostics do not leak escape sequences from message content', () => {
  const r = run(['check', '--message', '-'], 'fix: x\n\nCo-authored-by: \x1b[31mRED\x1b[0m <x@y.io>\n');
  assert.doesNotMatch(r.stdout, /\x1b\[31m/);
  assert.match(r.stdout, /\\x1b\[31m/);
});

test('check rejects a flag swallowed as --message value', () => {
  const r = run(['check', '--message', '--strict'], '');
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stderr, /ENOENT/);
});

test('check rejects --range and --message together', () => {
  const r = run(['check', '--range', 'HEAD', '--message', '-'], CLEAN);
  assert.equal(r.status, 2);
});

test('unknown flags and extra arguments are errors, not silence', () => {
  const typo = run(['check', '--message', '-', '--strcit'], `fix: x\n\nCo-authored-by: Trae Agent <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Unknown argument/);
  const extra = run(['list', 'foo']);
  assert.equal(extra.status, 2);
});

test('the script runs when its skill directory is reached through a link', () => {
  // The skills CLI links the skill into each agent's folder, and Node resolves
  // this module to its real path; compared with argv[1] as given, main() never
  // ran and every command silently exited 0.
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-link-'));
  const link = join(dir, 'ai-commit-trailer');
  try {
    symlinkSync(dirname(dirname(SCRIPT)), link, 'junction');
    const script = join(link, 'scripts', 'normalize.mjs');
    const gate = spawnSync(process.execPath, [script, 'check', '--message', '-'], { input: 'fix: x\n\nCo-authored-by: ZCode\n', encoding: 'utf8', env: NO_SESSION });
    assert.equal(gate.status, 1, 'a broken trailer must still fail through a link');
    assert.match(gate.stdout, /missing-email/);
    const ok = spawnSync(process.execPath, [script, 'check', '--message', '-'], { input: CLEAN, encoding: 'utf8', env: NO_SESSION });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'OK');
  } finally {
    if (existsSync(link)) unlinkSync(link);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken registry exits 2 with a readable message, not a stack', () => {
  for (const [label, mutate] of [
    ['json syntax error', () => '{ "agents": [ {"id": "x",}, ] }'],
    ['invalid pattern', () => JSON.stringify({ ...registryRaw(), agents: registryRaw().agents.map((a, i) => (i === 0 ? { ...a, patterns: ['^trae('] } : a)) })],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-reg-'));
    try {
      mkdirSync(join(dir, 'scripts'));
      mkdirSync(join(dir, 'references'));
      copyFileSync(SCRIPT, join(dir, 'scripts', 'normalize.mjs'));
      writeFileSync(join(dir, 'references', 'agents.json'), mutate());
      const r = spawnSync(process.execPath, [join(dir, 'scripts', 'normalize.mjs'), 'check', '--message', '-'],
        { input: 'fix: x\n', encoding: 'utf8' });
      assert.equal(r.status, 2, label);
      assert.doesNotMatch(r.stderr, /^\s+at /m, label);
      assert.match(r.stderr, /registry/i, label);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function registryRaw() {
  return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'agents.json'), 'utf8'));
}

test('UTF-16 input from PowerShell redirection is decoded, so bad trailers still fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-enc-'));
  try {
    const file = join(dir, 'msg.txt');
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('fix: x\n\nCo-authored-by: ZCode\n', 'utf16le')]));
    const r = run(['check', '--message', file]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing-email/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a UTF-8 BOM is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-enc-'));
  try {
    const file = join(dir, 'msg.txt');
    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('fix: x\n\nCo-authored-by: ZCode\n', 'utf8')]));
    const r = run(['check', '--message', file]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing-email/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('binary garbage with NUL bytes exits 2 with guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-enc-'));
  try {
    const file = join(dir, 'msg.txt');
    writeFileSync(file, Buffer.from([0x66, 0x00, 0x69, 0x00, 0x78, 0x00]));
    const r = run(['check', '--message', file]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /NUL|UTF-16/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI: fix --message ---

test('fix keeps human co-authors whose email is outside the vendor domain', () => {
  const msg = 'fix: x\n\nCo-authored-by: Claude Dupont <claude.dupont@example.com>\nCo-authored-by: Pi <pi.person@gmail.com>\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, msg);
  assert.match(r.stderr, /possibly a human co-author/);
});

test('fix keeps a human whose login differs on the shared noreply domain', () => {
  const msg = 'fix: x\n\nCo-authored-by: Jules <jules.dupont@users.noreply.github.com>\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
  assert.doesNotMatch(r.stdout, /google-labs-jules/);
});

test('fix normalizes a name-only agent trailer', () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Trae\n');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Co-authored-by: Trae <trae-agent@users\.noreply\.github\.com>/);
});

test('fix resolves Copilot CLI and App to the bot identity, Copilot alone stays ambiguous', () => {
  const cli = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot CLI\n');
  assert.equal(cli.stdout, 'fix: x\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>\n');
  const ghCli = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: GitHub Copilot CLI\n');
  assert.equal(ghCli.stdout, 'fix: x\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>\n');
  const bare = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot\n');
  assert.equal(bare.stdout, 'fix: x\n\nCo-authored-by: Copilot\n');
  assert.match(bare.stderr, /Ambiguous identity/);
});

test('fix resolves a known email under a model or variant display name', () => {
  const cases = [
    ['Sonnet 4.5 <noreply@anthropic.com>', 'Claude <noreply@anthropic.com>'],
    ['GPT-5 <noreply@openai.com>', 'Codex <noreply@openai.com>'],
    [`Trae SOLO <${T}>`, `Trae <${T}>`],
  ];
  for (const [input, expected] of cases) {
    const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${input}\n`);
    assert.equal(r.stdout, `fix: x\n\nCo-authored-by: ${expected}\n`, input);
  }
});

test('fix upgrades a vendor-domain email variant', () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Claude <claude@anthropic.com>\n');
  assert.match(r.stdout, /Co-authored-by: Claude <noreply@anthropic\.com>/);
});

test('fix canonicalizes the name when the email already matches', () => {
  const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: Trae Agent <${T}>\n`);
  assert.match(r.stdout, /Co-authored-by: Trae <trae-agent@users\.noreply\.github\.com>/);
});

test('fix strips a model name stuffed in parentheses and reports it', () => {
  const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: Trae (GLM-4.6) <${T}>\n`);
  assert.match(r.stdout, /Co-authored-by: Trae <trae-agent@users\.noreply\.github\.com>/);
  assert.match(r.stderr, /Model info "GLM-4\.6" removed from the name/);
});

test("fix normalizes aider's real trailer format", () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: aider (sonnet) <aider@aider.chat>\n');
  assert.match(r.stdout, /Co-authored-by: Aider <aider@aider\.chat>/);
});

test("fix upgrades Devin's login-only bot email to the ID+login form", () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Devin <devin-ai-integration[bot]@users.noreply.github.com>\n');
  assert.match(r.stdout, /Co-authored-by: Devin <158243242\+devin-ai-integration\[bot\]@users\.noreply\.github\.com>/);
});

test("fix upgrades Devin's legacy cognition.ai address via the registry's alternate emails", () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Devin <noreply@cognition.ai>\n');
  assert.match(r.stdout, /Co-authored-by: Devin <158243242\+devin-ai-integration\[bot\]@users\.noreply\.github\.com>/);
});

test('fix resolves the expanded registry identities', () => {
  const cases = [
    ['Cline (AI coding agent) <noreply@cline.bot>', 'Cline <noreply@cline.bot>'],
    ['factory-droid[bot] <138933559+factory-droid[bot]@users.noreply.github.com>', 'Factory Droid <138933559+factory-droid[bot]@users.noreply.github.com>'],
    ['Crush <crush@charm.land>', 'Crush <crush@charm.land>'],
    ['Mistral Vibe <vibe@mistral.ai>', 'Mistral Vibe <vibe@mistral.ai>'],
    ['Kiro (Claude Opus 5.5) <noreply@kiro.dev>', 'Kiro <noreply@kiro.dev>'],
    ['Augment Code <noreply@augmentcode.com>', 'Augment Code <noreply@augmentcode.com>'],
    ['Junie <noreply@jetbrains.com>', 'Junie <noreply@jetbrains.com>'],
    ['CodeBuddy <noreply@codebuddy.ai>', 'CodeBuddy <noreply@codebuddy.ai>'],
    ['Kilo Code <noreply@kilocode.ai>', 'Kilo Code <noreply@kilocode.ai>'],
    ['Freebuff <noreply@freebuff.com>', 'Freebuff <noreply@freebuff.com>'],
    ['FreeBuff <noreply@freebuff.com>', 'Freebuff <noreply@freebuff.com>'],
    ['StepFun <noreply@stepfun.com>', 'StepFun <noreply@stepfun.com>'],
    ['Step 5 Preview <noreply@stepfun.com>', 'StepFun <noreply@stepfun.com>'],
    ['StepCode <noreply@stepfun.com>', 'StepFun <noreply@stepfun.com>'],
    ['Warp Agent <agent@warp.dev>', 'Warp <agent@warp.dev>'],
    ['Craft Agents <agents-noreply@craft.do>', 'Craft Agent <agents-noreply@craft.do>'],
    ['OpenClaw Bot <bot@openclaw.local>', 'OpenClaw <bot@openclaw.ai>'],
    ['Phanthy Code <noreply@phanthy.com>', 'Phanthy Code <noreply@phanthy.com>'],
    ['DuMate Bot <dumate-bot@baidu.com>', 'DuMate <dumate-bot@baidu.com>'],
    ['商汤小浣熊', '商汤小浣熊 <noreply@xiaohuanxiong.com>'],
    ['free-pi agent <noreply@free-pi.ai>', 'Free Pi <noreply@free-pi.ai>'],
    ['AutoClaw (zai_auto) <autoclaw@local>', 'AutoClaw <autoclaw@z.ai>'],
    ['Kimi Code', 'Kimi <noreply@moonshot.cn>'],
    ['OH-MY-PI <noreply@ohmypi.dev>', 'oh-my-pi <omp@can.ac>'],
    ['Reasonix (DeepSeek) <ai-reasonix@deepseek.com>', 'Reasonix <reasonix@deepseek.com>'],
    ['Hermes Agent (claude-opus-5-5) <noreply@nousresearch.com>', 'Hermes Agent <noreply@nousresearch.com>'],
    ['DeepSeek Harness (deepseek-flash)', 'DeepSeek Harness <noreply@deepseek.com>'],
  ];
  for (const [input, expected] of cases) {
    const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${input}\n`);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, `fix: x\n\nCo-authored-by: ${expected}\n`, input);
  }
});

test('fix folds StepCode name-only trailers to the StepFun identity', () => {
  const r = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: StepCode\n');
  assert.match(r.stdout, /Co-authored-by: StepFun <noreply@stepfun\.com>/);
});

test('keeps a human named Step away from the StepFun entry', () => {
  const msg = 'fix: x\n\nCo-authored-by: Step 1 <step.person@gmail.com>\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
  assert.match(r.stderr, /possibly a human co-author/);
});

test('fix resolves the 2026-12-23 local-agent registry additions', () => {
  const cases = [
    ['CommandCodeBot <noreply@commandcode.ai>', 'CommandCodeBot <noreply@commandcode.ai>'],
    ['command-code <noreply@commandcode.ai>', 'CommandCodeBot <noreply@commandcode.ai>'],
    ['AtomCode <noreply@atomgit.com>', 'AtomCode <noreply@atomgit.com>'],
    ['AtomCode (glm5.3-flash) <noreply@atomgit.com>', 'AtomCode <noreply@atomgit.com>'],
    ['AtomCode (lumen-alpha) <noreply@atomgit.com>', 'AtomCode <noreply@atomgit.com>'],
    ['Doubao <noreply@doubao.com>', 'Doubao <noreply@doubao.com>'],
    ['Doubao Work <noreply@doubao.com>', 'Doubao <noreply@doubao.com>'],
    ['Doubao-Seed-2.1 <noreply@doubao.com>', 'Doubao <noreply@doubao.com>'],
    ['豆包 <noreply@doubao.com>', 'Doubao <noreply@doubao.com>'],
  ];
  for (const [input, expected] of cases) {
    const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${input}\n`);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, `fix: x\n\nCo-authored-by: ${expected}\n`, input);
  }
});

test('fix fills canonical emails for name-only trailers of the new identities', () => {
  const cases = [
    ['Command Code', 'CommandCodeBot <noreply@commandcode.ai>'],
    ['CommandCodeBot', 'CommandCodeBot <noreply@commandcode.ai>'],
    ['Doubao Work', 'Doubao <noreply@doubao.com>'],
    ['豆包', 'Doubao <noreply@doubao.com>'],
  ];
  for (const [input, expected] of cases) {
    const r = run(['fix', '--message', '-'], `fix: x\n\nCo-authored-by: ${input}\n`);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, `fix: x\n\nCo-authored-by: ${expected}\n`, input);
  }
});

test('keeps humans with personal emails away from the new identities', () => {
  const humanMsgs = [
    'fix: x\n\nCo-authored-by: AtomCode <atom.person@gmail.com>\n',
    'fix: x\n\nCo-authored-by: Doubao <doubao.dev@gmail.com>\n',
  ];
  for (const msg of humanMsgs) {
    const r = run(['fix', '--message', '-'], msg);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, msg);
    assert.ok(r.stderr.trim().length > 0, msg);
  }
});

test('check passes Assisted-by hosts for the new identities', () => {
  const cases = [
    ['CommandCodeBot <noreply@commandcode.ai>', 'Command Code:glm-5'],
    ['AtomCode <noreply@atomgit.com>', 'AtomCode:glm5.3-flash'],
    ['Doubao <noreply@doubao.com>', 'Doubao:Kimi K3.2 Flash'],
  ];
  for (const [coauthor, assisted] of cases) {
    const msg = `feat: x\n\nCo-authored-by: ${coauthor}\nAssisted-by: ${assisted}\n`;
    const r = run(['check', '--require-assisted-by', '--message', '-'], msg);
    assert.equal(r.status, 0, `${coauthor} / ${assisted}: ${r.stderr}`);
  }
});

test('fix distinguishes Copilot CLI/App from the legacy GitHub Copilot identity', () => {
  const bot = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>\n');
  assert.equal(bot.stdout, 'fix: x\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>\n');

  const legacy = run(['fix', '--message', '-'], 'fix: x\n\nCo-authored-by: Copilot <copilot@github.com>\n');
  assert.equal(legacy.stdout, 'fix: x\n\nCo-authored-by: GitHub Copilot <copilot@github.com>\n');
});

test('keeps a human named Copilot with a personal email', () => {
  const msg = 'fix: x\n\nCo-authored-by: Copilot <copilot.person@gmail.com>\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
  assert.match(r.stderr, /Ambiguous identity/);
});

test('fix resolves a Qwen model-name co-author and keeps a human named Continue', () => {
  const msg = 'fix: x\n\nCo-authored-by: Qwen3-Coder <noreply@qwen.ai>\nCo-authored-by: Continue <jane.doe@gmail.com>\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.match(r.stdout, /Co-authored-by: Qwen <noreply@qwen\.ai>/);
  assert.match(r.stdout, /Co-authored-by: Continue <jane\.doe@gmail\.com>/);
});

test('fix gathers an unseparated trailer into a blank-line-separated block', () => {
  const r = run(['fix', '--message', '-'], `fix: x\nBody line\nCo-authored-by: Trae <${T}>\n`);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `fix: x\nBody line\n\nCo-authored-by: Trae <${T}>\n`);
});

test('fix moves a mid-body stray co-author to the final block', () => {
  const msg = `fix: x\n\nCo-authored-by: Trae <${T}>\n\nMore prose.\n`;
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, `fix: x\n\nMore prose.\n\nCo-authored-by: Trae <${T}>\n`);
});

test('fix moves a glued-to-subject trailer pair, Assisted-by included', () => {
  const r = run(['fix', '--message', '-'], `fix: x\nCo-authored-by: Trae\nAssisted-by: Trae Agent:GLM-4.6\n`);
  assert.equal(r.stdout, `fix: x\n\nCo-authored-by: Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`);
});

test('fix merges a stray paragraph next to the existing co-authors', () => {
  const msg = `fix: x\n\nCo-authored-by: Claude <noreply@anthropic.com>\n\nCo-authored-by: Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6\n`;
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, `fix: x\n\nCo-authored-by: Trae <${T}>\nCo-authored-by: Claude <noreply@anthropic.com>\nAssisted-by: Trae Agent:GLM-4.6\n`);
});

test('fix drops duplicate identities', () => {
  const msg = `fix: x\n\nCo-authored-by: Trae <${T}>\nCo-authored-by: trae code <${T}>\n`;
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout.match(/Co-authored-by/g).length, 1);
  assert.match(r.stderr, /Dropped 1 duplicate/);
});

test('fix leaves unknown agents untouched with a note', () => {
  const line = 'Co-authored-by: SomeBot <bot@somebot.dev>';
  const r = run(['fix', '--message', '-'], `fix: x\n\n${line}\n`);
  assert.match(r.stdout, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(r.stderr, /Unknown agent/);
});

test('fix preserves prose, Signed-off-by, and other trailers', () => {
  const msg = `fix: x\n\nBody stays.\n\nSigned-off-by: Human <human@example.com>\nCo-authored-by: Trae <${T}>\n`;
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
});

test('fix leaves a human-only message unchanged', () => {
  const msg = 'fix: x\n\nJust prose.\n';
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
  assert.match(r.stderr, /unchanged/);
});

test('fix is a byte-identical no-op on an already-canonical CRLF message', () => {
  const msg = `fix: x\r\n\r\nCo-authored-by: Trae <${T}>\r\nAssisted-by: Trae Agent:GLM-4.6\r\n`;
  const r = run(['fix', '--message', '-'], msg);
  assert.equal(r.stdout, msg);
});

test('fix handles CRLF input', () => {
  const r = run(['fix', '--message', '-'], 'fix: x\r\n\r\nCo-authored-by: Trae\r\n');
  assert.equal(r.stdout, `fix: x\n\nCo-authored-by: Trae <trae-agent@users.noreply.github.com>\n`);
});

test('fix preserves folded continuation lines while normalizing', () => {
  const r = run(['fix', '--message', '-'], `fix: x\n\nSigned-off-by: H <h@example.com>\n  folded continuation\nCo-authored-by: Trae\n`);
  assert.match(r.stdout, /Co-authored-by: Trae <trae-agent@users\.noreply\.github\.com>/);
  assert.match(r.stdout, /  folded continuation/);
});

test('fix --write rewrites a message file inside the git directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-'));
  try {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const file = join(dir, '.git', 'msg.txt');
    writeFileSync(file, 'fix: x\n\nCo-authored-by: Trae\n');
    const r = run(['fix', '--message', file, '--write'], '', { cwd: dir });
    assert.equal(r.status, 0);
    assert.match(readFileSync(file, 'utf8'), /trae-agent@users\.noreply\.github\.com/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fix --write refuses paths outside the git directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-'));
  try {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const outside = join(tmpdir(), `ai-commit-trailer-refuse-${Date.now()}.txt`);
    writeFileSync(outside, 'fix: x\n\nCo-authored-by: Trae\n');
    try {
      const r = run(['fix', '--message', outside, '--write'], '', { cwd: dir });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /outside the git directory/);
      assert.equal(readFileSync(outside, 'utf8'), 'fix: x\n\nCo-authored-by: Trae\n');
    } finally {
      rmSync(outside, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI: list, resolve ---

test('list prints the registry', () => {
  const r = run(['list']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Trae\s+trae-agent@users\.noreply\.github\.com\s+verified/);
});

test('list --json emits the registry file', () => {
  const r = run(['list', '--json']);
  assert.equal(r.status, 0);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.schemaVersion, registryRaw().schemaVersion);
  assert.ok(Array.isArray(parsed.agents) && parsed.agents.length === registry.length);
});

test('resolve prints the canonical trailer pair', () => {
  const r = run(['resolve', 'Trae', '--model', 'GLM-4.6']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, new RegExp(`Co-authored-by: Trae <${T.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>`));
  assert.match(r.stdout, /Assisted-by: Trae Agent:GLM-4\.6/);
});

test('resolve without a model asks for the disclosure line', () => {
  const r = run(['resolve', 'Trae']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Co-authored-by: Trae /);
  assert.match(r.stderr, /Assisted-by: Trae Agent:<model>/);
});

test('resolve fails on unknown and ambiguous products', () => {
  const unknown = run(['resolve', 'NoSuchAgent']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /not in the registry/);
  const ambiguous = run(['resolve', 'Copilot']);
  assert.equal(ambiguous.status, 2);
  assert.match(ambiguous.stderr, /matches several registry identities/);
});

test('--help exits 0', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Exit codes/);
});

// --- CLI: check --range ---

test('check --range cannot inject git options like --output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-'));
  try {
    const probe = join(dir, 'probe');
    const r = run(['check', '--range', `--output=${probe}`]);
    assert.equal(r.status, 2);
    assert.equal(existsSync(probe), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('check --range on a real repository', () => {
  let dir;
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'ai-commit-trailer-repo-'));
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    writeFileSync(join(dir, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('commit', '-q', '-m', `feat: good\n\nCo-authored-by: Trae <${T}>\nAssisted-by: Trae Agent:GLM-4.6`);
    writeFileSync(join(dir, 'b.txt'), 'b');
    git('add', 'b.txt');
    git('commit', '-q', '-m', 'feat: bad\n\nCo-authored-by: ZCode');
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('reports the failing commit and exits 1', () => {
    const r = spawnSync(process.execPath, [SCRIPT, 'check', '--range', 'HEAD~1..HEAD'], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing-email/);
    assert.match(r.stdout, /Scanned 1 commit\(s\), 1 failed/);
  });

  test('passes a clean range', () => {
    const r = spawnSync(process.execPath, [SCRIPT, 'check', '--range', 'HEAD~1'], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /0 failed/);
  });

  test('does not compare the commits with the agent session that runs it', () => {
    // A range holds many agents' commits; only one message is compared with the session.
    const r = spawnSync(process.execPath, [SCRIPT, 'check', '--range', 'HEAD~1'], { encoding: 'utf8', cwd: dir, env: { ...NO_SESSION, WORKBUDDY_PRODUCT_NAME: 'WorkBuddy AI' } });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /0 failed/);
    assert.doesNotMatch(r.stdout, /session-host-mismatch/);
  });

  test('exits 2 on an invalid range', () => {
    const r = spawnSync(process.execPath, [SCRIPT, 'check', '--range', 'no-such-ref..HEAD'], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 2);
  });
});
