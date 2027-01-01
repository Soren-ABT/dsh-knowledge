# Maintaining local model runtimes

For downloading and using models, see [Local models](local-models.md). This checklist covers changes to the plugin's inference dependencies.

## What ships

| Consumer | Direct dependency | Upgrade check |
| --- | --- | --- |
| Standalone tokenizer worker, strict token budgets, optional evidence readers | `@huggingface/tokenizers` | Keep the standalone cache version in `LOCAL_TOKENIZER_RUNTIME`. Probe cached JSON offline after an upgrade. |
| Embedding and reranking child processes | `@huggingface/transformers` | Confirm the local-only loader, q8 file names, pooling and output shapes on real cached models. |
| Transformers, OCR and optional evidence readers | `onnxruntime-node` | Check the native binding on each supported OS. OCR and Transformers share an installed version and run in separate processes. |

Keep these dependencies external in `build.mjs` and out of the browser. Node resolves them from the installed plugin. The standalone tokenizer worker uses the JavaScript encoder and two JSON files. It can run without loading Transformers or ONNX. The plugin still installs its inference libraries. A new model that fits an existing task normally needs no new npm package.

## Upgrading

1. Review the proposed runtime's native binaries, install scripts and supported Node versions. Check the pinned SDK and CI matrix in `.github/workflows/ci.yml`. CPU-only CI sets `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.
2. Use the pnpm version in `package.json`. Pin each direct runtime exactly and review the change to `pnpm-lock.yaml`. Check `pnpm why onnxruntime-node` and `pnpm why @huggingface/tokenizers` for splits. The web backend may use a different `onnxruntime-common`. A second native Node runtime deserves investigation.
3. Update the corresponding constants in `src/knowledge/local-model-runtime.ts`. A changed engine invalidates its readiness record. Preserve the model files for an offline recheck. If an upgrade changes tokenization or vector semantics, test existing indexes and plan reindexing before rollout.
4. Keep build permissions narrow. If a dependency needs a new install script, review its purpose and update `pnpm-workspace.yaml` and `scripts/verify-build-policy.mjs` together. The disposable DSH profile used by the packed smoke takes its decisions from that script.

## Verifying a source checkout

Prepare the matching sibling DSH SDK as described in [Contributing](../CONTRIBUTING.md). Run these commands from the plugin checkout.

```sh
node scripts/verify-build-policy.mjs
pnpm install --frozen-lockfile
pnpm run check
pnpm run verify:package
node scripts/smoke-worker-protocol.mjs
```

`doctor` checks the installed direct dependencies. The runtime tests check cache pins, lockfile versions and shared resolution across consumers. Package verification rejects bundled model weights, tokenizer data and inlined runtimes. The worker smoke uses a small in-memory vocabulary and needs no model downloads.

To test the installed engines against real weights without using the Internet, provide a cache root containing `Xenova/bge-small-zh-v1.5` and `Xenova/bge-reranker-base` with their q8 ONNX and tokenizer files. Build the plugin, then run the following command with your cache path.

```sh
node scripts/smoke-hf-local.mjs --models /absolute/path/to/local-models
node scripts/smoke-hf-local.mjs --models /absolute/path/to/local-models --interrupt
```

This test serves those files over loopback under disposable repository names, stops the file server and starts a fresh process. It checks retrieval, scoring, token previews, token budgets, cache migration, independent deletion, and missing-file behavior. The second run supplies a synthetic revision, cuts the first weights response after 1 MiB, and checks the follow-up Range and If-Range headers. Its network counters cover the monitored fetch calls. They do not measure machine-wide traffic.

For an engine upgrade, also run `pnpm run smoke:local-embedding` and `pnpm run smoke:local-rerank` with a disposable `DSH_HOME`. These tests can download real weights. Exercise the packed install with the pinned DSH CLI and repeat the tokenizer self-test with the network unavailable. Record model revisions, cache state and operating systems alongside the results.
