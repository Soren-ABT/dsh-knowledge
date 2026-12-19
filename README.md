# DSH Knowledge

Search a document library, follow a claim back to its source, and inspect the exact passage on the original page. Run Knowledge inside DeepSeek Harness, open it as a standalone service, or connect multiple Harness profiles to a shared index.

[Download the review candidate](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/tag/v3.0.0-rc.1) · [Review guide](./docs/REVIEW-GUIDE.md) · [中文](./README.zh-CN.md)

## Try it with three PDFs

**Quickest setup** — download the [prebuilt server](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/download/v3.0.0-rc.1/dsh-knowledge-server-3.0.0-rc.1.tar.gz), extract it and follow its [README](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/SERVER.md).

**From source**

Use Node.js 24.9 or later in the 24.x series and pnpm 11.7.0. The first install downloads the pinned packages. The demo uses keyword search and runs on a CPU without a model or a Harness account.

```sh
git clone https://github.com/averyjohnkucan-arch/dsh-knowledge.git
cd dsh-knowledge
pnpm install --frozen-lockfile
pnpm run build:server
node deploy/demo.mjs
```

Open the printed local URL. In **Recall Test**, enter **When can the Aster site open?** Open the commissioning record, switch between **Source** and **Original**, then check the handover and clearance dates.

The three records establish May 16, 2026 as the earliest opening. Handover was May 10 and the three-day wait ended May 13. The clearance took effect May 16. This exercise tests retrieval and the document viewer. A generated answer also requires a model.

The demo uses a temporary library on loopback. Stop it with Ctrl+C to remove its data. For a persistent library, use a deployment below.

## Choose a deployment

| Deployment | What runs where | Start here |
| --- | --- | --- |
| Combined plugin | A Harness profile hosts the tools, index and Knowledge panel. | [Install the full plugin](#install-the-full-plugin) |
| Standalone server | One process owns the library and serves the browser panel. | [Server configuration](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md#prebuilt-server) |
| Split services | A chat bridge connects to a shared indexer. A gateway routes users to their Harness profiles. Model workers can run on separate machines. | [Deployment guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md#three-guests-or-equivalent-native-processes) |

## Install the full plugin

Download `dsh-knowledge-3.0.0-rc.1.tgz` from the [GitHub release](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/tag/v3.0.0-rc.1). Use an isolated web profile with DeepSeek Harness `0.2.2-rc.5` and apply the [build permissions](./docs/USAGE.md#12-create-the-profile-and-write-the-build-policy) before installing.

```sh
dsh plugin --profile web add ./dsh-knowledge-3.0.0-rc.1.tgz
```

Restart Harness and open **Knowledge** in the sidebar. For the split setup, use the **bridge** archive in the chat profile instead. The two packages share an ID. Back up existing data and test with a fresh profile before migrating any older installation.

## What you can verify

- **Sources.** Import files or folders, connect a permitted drive, or refresh a web page. [OneDrive and SharePoint](./docs/sharepoint.md)
- **Retrieval.** Combine lexical and vector search, use a reranker, and inspect which retrieval mode ran. [Search guide](./docs/search-guide.md)
- **Citations.** Open extracted text from a citation and jump to the original page. OCR highlights use word boxes when available. [Viewer and OCR examples](./docs/GUIDE.md)
- **Deep Research.** Follow searches across documents, inspect evidence, and see progress, gaps and credit usage. [Research contract](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/RESEARCH.md)
- **Operations.** Configure identity, permitted libraries, scheduling, recovery and backup. [Operator runbook](./docs/it-runbook.md) · [Worker scheduling](./docs/SCHEDULER.md)

## Review status

**v3.0.0-rc.1 is a release candidate for independent review.** Start with the [review guide](./docs/REVIEW-GUIDE.md) for the build, paths to inspect, and outstanding field checks. Use the tagged source for repeatable results. Published packages from other branches may have different storage layouts and install steps.

[Architecture](./docs/architecture.md) · [Build and test](./CONTRIBUTING.md) · [Changes](./CHANGELOG.md) · [License](./LICENSE)

This fork builds on [Soren-ABT/dsh-knowledge](https://github.com/Soren-ABT/dsh-knowledge) and integrates with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
