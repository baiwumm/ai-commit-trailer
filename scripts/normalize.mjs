#!/usr/bin/env node
// ai-commit-trailer: validate and normalize AI attribution trailers in commit messages.
// Only trailer lines are touched; prose and history are never rewritten.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REGISTRY_PATH = join(SCRIPT_DIR, '..', 'references', 'agents.json');

// A trailer line is `Key: value`. The space after the colon is optional: git's own
// parser accepts `Key:value`, so we do too. The value may be empty (flagged by check).
const TRAILER_LINE = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/;
// RFC-822 style folded continuation of the previous trailer line (git accepts these).
const CONTINUATION_LINE = /^[ \t]+\S/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const GITHUB_NOREPLY = /@users\.noreply\.github\.com$/i;
const AI_TRAILER_KEYS = new Set(['co-authored-by', 'assisted-by']);
// Assisted-by defects that `--require-assisted-by` promotes from warning to error.
const DISCLOSURE_CODES = new Set(['missing-assisted-by', 'assisted-by-format', 'assisted-by-host-mismatch']);
// Keys that look like attribution trailers but are not the one GitHub parses.
const NEAR_MISS_KEYS = /^(co[-\s]?authored[-\s]?by|co-developed-by)\s*:/i;
// Dependency and CI bots legitimately co-author commits but are not AI agents
// and deliberately have no registry entry, so their trailers are informational.
const KNOWN_AUTOMATION = new Set([
  'dependabot[bot]',
  'renovate[bot]',
  'github-actions[bot]',
  'semantic-release-bot',
  'scala-steward',
  'scala-steward[bot]',
]);

function isKnownAutomation(name, email) {
  if (name && KNOWN_AUTOMATION.has(name.toLowerCase())) return true;
  if (email && GITHUB_NOREPLY.test(email) && KNOWN_AUTOMATION.has(githubLogin(email))) return true;
  return false;
}

// A `noreply@` or role mailbox (`bot@`, `something-bot@`, `agent@`) is written
// by tools, never by a person. Unregistered, it is an unidentified agent; under
// a registry name, it is a wrong address of that agent rather than another author.
const ROLE_MAILBOX = /no[-_]?reply|don[-_]?t[-_]?reply/i;
const ROLE_LOCAL_PART = /^(bot|agent|assistant)([-_.].*)?$|^.*[-_.](bot|agent|assistant)$/i;

function isRoleMailbox(email) {
  const local = (email ?? '').split('@')[0];
  return ROLE_MAILBOX.test(local) || ROLE_LOCAL_PART.test(local);
}

const LINK_STATUS = new Set(['linked', 'unlinked', 'unknown']);

// `link` records whether the email is bound to a GitHub account. Entries written
// before the field existed derive it: verified means the link was observed.
function linkOf(agent) {
  const link = agent.link ?? {};
  const status = LINK_STATUS.has(link.status) ? link.status : agent.linked === 'verified' ? 'linked' : 'unknown';
  return { status, account: link.account, checkedAt: link.checkedAt ?? agent.checkedAt };
}

function unlinkedNote(agent) {
  return `${agent.name}'s email is not linked to a GitHub account (checked ${agent.link.checkedAt}); the co-author shows as a plain name`;
}

function loadRegistry() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
  } catch (err) {
    console.error(`Cannot read the agent registry at ${REGISTRY_PATH}: ${err.message}`);
    process.exit(2);
  }
  try {
    const agents = raw.agents.map((agent) => ({
      ...agent,
      aliases: (agent.aliases ?? []).map((a) => a.toLowerCase()),
      regexes: (agent.patterns ?? []).map((p) => new RegExp(p, 'i')),
      emails: [agent.email, ...(agent.emails ?? [])].map((e) => e.toLowerCase()),
      link: linkOf(agent),
    }));
    // Addresses that resolve to someone else's GitHub account ride along on the
    // array, so every resolver sees them without another parameter.
    agents.misattributed = (raw.misattributed ?? []).map((m) => ({ ...m, email: m.email.toLowerCase() }));
    return agents;
  } catch (err) {
    console.error(`Invalid pattern in the agent registry: ${err.message}`);
    process.exit(2);
  }
}

