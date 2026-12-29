# Contributing to EV Analytics

Thank you for improving EV Analytics. This guide is the canonical engineering workflow for human contributors. Start with `README.md` for the product overview, use the [architecture map](docs/architecture.md#where-to-start) to find implemented behavior, and use `docs/infrastructure-runbook.md` for environment provisioning and deployment.

## Coding Tools

Repository instructions in `AGENTS.md` define shared engineering and authorization
requirements for coding tools. Contributors choose their own tools and personal
model, agent, routing, and delegation settings; these are not a repository baseline.
Personal settings must respect the repository's engineering and review requirements.

## Development Setup

Use the repository-pinned Node.js version 22.22.2 from `.nvmrc`. Supported versions are 22.x ≥22.22.2, 24.x ≥24.15.0, and 26+.

```bash
nvm use
npm install
npm run dev
```

Create `.env.local` from `.env.example` before running outside mock mode. Never commit credentials or other secrets.

## Documentation Ownership

Detailed guidance belongs in one canonical document. Other documents should provide a short summary and link to that source rather than maintain a competing copy. `AGENTS.md` may repeat a small number of non-negotiable constraints because it is the executable repository contract for coding agents.

| Document | Canonical responsibility | Review when |
| --- | --- | --- |
| [`README.md`](./README.md) | Product overview, quick start, commands, and documentation navigation | Capabilities, prerequisites, commands, or entry points change |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | Human engineering workflow and documentation ownership | Coding, testing, review, or contribution policy changes |
| [`CODING_STANDARDS.md`](./CODING_STANDARDS.md) | Engineering judgement for code reviews | Reviewers need guidance on a recurring trade-off |
| [`enyaq-review`](.agents/skills/enyaq-review/SKILL.md) | How agents conduct independent reviews and verify fixes | Review procedure changes |
| [`AGENTS.md`](./AGENTS.md) | Durable repository instructions for coding agents | Agent constraints, required checks, or handoff rules change |
| [`docs/architecture.md`](./docs/architecture.md) | System overview, shared rules and task index | System boundaries, dependencies, shared rules or guide locations change |
| [Architecture topic guides](./docs/architecture/) | Implemented behavior, failure cases, limits and links to code and tests | Domain rules, data flows, persistence, authentication, navigation or analytics change |
| [`docs/adr/`](./docs/adr/) | Rationale and history for significant architectural decisions | A significant decision is introduced, reversed, or superseded |
| [`docs/infrastructure-runbook.md`](./docs/infrastructure-runbook.md) | Provisioning, deployment, validation, and operational troubleshooting | Schema provisioning, environment variables, hosting, or deployment changes |
| [`docs/design/`](./docs/design/) | Current UI design-system baseline and review checklist | UI-governance reference changes |

### Maintaining the architecture guides

Start with the [task index](docs/architecture.md#where-to-start). Give each
rule one home and link to it from related guides. For example, [tariffs](docs/architecture/tariffs.md#retirement)
explains when a version ends. [Sessions](docs/architecture/sessions.md#save-validation)
explains how a save checks the version.

Keep the overview short. In a topic guide, lead with the behavior a reader
needs to understand. Make important constraints, failure cases and limitations
easy to find. Link to representative implementation files, tests and ADRs.
Use the [glossary](GLOSSARY.md) for product terms.

Use a Mermaid diagram, timeline or table when it clarifies a relationship,
sequence or calculation. Keep the essential rule readable in Markdown.
Preview changed diagrams and check them against the code and schema.
`npm run docs:check` checks links and anchors but cannot verify diagram
rendering or the behavior described.

### When to update documentation

- Schema or RLS changes require review of the architecture guide, infrastructure runbook, and relevant ADRs.
- Toolchain or command changes require review of README, CONTRIBUTING, CI, and agent verification instructions.
- Architectural changes require an ADR and a current-state architecture update once implemented.
- Deployment changes require the hosting ADR and infrastructure runbook to change together.
- Analytics changes must document time boundaries, missing-value behavior, snapshot use, soft-delete treatment, and metric-specific energy semantics.
- UI-governance changes belong in the normative design baseline or checklist in `docs/design/`.

## Architecture and Domain Rules

Application code is organized into the app shell, feature domains, shared building blocks, and infrastructure adapters:

- `src/app/`: application composition and provider wiring
- `src/features/<domain>/`: domain components, hooks, services, and models
- `src/shared/ui/`: reusable, domain-agnostic UI primitives
- `src/shared/lib/`: pure helpers without infrastructure dependencies
- `src/infra/`: Dexie, Supabase, and mock implementations

Keep these boundaries intact:

- Features may depend on shared code and approved infrastructure interfaces.
- Shared and infrastructure code must not import feature code.
- Cross-feature imports must go through `src/features/<domain>/index.ts`.
- Prefer feature-local implementation before introducing a shared abstraction.

The product must remain offline-first. Creating or editing charging data must not require connectivity: write locally through Dexie and the outbox, update the UI optimistically, and synchronize with Supabase later. Keep Supabase private and authenticated with default-deny RLS.

Store money as integer cents, render EUR with European decimal formatting, accept comma decimal separators in numeric money and energy inputs, store dates in UTC, and preserve pricing snapshots on sessions. Missing optional measurements such as odometer, SoC, or energy values must remain unavailable rather than being converted to zero. Record significant architectural changes in `docs/adr/`.

## Code and Tests

Use strict TypeScript and React function components. Components use `PascalCase.tsx`, hooks `useName.ts`, services `nameService.ts`, and tests `*.test.ts(x)`.

Add concise JSDoc to exported interfaces, props types, and components. Comments should explain intent, important layout behavior, or domain constraints rather than repeat TypeScript. Do not add emojis to source, comments, or configuration unless they are intentionally rendered in the UI.

Keep tests beside the code they cover. Each test file should have a suite-level JSDoc block above its main `describe`, and each test should use `// Arrange`, `// Act`, and `// Assert` comments. Cover changed domain behavior and user workflows, with particular attention to offline sync, idempotency, retry behavior, pricing snapshots, and missing optional values.

For structural refactors, move code first without changing behavior. Make behavioral changes separately and add targeted tests.

## UI and Design Governance

Use `docs/design/design-system-baseline.html` as the default token and component baseline. Apply `docs/design/governance-checklist.md` to UI changes.

Verify affected mobile and desktop layouts, keyboard, focus, accessibility and 44px touch targets. Report the checks performed and any validation gaps briefly under Verification. If a screen intentionally improves on the baseline, identify the deviation as either `local exception` or `promote to master`.

Development may use as many screenshot captures as needed; publication should use only 1–3 representative, sanitized images that help reviewers assess the final change. Prefer a compact desktop/mobile or before/after comparison where useful. Exclude intermediate states, duplicates and routine test captures. Attach screenshots in the PR and avoid duplicating them in the linked issue.

Include the UI-evidence section only when screenshots are attached. If a screenshot would not meaningfully explain the change, or cannot be safely shared, omit that section. Do not mention private screenshots, local reports or their storage locations in the PR or issue. Keep substantive browser checks and validation gaps in Verification even when no screenshot is attached.

Data-entry workflows must remain practical one-handed and in poor connectivity. Use appropriate `inputMode` values for numeric fields, preserve localized decimal input, maintain touch targets of at least 44px, and keep offline and pending-sync state visible.

## Git Workflow

1. Start from an up-to-date `main` and create a semantic branch such as `feat/...`, `fix/...`, or `docs/...`.
2. Keep changes small and focused; avoid unrelated refactors.
3. Use Conventional Commits, for example `feat(sync): implement offline outbox queue`.
4. Include a commit body that explains the motivation and meaningful trade-offs rather than repeating the diff.

Before pushing, check every outgoing commit against the verified destination
base. For a branch targeting an up-to-date `origin/main`, use the following
sequence after obtaining publication authorization.

```bash
base=$(git rev-parse --verify refs/remotes/origin/main^{commit}) &&
  tip=$(git rev-parse --verify HEAD^{commit}) &&
  npm run commits:check -- "$base..$tip" &&
  npm run --silent github:check -- --commits "$base..$tip" &&
  git push --set-upstream origin HEAD
```

The first check requires a subject like `fix(sync): preserve offline edits`
and a body after a blank line. The scope and breaking-change marker (`!`)
are optional. Sign-offs and other `-by` lines, `Cc`, `Change-Id`, cherry-pick
notes and bare issue references do not explain a change. Reviewers assess
the explanation. The second check protects [publication privacy](#github-publication-privacy).
PR CI checks the actual base-to-head range, excluding the synthetic merge commit.
For an invalid existing commit, obtain authorization before rewriting history.

Do not commit directly to `main`. Automated coding agents may create local commits under the [authorization rules in AGENTS.md](AGENTS.md#working-rules). Agents still need explicit human authorization to push, open a pull request, merge, rewrite existing commit history, or deploy.

Dependabot automation may approve and enable squash auto-merge only for non-draft grouped npm development patch pull requests targeting `main` that change existing root `package.json` or `package-lock.json` files. GitHub's configured merge requirements, including signed-commit checks, still apply. This exception does not authorize agents to publish or merge their own changes.

### GitHub publication privacy

GitHub-facing text must never disclose local usernames, home directories, absolute machine paths, worktree or temporary paths, or private screenshot/evidence locations. This applies to PR and issue titles/descriptions, comments and outgoing commit messages. Use repository-relative paths for repository files. Omit references to private screenshots or local evidence reports; include UI evidence only when screenshots are attached. Inspect screenshots separately for sensitive content before attaching them; the text validator does not inspect images.

Prepare the exact outgoing text in files, including a separate file for its title when applicable. Run the dependency-free validator before every write, including edits intended to correct an earlier disclosure:

```bash
npm run --silent github:check -- --file pr-title.txt --file pr-body.md
npm run --silent github:check -- --stdin < comment.md
npm run --silent github:check -- --commits origin/main..HEAD
```

The command exits nonzero for a detected disclosure or invalid/unreadable input. It reports only source ordinals, line numbers and categories, never the matched text or input filename. At least one source is required. Multiple files, stdin and an outgoing two-dot commit range can be checked together. Verify the commit base against the destination before scanning; an empty or invalid range fails. Do not scan only the last commit when a push publishes several commits.

Chain the check and the authorized write with `&&` so a failed scan prevents publication. For example, after checking a prepared PR title/body:

```bash
npm run --silent github:check -- --file pr-title.txt --file pr-body.md &&
  gh pr create --title "$(cat pr-title.txt)" --body-file pr-body.md
```

Do not edit the prepared inputs between validation and publication. Do not bypass the gate using a raw CLI call or connector. After every write, retrieve the published title/body/comment into private local files, run the same validator and compare the retrieved text with the prepared content. Only then report publication complete. The checks do not themselves authorize a commit, push or GitHub write.

The validator detects common local path forms, encoded paths and the current local identity. Additional private identity tokens can be provided through the local, newline-separated `GITHUB_PUBLICATION_PRIVATE_TOKENS` environment variable; never commit those values. Known path forms are blocked even when they contain a different username. Repository-relative paths, public web links and units remain allowed.

This is a required publication workflow gate, not an interception of every possible `git`, `gh` or connector invocation. It cannot discover every arbitrary identity or private fact; retain a human-readable privacy review and inspect attachments separately. CI runs the validator's regression tests, but a CI failure after publication cannot prevent the original disclosure.

## Verification

Run focused tests while developing. Before proposing a push or pull request, run the complete verification gate:

```bash
npm run lint && npm run test -- --run && npm run build
```

For faster local feedback after a full test run, use Vitest's saved results:

```bash
npm run test -- --run --last-failed
npm run test -- --run --since-last-run
```

Use `--last-failed` to rerun previously failing tests. Use `--since-last-run`
to include previous failures and tests affected by changes to their recorded
dependencies. Vitest also includes tests with no saved result when using
`--since-last-run`. Run the full verification gate above before proposing a
push or pull request.

Vitest runs two projects. Tests of DOM-free layers, such as feature `model/`
code, run in plain Node; all other tests run in jsdom. The `nodeTests` globs in
`vitest.config.ts` define the split. A test under those globs that needs a DOM
can start with `// @vitest-environment jsdom`. CI splits the suite across three
parallel shards, and the required `test` check passes only when all of them pass.

Vitest and `@vitest/ui` must use matching versions. To open the test UI, run
`npm run test -- --ui` and open the authenticated URL printed by Vitest. Vitest 5
requires the token in that URL for the UI page and API access.

For documentation-only changes, run `npm run docs:check` and `git diff --check`; application tests are not required unless executable examples or documentation tooling changed.

Changes to the canonical schema, table-access rules, or the live RLS verifier must also run the standalone contract tests:

```bash
node --test scripts/schema-grants.node-test.mjs scripts/verify-rls-live.node-test.mjs
```

These tests use mocked network responses and do not validate live production RLS. CI always runs this command in its first test shard, independently of the Vitest suite.

For performance-sensitive changes, including dependencies, major UI work, or bundling/runtime changes, also run:

```bash
npm run build:analyze
```

Report notable bundle-size changes or top chunk drivers. For project-structure changes, report moved paths and their import-boundary impact.

## Pull Requests and Handoffs

Use the [project standards](CODING_STANDARDS.md) to review the implementation
and the issue to check each requirement. After behavioral review fixes,
have an independent reviewer check the changes and affected paths. At handoff
identify the reviewed revision, any subsequent changes and unresolved findings.
The [agent review procedure](.agents/skills/enyaq-review/SKILL.md) describes how
to split this work across reviewers.

Pull requests should include:

- the change type, a concise summary and reason, any linked issue, and an explanation of breaking impact;
- exact verification commands and results, meaningful coverage added or updated where relevant, and omitted checks or validation gaps;
- a UI-evidence section only when screenshots are attached: use 1–3 representative, sanitized images of the final change; report browser, keyboard/focus/accessibility and touch-target checks and validation gaps under Verification;
- conditional domain and security evidence for offline persistence and sync, money and date semantics, authentication and owner-scoped access, privacy, secrets, and import boundaries;
- canonical documentation or ADR updates, or why none were needed, plus known risks, follow-up work, operational steps, and intentional design deviations; and
- moved paths and boundary impact for structural changes.

When handing work to another contributor, summarize changed files, exact validation commands and results, omitted checks and gaps, relevant change and breaking type, conditional UI or domain evidence, and remaining risks. Report the hash and message of each commit created, or suggest a Conventional Commit message for uncommitted changes. A maintainer's local review counts as human review and does not require updating a pull request checkbox or adding a mandatory review comment.

## Security and Infrastructure

Do not commit secrets. Local Supabase credentials belong in `.env.local`; `.env.example` documents required keys. Preserve authenticated, owner-scoped RLS and the application's private, single-user posture.

Use `docs/infrastructure-runbook.md` for Supabase provisioning, environment validation, deployment, and operational troubleshooting.

Record the rationale for significant architecture decisions in `docs/adr/`. Git history preserves superseded feature designs and implementation plans without treating them as current documentation.
