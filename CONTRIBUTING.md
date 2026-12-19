# Contributing to dsh-knowledge

## Development setup

This checkout contains the Knowledge plugin, web panel, standalone server,
inference router, worker manager, deployment examples, tests and benchmarks.
The lockfile pins the Harness SDK packages at `0.2.2-rc.5` and the matching Zod
version. No sibling checkout or Git submodules are required.

Use Node.js 24.9.0 or newer in the 24.x series and pnpm 11.7.0. Download the
source ZIP for the revision you want to review and extract it, or clone
the development branch.

```sh
git clone --single-branch --branch main https://github.com/averyjohnkucan-arch/dsh-knowledge.git
cd dsh-knowledge
```

From the root of the extracted or cloned source, run the following commands.
The first install needs network access to the public package registry.
For a CPU-only setup, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` before installing.

```sh
node scripts/verify-build-policy.mjs
pnpm install --frozen-lockfile
pnpm peers check
pnpm run typecheck
pnpm run build:server
node deploy/demo.mjs
```

Open the printed local URL and use **Recall Test** to search for the Aster
opening conditions. Open **Commissioning.pdf** and check **Source** and
**Original**. Stop the demo with Ctrl+C. It uses temporary records and
requires no credentials, GPU or model download.

For the plugin and server test suites, run these from the same directory.

```sh
pnpm exec vitest run --maxWorkers=4
pnpm run test:server
```

The [deployment guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md) covers the shared server, the
separate Harness host and optional inference workers. The
[project checklist](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/docs/proxmox/MASTER-CHECKLIST.md) tracks remaining
qualifications. See the [grounding benchmarks](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/benchmarks/grounding/README.md)
for corpus preparation. Private libraries, accounts, model weights and
machine-specific state stay outside Git.

## Where to change retrieval

The paths below refer to a source checkout. The installable package contains the compiled plugin.

| When you change | Start here |
| --- | --- |
| Search filters, candidate retrieval, or fusion across queries | Search engine (`src/knowledge/search.ts`). HTTP calls `searchAuthorized(user, …)` with the signed-in identity. The tool calls `search()` or `deepResearch()`. Both paths converge on `searchAuthorized`. Test both callers when changing directory access rules. |
| Reranker behavior or the context attached to a hit | Search reranking (`src/knowledge/search-rerank.ts`) and context assembly (`src/knowledge/search-context.ts`). The service owns reranker state for its lifetime. |
| Automatic retrieval on a new message or follow-up | Query planning (`src/tool-knowledge/auto-retrieve-query.ts`) handles intent and identifiers. Evidence selection (`src/tool-knowledge/auto-retrieve-selection.ts`) applies score thresholds and per-base limits. The pre-step hook (`src/tool-knowledge/auto-retrieve.ts`) owns cancellation and per-agent history. |
| Source labels, clipping, or the text shown to the model | Evidence rendering (`src/tool-knowledge/render.ts`) applies the explicit-search and automatic-injection budgets. |
| Tool parameters, execution, or access | Use the matching search (`src/tool-knowledge/search-tool.ts`), library (`src/tool-knowledge/library-tools.ts`), or document (`src/tool-knowledge/document-tools.ts`) registration. Tool access (`src/tool-knowledge/tool-access.ts`) owns shared scope and approval checks. |

The tool plugin entry (`src/tool-knowledge/index.ts`) wires these registrations
and exposes the public helpers. When changing behavior, exercise the normal
tool, pre-step, or service entry in the relevant tests.

## Required checks

Run the checks relevant to your change before opening a pull request:

```bash
npm run verify:workspace
npm run typecheck
npm test
npm run build
npm run benchmark
npm run audit:prod
npm run verify:package
```

The workspace check is dependency-free and should run before `pnpm install` in
clean environments. It rejects missing or non-boolean native build decisions.

`npm run release:check` is the maintainer's final, non-publishing release gate.
It expects a clean Git working tree and never creates a tag, pushes, or
publishes to npm.

Changes involving paths, workers, native dependencies, OCR, SQLite, process
lifecycle, or installation must be tested on both Windows and Linux. Do not
download model weights in ordinary automated tests; isolate real-model checks
as an explicitly documented validation step.

## Pull requests

- Keep each pull request focused on one problem.
- Add regression coverage for behavior changes and bug fixes.
- Update both English and Chinese user documentation when user-visible
  behavior changes.
- Explain compatibility, security, storage migration, and release-note impact.
- Do not commit generated tarballs, model files, caches, credentials, or local
  DSH profiles.
- Treat lower retrieval benchmark scores as a behavior change that requires an
  explanation, not as a baseline file to update silently.

The maintainer performs npm publication and GitHub Release creation manually.
A pull request must not add credentials or publish from an untrusted context.

## How to review a change

Start with a reproducible user action. Trace the input through the reader,
storage and model boundary to the displayed answer. Include what happens
on cancellation, retry and reload. Give each finding a location, observed
impact and a failing example. Separate release blockers from style suggestions.

For retrieval changes, keep grading data separate from indexed documents.
Report missing evidence and unrelated hits separately. A correct title does
not prove the passage reached the reader. Confirm the quotation, page and
highlight, then check whether the answer covers every part of the question.
Record which checks used a simulated provider or a substitute OCR engine.

For maintainability, look for existing helpers before introducing another
limit, parser or state machine. Keep one owner for each deadline and explain
how it interacts with upstream deadlines. Check the cost of work repeated
per chunk, per token or per queue tick. Verify that a test fails for the
original behavior and keep useful negative controls.

Useful review references include the [code review skill](https://github.com/awesome-skills/code-review-skill),
[OpenHands simplification guide](https://github.com/OpenHands/extensions/blob/main/skills/code-simplifier/SKILL.md)
and [Google's reviewer guide](https://google.github.io/eng-practices/review/reviewer/looking-for.html).
Reading these references requires no installation.