function splitIdentity(value) {
  const angled = value.match(/^(.*?)\s*<([^<>]*)>\s*$/);
  if (angled) return { name: angled[1].trim(), email: angled[2].trim() };
  return { name: value.trim(), email: '' };
}

function emailDomain(email) {
  return email.split('@')[1]?.toLowerCase() ?? '';
}

function githubLogin(email) {
  return email.split('@')[0].replace(/^\d+\+/, '').toLowerCase();
}

// A resolved name whose email cannot belong to the agent is likely a human who
// happens to share the name (Claude, Pi, Kimi...). Never rewrite it. Two facts
// rule a person out: users.noreply.github.com belongs to every GitHub account,
// so there the login (with any `ID+` prefix removed) decides, never the domain;
// and nobody owns a noreply or role mailbox.
function humanLike(agent, email) {
  if (!email || !EMAIL.test(email)) return false;
  const e = email.toLowerCase();
  if (agent.emails.includes(e)) return false;
  if (GITHUB_NOREPLY.test(e)) {
    return !(GITHUB_NOREPLY.test(agent.email) && githubLogin(e) === githubLogin(agent.email));
  }
  if (emailDomain(e) === emailDomain(agent.email)) return false; // an address variant of the agent
  return !isRoleMailbox(e);
}

function nameMatches(agent, key) {
  return agent.aliases.includes(key) || agent.regexes.some((re) => re.test(key));
}

function resolveAgent(name, email, registry) {
  // GitHub attributes by email, so the email is the primary key: a known email
  // resolves even when the display name is a model name or another spelling.
  const e = (email ?? '').toLowerCase();
  const base = (name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  // Tolerate `Trae (GLM-4.6)` style names with the model stuffed in parentheses.
  const stripped = base.replace(/\s*\([^()]*\)\s*$/, '').trim();
  const keys = [...new Set(stripped ? [base, stripped] : [base])];
  const matchedKeys = (agent) => keys.filter((key) => key && nameMatches(agent, key));

  if (e) {
    const byEmail = registry.filter((agent) => agent.emails.includes(e));
    if (byEmail.length === 1) return { agent: byEmail[0], ambiguous: null, matched: matchedKeys(byEmail[0]) };
    // Several hosts share one GitHub identity (an OEM agent writing its parent's
    // address): the display name picks the entry, otherwise refuse to guess.
    if (byEmail.length > 1) {
      const named = byEmail.filter((agent) => matchedKeys(agent).length > 0);
      if (named.length === 1) return { agent: named[0], ambiguous: null, matched: matchedKeys(named[0]) };
      // When no name decides, the entry that owns the address stands in, exactly
      // as it would have alone — unless every sharing host claims it as its own.
      const owners = byEmail.filter((agent) => agent.email === e);
      if (named.length === 0 && owners.length === 1) {
        return { agent: owners[0], ambiguous: null, matched: matchedKeys(owners[0]) };
      }
      return { agent: null, ambiguous: byEmail, matched: [] };
    }
  }
  if (!base) return { agent: null, ambiguous: null, matched: [] };
  const matches = registry.filter((agent) => matchedKeys(agent).length > 0);
  if (matches.length === 1) return { agent: matches[0], ambiguous: null, matched: matchedKeys(matches[0]) };
  // Several entries share the name (Copilot has two identities): refuse to guess.
  if (matches.length > 1) return { agent: null, ambiguous: matches, matched: [] };
  return { agent: null, ambiguous: null, matched: [] };
}

function misattributedTo(email, registry) {
  const e = (email ?? '').toLowerCase();
  return e ? (registry.misattributed ?? []).find((m) => m.email === e) ?? null : null;
}

function classifyCoAuthor(value, registry) {
  const { name, email } = splitIdentity(value);
  const { agent, ambiguous, matched } = resolveAgent(name, email, registry);
  const misattributed = misattributedTo(email, registry);
  return {
    name,
    email,
    agent,
    ambiguous,
    humanLike: agent ? humanLike(agent, email) : false,
    misattributed,
    // Unregistered and not automation: a noreply or role mailbox, or an address
    // registered to someone else, is nobody's personal address, so it is still
    // an AI co-author for the disclosure requirement even though nothing can
    // validate it.
    unregistered: !agent && !ambiguous && EMAIL.test(email)
      && (isRoleMailbox(email) || misattributed !== null) && !isKnownAutomation(name, email),
  };
}

function parseMessage(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === '') end -= 1;
  if (end < 0) return { lines, trailer: null, strays: [], nearMiss: collectNearMiss(lines, -1, -1) };

  let start = end;
  while (start > 0 && lines[start - 1].trim() !== '') start -= 1;

  const block = lines.slice(start, end + 1);
  // A Conventional subject (`fix: x`) has the trailer shape, so a block that
  // reaches line 0 is just a subject glued to trailers — not a trailer block.
  const isTrailerBlock = start > 0
    && block.some((line) => TRAILER_LINE.test(line))
    && block.every((line) => TRAILER_LINE.test(line) || CONTINUATION_LINE.test(line));

  if (!isTrailerBlock) {
    return { lines, trailer: null, strays: collectStrayRuns(lines, -1, -1), nearMiss: collectNearMiss(lines, -1, -1) };
  }

  const entries = [];
  for (let i = start; i <= end; i++) {
    const line = lines[i];
    if (CONTINUATION_LINE.test(line) && entries.length > 0) {
      entries[entries.length - 1].cont.push(line);
      continue;
    }
    const m = line.match(TRAILER_LINE);
    entries.push({ key: m[1].toLowerCase(), raw: line, value: m[2].trim(), cont: [], line: i + 1 });
  }
  return {
    lines,
    trailer: { start, end, entries },
    strays: collectStrayRuns(lines, start, end),
    nearMiss: collectNearMiss(lines, start, end),
  };
}

