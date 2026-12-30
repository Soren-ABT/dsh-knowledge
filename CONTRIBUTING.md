# Contributing to dsh-knowledge

Thanks for improving dsh-knowledge. The plugin follows DeepSeek Harness (DSH)
closely, so a reproducible DSH compatibility anchor is part of the development
environment rather than an optional extra.

## Development setup

Start with `node scripts/doctor.mjs`. This offline check uses built-in Node modules and reports the SDK path and version, Git revision when available, SQLite capabilities, installed links and package entry points. Use `--json` for automation. After installation run `npm run verify:architecture` to check the runtime import graph. See [architecture and lifetimes](./docs/architecture.md) for module ownership and upgrade behavior.

If the sibling `dsh` path belongs to a desktop installation, leave it intact. Prepare a separate workspace following the steps below. From your working tree, pass the trusted plugin checkout in that other workspace to the following command.

```sh
node scripts/check-isolated.mjs /path/to/compatible-workspace/dsh-knowledge
```

The two lockfiles must match. This runs checks on a fresh copy of the current source, with a temporary DSH home and links to the prepared SDK and dependencies. It runs the doctor, architecture check, typecheck, tests, build, retrieval, catalog, panel and worker checks. It does not install packages or change the desktop profile. Dependency tools can update their own caches. Use a normal checkout to retain build artifacts.

Use Node.js `^24.22.3 || >=26.13.1` and the pnpm version declared by each repository.
Check out the repositories
as siblings because the development dependencies use `link:../dsh/...`:

```text
workspace/
├── dsh/
└── dsh-knowledge/
```

For this release, source builds use DSH `0.4.0-rc.2` at the commit below.
CI pins one published `@deepseek-ai/dsh` version and its matching source
commit. Build the host libraries in the sibling DSH checkout for its SDK types
and runtime modules. Installing the host dependencies also makes the
`storage-domain` copy of Zod available to the plugin. Both compile the same
document schemas, and installed plugins use the host's runtime peer. The Windows
and Ubuntu native jobs also install the tarball and boot the public CLI.

```bash
git clone https://github.com/deepseek-ai/deepseek-harness.git dsh
git -C dsh checkout 29eacede0b60be1d4943f53ab40854d55a207ffd
git clone https://github.com/Soren-ABT/dsh-knowledge.git dsh-knowledge
cd dsh
pnpm install --frozen-lockfile
pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries
cd ../dsh-knowledge
pnpm install --frozen-lockfile
```

## Where to change retrieval

| When you change | Start here |
| --- | --- |
| Search filters, candidate retrieval, or fusion across queries | [Search engine](src/knowledge/search.ts). Both the tool and the HTTP API call `KnowledgeService.search()`. |
| Reranker behavior or the context attached to a hit | [Search reranking](src/knowledge/search-rerank.ts) and [context assembly](src/knowledge/search-context.ts). The service owns reranker state for its lifetime. |
| Automatic retrieval on a new message or follow-up | [Query planning](src/tool-knowledge/auto-retrieve-query.ts) handles intent and identifiers. [Evidence selection](src/tool-knowledge/auto-retrieve-selection.ts) applies score thresholds and per-base limits. [The pre-step hook](src/tool-knowledge/auto-retrieve.ts) owns cancellation and per-agent history. |
| Source labels, clipping, or the text shown to the model | [Evidence rendering](src/tool-knowledge/render.ts) applies the explicit-search and automatic-injection budgets. |
| Tool parameters, execution, or access | Use the matching [search](src/tool-knowledge/search-tool.ts), [library](src/tool-knowledge/library-tools.ts), or [document](src/tool-knowledge/document-tools.ts) registration. [Tool access](src/tool-knowledge/tool-access.ts) owns shared scope and approval checks. |

The [tool plugin entry](src/tool-knowledge/index.ts) wires these registrations
and exposes the public helpers. When changing behavior, exercise the normal
tool, pre-step, or service entry in the relevant tests.

## Required checks

Run the checks relevant to your change before opening a pull request:

```bash
npm run verify:workspace
npm run typecheck
npm test
npm run build
npm run smoke:linked
npm run benchmark
npm run audit:prod
npm run verify:package
```

The workspace check is dependency-free and should run before `pnpm install` in
clean environments. It rejects missing or non-boolean native build decisions.

The linked-profile smoke test uses a compiled DSH checkout at `../dsh` or
`DSH_SDK_DIR`. It creates a temporary profile, checks the host's resolution of
runtime peers, starts the knowledge route on loopback and verifies the tools.
For the packaged CLI path, run `npm run smoke:packed` with the pinned DSH CLI
on PATH or set `DSH_CMD` to its JavaScript entry point.

After a build, `node scripts/smoke-worker-protocol.mjs` exercises the bundled
processes, including the graph worker's response to a missing pack. To also
test CPU inference with an existing [contextual model pack](./benchmarks/recall-lab/local-retrieval.md),
pass `--graph-dir /absolute/path/to/graph-pack`. This check does not download weights.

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
