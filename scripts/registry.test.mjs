import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, resolveAgent } from './normalize.mjs';

const REGISTRY_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'agents.json');
const registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const LINKED = new Set(['verified', 'documented', 'inferred']);
const LINK_STATUS = new Set(['linked', 'unlinked', 'unknown']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

test('registry schema version is current', () => {
  assert.equal(registry.schemaVersion, 5);
  assert.match(registry.updated, DATE);
});

test('registry updated is not older than any entry', () => {
  const newest = registry.agents.map((agent) => agent.checkedAt).sort().at(-1);
  assert.ok(registry.updated >= newest, `updated ${registry.updated} is older than ${newest}`);
});

test('every entry has the required fields', () => {
  for (const agent of registry.agents) {
    for (const field of ['id', 'name', 'email', 'aliases', 'patterns', 'linked', 'sources', 'checkedAt']) {
      assert.ok(agent[field] !== undefined, `${agent.id ?? '?'} missing ${field}`);
    }
  }
});

test('ids are unique and emails are well-formed', () => {
  const ids = registry.agents.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const agent of registry.agents) {
    assert.match(agent.email, EMAIL, `${agent.id} email`);
    for (const alt of agent.emails ?? []) {
      assert.match(alt, EMAIL, `${agent.id} alternate email ${alt}`);
      assert.notEqual(alt.toLowerCase(), agent.email.toLowerCase(), `${agent.id} alternate duplicates the canonical email`);
    }
  }
});

test('linked uses the evidence vocabulary', () => {
  for (const agent of registry.agents) {
    assert.ok(LINKED.has(agent.linked), `${agent.id} linked=${agent.linked}`);
  }
});

test('sources is a non-empty array of checkable references', () => {
  for (const agent of registry.agents) {
    assert.ok(Array.isArray(agent.sources) && agent.sources.length > 0, `${agent.id} sources`);
    for (const source of agent.sources) {
      assert.equal(typeof source, 'string');
      assert.ok(source.length > 0, `${agent.id} empty source`);
    }
  }
});

test('verified entries cite an observation, not a guess', () => {
  for (const agent of registry.agents.filter((a) => a.linked === 'verified')) {
    assert.ok(agent.sources.some((s) => /observed/i.test(s)), `${agent.id} verified without observation`);
  }
});

test('link status uses the status vocabulary and agrees with the evidence level', () => {
  for (const agent of registry.agents) {
    assert.ok(agent.link && LINK_STATUS.has(agent.link.status), `${agent.id} link.status=${agent.link?.status}`);
    assert.match(agent.link.checkedAt, DATE, `${agent.id} link.checkedAt`);
    if (agent.link.status === 'linked') assert.ok(agent.link.account, `${agent.id} linked without an account`);
    // Verified means the link was observed; an unlinked identity is not verified.
    assert.ok(agent.linked !== 'verified' || agent.link.status === 'linked', `${agent.id} verified but ${agent.link.status}`);
    // Stating a link or its absence rests on an observation, cited or noted.
    if (agent.link.status === 'linked') {
      assert.ok(agent.sources.some((s) => /observed/i.test(s)), `${agent.id} link without observation`);
    } else if (agent.link.status === 'unlinked') {
      const evidence = [...agent.sources, agent.note ?? ''].join('\n');
      assert.match(evidence, /authors\.user( is)? null|not linked/i, `${agent.id} unlinked without observation`);
    }
  }
});

test('misattributed addresses are well-formed and never double as an agent identity', () => {
  const agentEmails = new Set(registry.agents.flatMap((a) => [a.email, ...(a.emails ?? [])].map((e) => e.toLowerCase())));
  for (const m of registry.misattributed) {
    assert.match(m.email, EMAIL);
    assert.equal(m.email, m.email.toLowerCase());
    assert.ok(!agentEmails.has(m.email), `${m.email} is also a registry identity`);
    assert.ok(m.linksTo && Array.isArray(m.sources) && m.sources.length > 0, m.email);
    assert.match(m.checkedAt, DATE);
  }
});

test('every canonical name with its canonical email selects its own entry', () => {
  // Hosts may share one GitHub identity (an OEM agent on its parent's address);
  // the display name is then what selects, so it must select its own entry.
  const loaded = loadRegistry();
  for (const agent of registry.agents) {
    const { agent: hit, ambiguous } = resolveAgent(agent.name, agent.email, loaded);
    assert.equal(hit?.id, agent.id, `${agent.name} <${agent.email}> -> ${ambiguous ? 'ambiguous' : hit?.id}`);
  }
});

test('checkedAt is a valid date and aliases are lowercase', () => {
  for (const agent of registry.agents) {
    assert.match(agent.checkedAt, DATE, `${agent.id} checkedAt`);
    for (const alias of agent.aliases) {
      assert.equal(alias, alias.toLowerCase(), `${agent.id} alias ${alias}`);
    }
  }
});

test('patterns compile as regular expressions', () => {
  for (const agent of registry.agents) {
    for (const pattern of agent.patterns) {
      assert.doesNotThrow(() => new RegExp(pattern, 'i'), `${agent.id} pattern ${pattern}`);
    }
  }
});

test('inferred entries carry an unproven caveat', () => {
  for (const agent of registry.agents.filter((a) => a.linked === 'inferred')) {
    assert.ok(agent.note && /unproven|unverified/i.test(agent.note), `${agent.id} inferred without caveat`);
  }
});

test('aider email matches the vendor source (regression: was noreply@aider.chat)', () => {
  const aider = registry.agents.find((a) => a.id === 'aider');
  assert.equal(aider.email, 'aider@aider.chat');
  assert.ok(aider.sources.some((s) => s.includes('Aider-AI/aider')));
});