// Contiguous runs of AI trailer lines sitting outside the final trailer block.
function collectStrayRuns(lines, blockStart, blockEnd) {
  const runs = [];
  let run = null;
  for (let i = 0; i < lines.length; i++) {
    if (i >= blockStart && i <= blockEnd) { run = null; continue; }
    const m = lines[i].match(TRAILER_LINE);
    if (m && AI_TRAILER_KEYS.has(m[1].toLowerCase())) {
      if (!run) runs.push(run = []);
      run.push({ index: i + 1, raw: lines[i], key: m[1].toLowerCase(), value: m[2].trim() });
    } else {
      run = null;
    }
  }
  return runs;
}

// Lines outside the trailer block that look like attribution trailers but are not
// a parseable `Co-authored-by:` (misspelled key, `Co-authored by`, Co-developed-by...).
function collectNearMiss(lines, blockStart, blockEnd) {
  const found = [];
  lines.forEach((line, i) => {
    if (i >= blockStart && i <= blockEnd) return;
    if (CONTINUATION_LINE.test(line)) return;
    const m = line.match(TRAILER_LINE);
    if (m && m[1].toLowerCase() === 'co-authored-by') return;
    if (NEAR_MISS_KEYS.test(line.trim())) found.push({ index: i + 1, raw: line });
  });
  return found;
}

