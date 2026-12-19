# Reviewing DSH Knowledge 3.0.0-rc.1

Use the [tagged source](https://github.com/averyjohnkucan-arch/dsh-knowledge/tree/v3.0.0-rc.1) for a repeatable review. The plugin tarballs contain built code. The source tree also contains the server, deployment examples, benchmarks and tests. Model weights, credentials, private libraries and machine-specific profiles are external.

## Reproduce the build

Use Node 24.9 or newer within 24.x and pnpm 11.7.0. Run from the project root with `tar` available for server packaging. To skip optional CUDA downloads on a CPU machine, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` in the shell before installing.

```sh
node scripts/verify-build-policy.mjs
pnpm install --frozen-lockfile
pnpm peers check
pnpm run typecheck
pnpm run build:server
node scripts/verify-release.mjs --tag v3.0.0-rc.1
node scripts/verify-package.mjs
node deploy/pack-chat.mjs
node deploy/pack-server.mjs
```

## Check a local installation

```sh
node deploy/demo.mjs
```

1. Open the printed loopback address. The trial creates a temporary library containing three native PDFs.
2. Search for “When can the Aster site open?” Open the commissioning record. Compare the extracted passage with the same words in **Original**.
3. Look up the handover and clearance separately. The recorded dates are May 10 and May 16, 2026. Opening requires a three-day wait and effective clearance. The later date controls.
4. Stop the process with Ctrl+C. For a persistent library or scanned PDFs, follow the [server instructions](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md).

## Run the checks

```sh
pnpm exec vitest run --maxWorkers=4
pnpm run test:server
node scripts/benchmark-retrieval.mjs
node scripts/smoke-worker-protocol.mjs
node scripts/check-guides.mjs
node --test docs/proxmox/starter/tests/*.check.ts
```

The starter checks exercise deployment contracts. Use real hosts to validate a multi-machine installation. For the separate evidence evaluation, use the [grounding guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/benchmarks/grounding/README.md). Score retrieved passages, final answers and visible citations separately.

## Trace the system

| Area | Entry points | What to check |
| --- | --- | --- |
| Combined plugin | `cordis.patch.yml`, `src/knowledge/index.ts`, `src/tool-knowledge/index.ts` | Storage, model tools and the panel use one host profile. |
| Remote chat | `deploy/chat.patch.yml`, `src/bridge.ts`, `deploy/server.mjs`, `deploy/web.mjs` | The indexer controls access and returns the evidence available to the signed-in reader. |
| Processing | `src/knowledge/parsed-document.ts`, `ovis.ts`, `chunk.ts`, `multilane-embed.ts` | Verify page identity, cache freshness, restart recovery, and CPU fallback under memory pressure. |
| Search | `src/knowledge/search.ts`, `retrieval.ts`, `search-context.ts`, `src/tool-knowledge/auto-retrieve.ts` | Compare lexical, vector and hybrid results. Include similar names, conflicting dates, an empty selection and a missing answer. |
| Research | `src/tool-knowledge/research.ts`, `deploy/planner.mjs`, `deploy/inference/pool.mjs` | Watch progress and cancellation. Confirm a chat can proceed alongside two research runs. Check usage after retries. |
| Citations | `src/tool-knowledge/render.ts`, `src/ui/client/source-viewer.tsx` | Verify quoted text, numeric units, negation and the highlighted page in both views. |

## Compatibility decisions

This release uses the portable deployment source at `8ba9d8d` as its baseline. It incorporates [upstream through 6be6916](https://github.com/Soren-ABT/dsh-knowledge/commit/6be691616f3287b7e64df0db505e92ad43d5c84c) with manual resolutions for overlapping implementations.

- The merge adopts upstream selection semantics, JSON output handling, language and identifier matching, model session fixes, token estimation and packaging changes.
- The fork retains its SQLite search and vector cache, durable import journal, OCR workers, citation viewer, access controls and split services. Upstream's alternative INT8 index, catalog, pagination implementation and the associated benchmark results do not describe this build.
- The 1.x plugin, the earlier 2.0 rebuild and the 0.9.x integration line used different layouts. Use an empty profile and a separate data directory for this release. Preserve backups before any migration. In-place upgrades from every older line remain unqualified.

## Field checks still open

The [implementation record](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/docs/proxmox/IMPLEMENTATION.md) separates fixture coverage from live evidence. Verify Windows installation, physical GPU scheduling, real directory and drive permissions, host restart, restore, mixed-corpus retrieval, and complete research sessions on the target infrastructure. Independent review is pending.

For each result, record the revision, environment, test data, steps, expected behavior and observation. Keep credentials, personal records, model caches and private chat transcripts out of reports.
