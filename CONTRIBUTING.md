# Contributing

Thanks for taking the time to contribute. This repository is maintained by a
single maintainer, so short, focused changes are easiest to review.

## Before you start

- Read [SKILL.md](SKILL.md) for the trailer format and registry discipline, and
  [AGENTS.md](AGENTS.md) for the repository's commit rules.
- For a new agent identity, collect the exact `Co-authored-by` line, a public
  commit URL, and a vendor doc or source URL. Do not invent an email; a tool
  that writes no trailer belongs in `references/conventions.md`.
- For a bug, include the command, input message, Node and git versions, and
  actual versus expected output.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By
participating, you agree to uphold it. Report unacceptable behavior to the
maintainer as described in that document.

## Development

Requirements: Node 20 or newer and git 2.24 or newer (`check --range` uses `git log --end-of-options`). CI runs on Node 22 and 24.

```bash
node --test
node scripts/normalize.mjs check --message .git/COMMIT_TRAILER_MSG
```

## Pull requests

- Keep the diff focused: one logical change per PR.
- Use Conventional Commits in English (`feat:`, `fix:`, `docs:`, ...).
- Registry changes must pass the checklist in the pull request template and run
  `node --test`.
- If an AI assistant helped, add the `Co-authored-by` and `Assisted-by` trailers
  described in [AGENTS.md](AGENTS.md).
- Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.
- Use [Discussions](https://github.com/baiwumm/ai-commit-trailer/discussions) for usage questions and early ideas.