// Diagnostic output embeds message content; keep control characters out of it.
function clip(value, max = 200) {
  const clean = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function coAuthorIssues(entry, cls, seen) {
  const issues = [];
  const { agent, ambiguous, humanLike, name, email, misattributed, unregistered } = cls;
  const raw = clip(entry.raw);

  if (!email) {
    const hint = ambiguous
      ? `; candidates: ${ambiguous.map((a) => `${a.name} <${a.email}>`).join(' or ')}`
      : agent ? `; suggest ${agent.name} <${agent.email}>` : '';
    issues.push(['error', 'missing-email', `${raw} — missing <email>, GitHub will not parse it${hint}`]);
  } else if (!EMAIL.test(email)) {
    issues.push(['error', 'invalid-email', `${raw} — malformed email`]);
  }

  if (misattributed) {
    const seenFrom = misattributed.seenFrom?.length ? ` (seen from ${misattributed.seenFrom.join(', ')})` : '';
    issues.push(['error', 'misattributed-identity',
      `${raw} — ${email} is registered to the GitHub account ${misattributed.linksTo}${seenFrom}; the trailer credits that account, not ${name || 'an agent'}`]);
  }

  if (ambiguous) {
    issues.push(['warn', 'ambiguous-identity',
      `${raw} — name matches several registry identities (${ambiguous.map((a) => `${a.name} <${a.email}>`).join(', ')}); the trailer email selects the right one`]);
  } else if (agent && !humanLike) {
    const canonical = `${agent.name} <${agent.email}>`;
    if (email && EMAIL.test(email)) {
      if (email.toLowerCase() === agent.email.toLowerCase()) {
        if (name !== agent.name) {
          issues.push(['warn', 'non-canonical-name', `${raw} — suggest ${canonical}`]);
        }
      } else {
        issues.push(['warn', 'non-canonical-email', `${raw} — suggest ${canonical}`]);
      }
    }
    if (seen.has(agent.id)) {
      issues.push(['warn', 'duplicate-identity', `${raw} — duplicate of earlier ${agent.name}`]);
    }
    seen.add(agent.id);
    if (agent.linked === 'inferred') {
      issues.push(['info', 'unverified-link', `${agent.name}'s email is unverified; it may not count toward Contributors`]);
    }
    if (agent.link.status === 'unlinked') {
      issues.push(['info', 'unlinked-identity', unlinkedNote(agent)]);
    }
    if (/[()]/.test(name)) {
      issues.push(['warn', 'model-in-name', `${raw} — model info belongs in Assisted-by, not the name`]);
    }
  } else if (humanLike) {
    issues.push(['warn', 'possible-human', `${raw} — email cannot belong to ${agent.name}; may be a human co-author, fix keeps it`]);
  } else if (isKnownAutomation(name, email)) {
    issues.push(['info', 'known-automation', `${raw} — dependency/CI bot, not an AI agent; no registry entry needed`]);
  } else if (email) {
    issues.push(['warn', 'unknown-agent', unregistered
      ? `${raw} — a noreply or role mailbox that is not in the registry; it counts as an AI co-author, so add it to the registry`
      : `${raw} — not in the registry, cannot validate`]);
  } else {
    issues.push(['warn', 'unknown-agent', `${raw} — not in the registry and missing email`]);
  }
  return issues;
}

function hostMatchesAgent(value, agents) {
  const i = value.indexOf(':');
  if (i <= 0) return false;
  const host = value.slice(0, i).trim().toLowerCase();
  return agents.some((a) => a.name.toLowerCase() === host || a.aliases.includes(host));
}

function checkMessage(label, text, registry, opts = {}) {
  const { strict = false, requireAssistedBy = false } = opts;
  const level = (code) => (requireAssistedBy && DISCLOSURE_CODES.has(code) ? 'error' : 'warn');
  const { trailer, strays, nearMiss } = parseMessage(text);
  const issues = [];

  for (const run of strays) {
    for (const s of run) {
      if (s.key === 'co-authored-by') {
        issues.push(['error', 'not-in-trailer-block', `${label}:${s.index} — ${clip(s.raw)} is not inside the final trailer block`]);
      } else {
        issues.push(['warn', 'assisted-by-outside-block', `${label}:${s.index} — ${clip(s.raw)} sits outside the final trailer block`]);
      }
    }
  }
  for (const n of nearMiss) {
    issues.push(['warn', 'wrong-trailer-key', `${label}:${n.index} — ${clip(n.raw)} looks like an attribution trailer but is not a parseable Co-authored-by key; GitHub ignores it`]);
  }

  if (!trailer) {
    issues.push(['info', 'no-trailer', `${label} — no trailer block (normal for human-only commits)`]);
    return summarize(issues, strict);
  }

  const seen = new Set();
  const aiIds = new Set();
  const aiAgents = [];
  const assistedValues = [];
  let unregistered = false;
  for (const entry of trailer.entries) {
    if (entry.key === 'co-authored-by') {
      const cls = classifyCoAuthor(entry.value, registry);
      if (cls.agent && !cls.humanLike && !aiIds.has(cls.agent.id)) {
        aiIds.add(cls.agent.id);
        aiAgents.push(cls.agent);
      }
      if (cls.unregistered) unregistered = true;
      for (const issue of coAuthorIssues(entry, cls, seen)) issues.push(issue);
    } else {
      if (entry.key === 'assisted-by') assistedValues.push(entry.value);
      if (entry.key === 'co-developed-by') {
        issues.push(['warn', 'wrong-trailer-key', `${clip(entry.raw)} — Co-developed-by is a DCO trailer; GitHub only parses Co-authored-by for attribution`]);
      } else if (entry.key.replace(/[^a-z]/g, '') === 'coauthoredby') {
        // Misspellings like `Coauthored-by:` still form a well-shaped trailer
        // line, but GitHub only parses the exact Co-authored-by key.
        issues.push(['warn', 'wrong-trailer-key', `${clip(entry.raw)} — this key spelling is not parsed; use Co-authored-by`]);
      }
    }
  }

  // An unregistered noreply or role mailbox cannot be validated, but it is not a
  // person either, so the disclosure requirement applies to it all the same.
  if (aiAgents.length > 0 || unregistered) {
    if (assistedValues.length === 0) {
      issues.push([level('missing-assisted-by'), 'missing-assisted-by', `${label} — AI co-author present but no Assisted-by: host:model disclosure`]);
    } else {
      for (const v of assistedValues) {
        const i = v.indexOf(':');
        if (i <= 0 || !v.slice(0, i).trim() || !v.slice(i + 1).trim()) {
          issues.push([level('assisted-by-format'), 'assisted-by-format', `${label} — "Assisted-by: ${clip(v)}" is not host:model`]);
        }
      }
      // Host correspondence only judges values that parsed; a malformed line
      // is already reported above and its host tells us nothing. An unregistered
      // agent has no entry for its host to correspond to.
      const wellFormed = assistedValues.filter((v) => {
        const i = v.indexOf(':');
        return i > 0 && v.slice(0, i).trim() !== '' && v.slice(i + 1).trim() !== '';
      });
      if (aiAgents.length > 0 && wellFormed.length > 0 && !wellFormed.some((v) => hostMatchesAgent(v, aiAgents))) {
        issues.push([level('assisted-by-host-mismatch'), 'assisted-by-host-mismatch',
          `${label} — no Assisted-by host matches the AI co-author (${aiAgents.map((a) => a.name).join(', ')})`]);
      }
    }
  }

  return summarize(issues, strict);
}

function summarize(issues, strict) {
  const errors = issues.filter((i) => i[0] === 'error').length;
  const warns = issues.filter((i) => i[0] === 'warn').length;
  return { issues, failed: errors > 0 || (strict && warns > 0), errors, warns };
}

function fixMessage(text, registry) {
  const normalized = text.replace(/\r\n/g, '\n');
  const { lines, trailer, strays } = parseMessage(normalized);
  if (!trailer && strays.length === 0) {
    return { text, notes: ['No trailer block or stray AI trailer lines; unchanged'] };
  }

  const notes = [];
  const seen = new Set();
  let dropped = 0;

  const fixCoAuthor = (raw, value) => {
    const { name, email, agent, ambiguous, humanLike, misattributed } = classifyCoAuthor(value, registry);
    if (ambiguous) {
      notes.push(`Ambiguous identity (${ambiguous.map((a) => a.name).join(', ')}), kept as-is: ${clip(raw)}`);
      return raw;
    }
    if (!agent) {
      if (misattributed) notes.push(`Credits the GitHub account ${misattributed.linksTo} instead of an agent; kept as-is: ${clip(raw)}`);
      else if (isKnownAutomation(name, email)) notes.push(`Known automation (${(splitIdentity(value).name).trim()}), kept as-is: ${clip(raw)}`);
      else notes.push(`Unknown agent, kept as-is: ${clip(raw)}`);
      return raw;
    }
    if (humanLike) {
      notes.push(`Email cannot belong to ${agent.name}, possibly a human co-author; kept as-is: ${clip(raw)}`);
      return raw;
    }
    if (seen.has(agent.id)) {
      dropped += 1;
      return null;
    }
    seen.add(agent.id);
    const line = `Co-authored-by: ${agent.name} <${agent.email}>`;
    const parens = value.match(/\(([^)]*)\)/);
    if (parens && parens[1].trim()) {
      notes.push(`Model info "${parens[1].trim()}" removed from the name; disclose it in Assisted-by (host:model): ${clip(raw)}`);
    }
    if (line !== raw) {
      notes.push(`${clip(raw)}  ->  ${line}`);
      if (agent.link.status === 'unlinked') notes.push(unlinkedNote(agent));
    }
    return line;
  };

  const renderEntry = (entry) => {
    if (entry.key !== 'co-authored-by') return [entry.raw, ...entry.cont];
    const line = fixCoAuthor(entry.raw, entry.value);
    return line === null ? [] : [line, ...entry.cont];
  };

  const groups = trailer ? trailer.entries.map(renderEntry).filter((g) => g.length > 0) : [];
  let moved = 0;
  for (const run of strays) {
    const group = [];
    for (const s of run) {
      if (s.key === 'co-authored-by') {
        const line = fixCoAuthor(s.raw, s.value);
        if (line !== null) group.push(line);
      } else {
        group.push(s.raw);
      }
    }
    if (group.length === 0) continue;
    moved += 1;
    notes.push(`Moved into the final trailer block: ${run.map((s) => clip(s.raw)).join(', ')}`);
    // Co-authored-by lines belong next to the other co-authors, before non-co-author trailers.
    let at = 0;
    groups.forEach((g, i) => { if (/^co-authored-by:/i.test(g[0])) at = i + 1; });
    groups.splice(at, 0, group);
  }
  if (dropped > 0) notes.push(`Dropped ${dropped} duplicate co-author line(s)`);

  const finalOut = groups.flat();
  if (trailer) {
    const origBlock = lines.slice(trailer.start, trailer.end + 1);
    if (moved === 0 && finalOut.length === origBlock.length && finalOut.every((l, i) => l === origBlock[i])) {
      // Nothing changed: hand back the original bytes (preserves CRLF endings).
      return { text, notes };
    }
  }

  const newLines = [...lines];
  const strayLineIndices = strays.flatMap((run) => run.map((s) => s.index - 1)).sort((a, b) => b - a);
  let removedBeforeBlock = 0;
  for (const idx of strayLineIndices) {
    newLines.splice(idx, 1);
    let removed = 1;
    // Collapse the double blank line left behind when the stray sat between paragraphs.
    if (idx > 0 && newLines[idx - 1]?.trim() === '' && newLines[idx]?.trim() === '') {
      newLines.splice(idx, 1);
      removed += 1;
    }
    if (trailer && idx < trailer.start) removedBeforeBlock += removed;
  }

  if (trailer) {
    // Stray lines always precede the block when a block exists.
    const start = trailer.start - removedBeforeBlock;
    const end = trailer.end - removedBeforeBlock;
    newLines.splice(start, end - start + 1, ...finalOut);
  } else {
    while (newLines.length && newLines[newLines.length - 1].trim() === '') newLines.pop();
    newLines.push('', ...finalOut);
    if (normalized.endsWith('\n')) newLines.push('');
  }
  return { text: newLines.join('\n'), notes };
}

// Commit messages are UTF-8. Decode transparently what Windows shells produce
// (PowerShell redirection writes UTF-16 with a BOM) instead of silently
// reading garbage that no check can fail on.
function readInput(file) {
  const buf = file === '-' || file === undefined ? readFileSync(0) : readFileSync(resolve(file));
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const rest = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf;
  if (rest.includes(0)) {
    console.error(`${file === '-' || file === undefined ? 'stdin' : file} contains NUL bytes and is not valid UTF-8 text. On Windows PowerShell 5.1, redirection writes UTF-16; run the redirect from Git Bash, or pipe through Out-File -Encoding utf8.`);
    process.exit(2);
  }
  return rest.toString('utf8');
}

function checkRange(range, registry, opts = {}) {
  const result = spawnSync('git', ['log', '--format=%H%x1f%B%x1e', '--end-of-options', range], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    const reason = result.error?.code === 'ENOBUFS'
      ? 'git log output exceeded the 64 MB buffer; scan a narrower range'
      : (result.stderr ?? '').trim() || 'git log failed';
    console.error(reason);
    process.exit(2);
  }
  const records = result.stdout.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean);
  let failedCount = 0;
  for (const record of records) {
    const [sha, ...rest] = record.split('\x1f');
    const body = rest.join('\x1f');
    const label = sha.slice(0, 7);
    const { issues, failed } = checkMessage(label, body, registry, opts);
    const shown = issues.filter(([lvl]) => opts.verbose || lvl !== 'info');
    if (shown.length === 0) continue;
    if (failed) failedCount += 1;
    for (const [lvl, code, detail] of shown) {
      console.log(`${label}  ${lvl.padEnd(5)}  ${code.padEnd(28)}  ${detail}`);
    }
    if (failed) console.log('');
  }
  console.log(`Scanned ${records.length} commit(s), ${failedCount} failed`);
  return failedCount === 0;
}

// `fix --write` may only rewrite message files inside the git directory (the
// documented workflow writes .git/COMMIT_TRAILER_MSG); anything else gets
// piped output, so an accidental path can never be damaged in place.
function guardWrite(file) {
  const probe = spawnSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    console.error('fix --write: cannot locate a git directory; refusing to write');
    return false;
  }
  const gitDir = resolve(probe.stdout.trim());
  const rel = relative(gitDir, resolve(file));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    console.error(`fix --write: ${file} is outside the git directory (${gitDir}). Write the message inside it, e.g. "$(git rev-parse --git-dir)/COMMIT_TRAILER_MSG", or pipe fix output instead.`);
    return false;
  }
  return true;
}

function resolveProduct(name, registry, model) {
  const { agent, ambiguous } = resolveAgent(name, '', registry);
  if (ambiguous) {
    console.error(`"${name}" matches several registry identities:`);
    for (const a of ambiguous) console.error(`  ${a.name} <${a.email}> [${a.linked}]`);
    console.error('These belong to one product writing several GitHub identities; the trailer email selects the entry. Pick the identity that matches the surface that ran the session.');
    return 2;
  }
  if (!agent) {
    console.error(`"${name}" is not in the registry. If it writes no trailer, list it in references/conventions.md instead; see SKILL.md for the evidence rules.`);
    return 2;
  }
  const host = agent.assistedBy ?? agent.name;
  console.log(`Co-authored-by: ${agent.name} <${agent.email}>`);
  if (model) {
    console.log(`Assisted-by: ${host}:${model}`);
  } else {
    console.error(`# add the disclosure line: Assisted-by: ${host}:<model> — the model name comes from the user or the UI; ask when unknown, never guess`);
  }
  if (agent.link.status === 'unlinked') {
    console.error(`# note: ${unlinkedNote(agent)}`);
  } else if (agent.linked === 'inferred') {
    console.error(`# note: ${agent.name}'s account linkage is unproven (linked=${agent.linked}); the co-author may not link on GitHub`);
  }
  return 0;
}

function usage() {
  console.log(`ai-commit-trailer

  check --message <file|->            Validate one commit message
  check --range <rev-range>           Validate a set of commits (e.g. origin/main..HEAD)
  fix   --message <file|->            Normalize one commit message, print to stdout
  fix   --message <file> --write      Rewrite the file in place (must sit inside the git directory)
  list                                Print the registry (--json for machine-readable output)
  resolve <product> [--model <m>]     Print canonical trailers for a registry product

Options
  --strict               Treat warnings as failures too
  --require-assisted-by  Fail when the Assisted-by host:model disclosure is missing or malformed
  --verbose              Show info-level notes (e.g. unverified emails)
  --help                 Show this help

Exit codes: 0 pass, 1 check failed, 2 usage, git, or registry error`);
}

function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    usage();
    return command ? 0 : 2;
  }

  const FLAGS = new Map([
    ['--strict', 'strict'],
    ['--verbose', 'verbose'],
    ['--require-assisted-by', 'requireAssistedBy'],
    ['--write', 'write'],
    ['--json', 'json'],
  ]);
  const VALUED = new Set(['--message', '--range', '--model']);
  const opts = { strict: false, verbose: false, requireAssistedBy: false, write: false, json: false, message: undefined, range: undefined, model: undefined };
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (VALUED.has(arg)) {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) {
        console.error(`${arg} requires a value`);
        usage();
        return 2;
      }
      opts[arg.slice(2)] = v;
      i += 1;
    } else if (FLAGS.has(arg)) {
      opts[FLAGS.get(arg)] = true;
    } else if (!arg.startsWith('--') && positionals.length < 1) {
      positionals.push(arg);
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
      return 2;
    }
  }
  if (command !== 'resolve' && positionals.length > 0) {
    console.error(`Unexpected argument: ${positionals[0]}`);
    usage();
    return 2;
  }

  const registry = loadRegistry();

  if (command === 'list') {
    if (opts.json) {
      console.log(readFileSync(REGISTRY_PATH, 'utf8'));
      return 0;
    }
    const wName = Math.max(...registry.map((a) => a.name.length), 4);
    const wEmail = Math.max(...registry.map((a) => a.email.length), 5);
    for (const a of registry) {
      console.log(`${a.name.padEnd(wName)}  ${a.email.padEnd(wEmail)}  ${a.linked}`);
    }
    return 0;
  }

  if (command === 'resolve') {
    if (positionals.length === 0) { usage(); return 2; }
    return resolveProduct(positionals[0], registry, opts.model);
  }

  if (command === 'check') {
    const checkOpts = { strict: opts.strict, verbose: opts.verbose, requireAssistedBy: opts.requireAssistedBy };
    if (opts.range && opts.message) {
      console.error('Use either --range or --message, not both');
      usage();
      return 2;
    }
    if (opts.range) return checkRange(opts.range, registry, checkOpts) ? 0 : 1;
    if (!opts.message) { usage(); return 2; }
    const label = opts.message === '-' ? 'stdin' : opts.message;
    const { issues, failed, errors, warns } = checkMessage(label, readInput(opts.message), registry, checkOpts);
    for (const [lvl, code, detail] of issues.filter(([l]) => checkOpts.verbose || l !== 'info')) {
      console.log(`${lvl.padEnd(5)}  ${code.padEnd(28)}  ${detail}`);
    }
    if (issues.some(([l]) => l !== 'info')) console.log(`\n${errors} error(s), ${warns} warning(s)`);
    else console.log('OK');
    return failed ? 1 : 0;
  }

  if (command === 'fix') {
    if (!opts.message) { usage(); return 2; }
    const { text, notes } = fixMessage(readInput(opts.message), registry);
    if (opts.write && opts.message !== '-') {
      if (!guardWrite(opts.message)) return 2;
      writeFileSync(resolve(opts.message), text, 'utf8');
    } else {
      if (opts.write) notes.push('--write ignored for stdin; output goes to stdout');
      process.stdout.write(text);
    }
    for (const note of notes) console.error(`# ${clip(note)}`);
    return 0;
  }

  usage();
  return 2;
}

export { loadRegistry, resolveAgent, classifyCoAuthor, humanLike, parseMessage, checkMessage, fixMessage };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
