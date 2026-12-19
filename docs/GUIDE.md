# dsh-knowledge user, administrator and developer guide

Start with the [plain-English search guide](search-guide.md) or the [IT deployment and audit runbook](it-runbook.md).

This guide covers the combined plugin on `main`. [Features](FEATURES.md)
describes current behavior, [Usage](USAGE.md) covers setup and verification,
and [Performance](performance.md) reports the isolated hardware tests.
[The December 7 review](REVIEW.md) describes an earlier snapshot.

> **Scope.** The plugin is a DSH bundle with three host rows
> (`knowledge`, `tool-knowledge`, and the browser client entry) plus a browser
> panel. Harness provides the web listener, storage, agent loop and tools.
> For standalone and split installations, use the [deployment guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md).

---

## 0. Read this first

### 0.1 Verification scope

Sections 3.4 and 7.9 are repeatable checklists for each deployment. Check them
against that site's identity provider, network policy, host and backups.
The integration tests use an isolated DSH home, a disposable Samba AD domain
and a Graph fixture. Windows installation and a production Microsoft 365
tenant remain site checks.

### 0.2 Version and artifacts

- Package version: `3.0.0-rc.1` (`package.json`).
- Bundle patch: `cordis.patch.yml` inserts the three rows and deployment
  defaults.
- Client bundle: `lib/client.js`, built from `src/ui/client/index.tsx` and
  declared through `package.json` → `dsh.client`.
- `node scripts/verify-release.mjs` checks `dsh.plugin.json`, package version,
  install examples, release notes and the issue template.

### 0.3 Conventions in this guide

- "Base" = a knowledge base (the panel calls it 知识库 / Knowledge base).
- "Document" = a row in a base: an uploaded file, a text note, a URL snapshot,
  or a directory container.
- "Chunk" = one indexed passage with its heading context and optional embedding.
- "AD mode" = `authMode: ad`; "trusted-local mode" = `authMode: none`.
- Paths are relative to the package root. File paths in prose are evidence for
  the described behaviour, not instructions to edit source files.

---

## 1. What the plugin is

`dsh-knowledge` gives DSH a local, durable knowledge library and makes it
available in three ways:

1. **A browser management panel** (sidebar **Knowledge**): bases, groups,
   imports, document/chunk preview, recall tests, per-base retrieval settings,
   local model management, and a citation source reader.
2. **Model-facing tools**: 17 `knowledge_*` tools for searching, reading,
   listing, importing, reindexing, and deleting, plus an optional
   `knowledge_omit_results` pruning tool.
3. **Automatic retrieval**: before an agent step, the plugin can search the
   enabled bases and inject a bounded, clearly-labelled block of evidence into
   the conversation, so imported facts reach the model without an explicit
   "use the knowledge base" instruction.

The implementation is deliberately split:

| Piece | Where |
|---|---|
| Durable domain (`bases`, global slot; legacy `documents` read once for migration) | `src/knowledge/domain.ts` over DSH `storageDomain` |
| Document metadata + chunk index (SQLite + FTS5 + float32 vectors) | `src/knowledge/chunkdb.ts` |
| Original bytes and parsed artifacts | `src/knowledge/store.ts`, `src/knowledge/artifacts.ts` |
| Parsing, OCR, MinerU, captioning | `src/knowledge/parse.ts`, `ocr.ts`, `ovis.ts`, `document-processing.ts` |
| Embeddings and reranking | `src/knowledge/embed.ts`, `local-rerank.ts`, `search-rerank.ts` |
| Retrieval | `src/knowledge/search.ts`, `retrieval.ts`, `search-context.ts` |
| Per-user ACLs and auth | `src/knowledge/acl.ts`, `src/knowledge/auth/` |
| SharePoint/OneDrive | `src/knowledge/sharepoint.ts` |
| HTTP surface | `src/knowledge/http.ts` |
| Model tools | `src/tool-knowledge/` |
| Client panel and source reader | `src/ui/client/` |

### 1.1 What it is not

- It is not a general web crawler. URL import accepts one HTML page or raw
  Markdown URL at a time (8 MiB / 30 s, SSRF checks), and the optional scheduled
  refresh only refreshes documents already imported from URLs.
- It is not an SMB ACL index. The chunk database does not store SMB ACLs; AD
  access is checked live against the file server (or against a Graph snapshot for
  SharePoint), either before or after ranking. See §8.
- It is not a multi-tenant server. Sessions end on restart. Crashes can leave
  temporary Kerberos caches behind. Two profiles that share `DSH_HOME` share the same library and
  the same plaintext domain file. See §6.7.
- It does not rewrite already-rendered chat context. `knowledge_omit_results`
  only filters future retrieval; text already returned stays in history until
  normal compaction (`src/tool-knowledge/prune-tool.ts`).

---

## 2. Architecture

### 2.1 Runtime topology

```
┌──────────────────────────── DSH host process ────────────────────────────┐
│                                                                          │
│  webServer  ── /knowledge/* ──► knowledge route (src/knowledge/http.ts)  │
│                                      │                                   │
│                                      ▼                                   │
│  storageDomain ───────────────► KnowledgeService (src/knowledge/index.ts)│
│    bases/global                      │          │          │             │
│                                      │          │          └──► tools     │
│                                      │          │                (tool-knowledge)
│                                      │          └──► auto-retrieve (agent/pre-step)
│                                      ▼                                   │
│                         ┌────────────┴────────────┐                      │
│                         │                         │                      │
│                  chunk SQLite               raw + artifacts              │
│                  (FTS5 + BLOBs)              (files on disk)              │
│                         │                                                │
│          ┌──────────────┼──────────────┐                                 │
│          ▼              ▼              ▼                                 │
│    local embedding  local rerank   OCR / MinerU                          │
│    worker pool      child process  child process / HTTP                  │
│          │                                                               │
│    query routing depends on the embedding provider                        │
│                                                                          │
│  browser client bundle (lib/client.js) ── sidebar entry + Knowledge panel  │
└──────────────────────────────────────────────────────────────────────────┘
        │                                                   │
        ▼                                                   ▼
  SMB3 file server (AD ACL probes)                  Microsoft Graph (SharePoint)
```

The service mounts the route in its constructor through `ctx.effect(() =>
ctx.webServer.register(knowledgeRoute(this)))` (`src/knowledge/index.ts`).
The route awaits `service.whenReady()` before handling any request, so a storage
failure is reported rather than silently serving an empty library
(`src/knowledge/http.ts`, `whenReady`).

### 2.2 Host service lifecycle

- `KnowledgeService` extends Cordis `Service`; it injects `webServer` and opens
  the knowledge storage domain when the plugin initialises.
- If `storageDomain` is absent, the service records a storage error and every
  store-backed request answers 503 `storage_unavailable`; it does not open an
  empty in-memory library. The `MemoryStore` fallback is opt-in only through
  `DSH_KNOWLEDGE_ALLOW_MEMORY=1` (tests and headless development; the vitest
  config sets it).
- Startup does, in order: open the domain; open/heal the chunk SQLite; migrate
  legacy chunks from `knowledge.json`; move any documents the domain unit still
  holds into the SQLite document table (one time, marker
  `documents-migrated=1`) and remove the copied rows from the unit; reconcile
  documents, chunk counts, raw files, and orphan chunks; restore startup
  recovery for interrupted imports;
  reapply persisted runtime overrides (`localModelCacheDir`, `hfEndpoint`,
  worker idle timeout); configure directory sync schedules; validate configured
  local rerankers in the background; start interrupted-import recovery; and arm
  the hourly URL-refresh sweep (`[Service.init]` in `src/knowledge/index.ts`).
- Teardown aborts URL work, closes the chunk DB, disposes local embedding,
  rerank, and OCR workers, disposes MinerU deployment, and removes every AD
  ticket cache it created.

### 2.3 Storage model

The durable domain is one DSH storage-domain record:

| Table/slot | Contents |
|---|---|
| `bases` | id, name, description, group, per-base `config`, timestamps |
| `documents` | **Legacy only.** Old units still validate; `openStore` copies these rows into SQLite once, then removes them from the unit (one `deleteMany` write) so base touches no longer rewrite a multi-megabyte payload. |
| global slot | runtime config overrides, groups list, invocation toggle and enabled base ids, default base ID and clearing preference, storage identity, scrypt admin password hash |

The chunk database is a separate SQLite file owned by the plugin:

| Table | Purpose |
|---|---|
| `document` | one row per document: id, indexed base id, the full `KnowledgeDocument` as JSON, created/updated timestamps |
| `chunk` | one row per chunk: text, heading/context, source spans, float32 embedding, embedding model, FTS surrogate key |
| `chunk_fts` | external-content FTS5 table with the trigram tokenizer, kept in sync by triggers |
| `document_generation_stage` / `_chunk` / `_commit` | generation journal for crash-safe publication |
| `chunk_meta` | migration markers |

The SQLite vector search streams rows that do not fit its shared cache.
The defaults allow 1 GiB across up to 128 bases. Above 400,000 vectors in
a base, search compares compact sign bits first and normally selects 512
candidates by Hamming distance for exact cosine scoring. A relevant passage
can fall outside that shortlist. Test representative queries on the full
library before relying on a large index. See [cache limits](FEATURES.md)
and `src/knowledge/chunkdb.ts`.

Downgrade caveat: after the one-time migration, documents live only in
`knowledge-chunks.sqlite`. A build that still reads `documents` from the
storage-domain unit will show an empty document list. Keep a pre-upgrade backup
of both files if you may roll back.

Default filesystem layout (all relative to `DSH_HOME`, which defaults to
`~/.dsh`):

| Path | Contents |
|---|---|
| `storages/knowledge.json` | storage-domain unit with the JSON backend (bases, global config, and any pre-migration document rows); confirm your profile's backend |
| `storages/knowledge-chunks.sqlite` | document metadata + chunk database; WAL mode, so `-wal` and `-shm` are part of a consistent copy |
| `storages/knowledge-raw/<baseId>/...` | original uploaded/path/file bytes |
| `storages/knowledge-artifacts/<baseId>/<docId>/<revision>/...` | parsed manifests, blocks, assets |
| `storages/knowledge-ocr3/ocr3` | Managed OvisOCR3 install created by the plugin (`ocrInstallDir` overrides); auto-discovered and preferred over the legacy path |
| `storages/knowledge-markdown-v1/ocr/ocr3` | Legacy OvisOCR3 install; discovered read-only and never written or removed |
| `cache/dsh-knowledge/local-models/<model>` | default local embedding/rerank cache (`localModelCacheDir` empty) |
| `storages/knowledge-chunks.sqlite` directory + `mineru-management.json` | managed MinerU state |

`chunkStorePath` selects the SQLite file. Its directory contains
`mineru-management.json` and `knowledge-store-owner.json`. The first
database keeps originals and artifacts there. Additional databases in that
directory use `knowledge-stores/<hash>/` with their own ownership receipt,
originals and artifacts. Keep the database filenames unchanged.
`localModelCacheDir` changes the model cache root.

### 2.4 Ingestion pipeline

```
file/path/URL/text
      │
      ▼
SUPPORTED_DOCUMENT_EXTENSIONS / URL policy
      │
      ▼
persist placeholder + raw bytes (path imports and uploads)
      │
      ▼
parseDocumentBuffer (PDF, DOCX, legacy DOC, PPTX, XLSX, EPUB, HTML,
                     Markdown/text/CSV/JSON/log) or MinerU
      │
      ├─ PDF with no usable text layer → OvisOCR3 (auto-discovered) → text
      ├─ optional image/table captioning (OpenAI-compatible or Ollama VLM)
      └─ optional MinerU (cloud or local V1) for structured output
      │
      ▼
chunkParsedDocument / chunkText / semantic merge / token-limit refinement
      │
      ▼
embedding batches (memory-safe batch cap; library-wide hash reuse)
      │
      ▼
stage generation → commit chunks + document in one recoverable step
```

Key ingestion properties:

- Supported extensions: `txt, md, markdown, mdx, csv, html, htm, json, log,
  pdf, docx, doc, pptx, ppt, xlsx, xls, epub` (`src/knowledge/parse.ts`).
- A row is created before parsing; the panel shows `pending`/`processing` and
  then `completed`/`failed`. A failed import keeps its row and raw copy so it can
  be reindexed.
- Ordinary uploads use the source hash to detect duplicates within a base.
  Reimporting a path synchronizes its existing tree. Separate SMB paths and
  distinct Graph items can contain identical bytes and have different access
  rules, so they keep separate records.
- `chunkSize`/`chunkOverlap` are **token budgets** converted to characters using
  the document's measured chars/token ratio (`src/knowledge/chunk.ts`). The
  deployment patch sets 800/100; the schema defaults are 1024/200.
- File uploads can run five at once per base. Directory imports and
  background reindexes allow one to eight documents per job. All bases
  share the global parser limit.
- Server scans support eight directory levels. Flat discovery and path
  estimates count up to 60,000 supported files per pass. A flat scan reports `partial` and a limit error if it omits content.
  Tree sync counts only changed or added files. Browser uploads use a separate
  per-file path.

### 2.5 Retrieval pipeline

`KnowledgeSearch.search` (`src/knowledge/search.ts`):

1. Normalises the primary query and up to three extra query variants.
2. Resolves the scope (`baseId`, `baseIds`, or all bases) and the metadata
   filter (`docIds`, `excludeDocIds`, title includes/excludes, source types,
   update-time bounds). Exclusions are applied before candidate limits.
3. Runs the lexical FTS5 lane and, when embeddings are configured, the vector
   lane using the configured query embedding provider. `auto` mode uses hybrid when vectors exist
   and lexical otherwise.
4. Fuses the two ranked lists with reciprocal rank fusion (RRF), with
   `rrfVectorWeight` weighting the vector lane; optional MMR for diversity.
5. Optionally reranks the candidate pool with a local cross-encoder or a remote
   rerank endpoint (`rerankModel`, `rerankCandidates`, `localRerankTimeoutMs`).
6. Applies the vector/relevance threshold only where the score is comparable
   (raw cosine for vector mode, reranker relevance); raw BM25/RRF scores are not
   thresholded.
7. Attaches a bounded context window (±`siblingChunks`, token budget 768) to
   each hit and returns lane-level diagnostics (`retrieval`, `scoreKind`,
   `rerank`).

`auto` mode never silently turns into an error when embeddings fail: it logs a
warning, reports the vector lane's error code, and returns lexical results.

### 2.6 Model-facing tools

`src/tool-knowledge/index.ts` registers tool access, search, library, document,
prune, and auto-retrieval behaviour. The tools consume the host
`KnowledgeService`; they do not publish their own storage. Every tool is gated
by the invocation switch (the panel's Knowledge on/off toggle and per-base
scope) and permanent deletes additionally go through DSH's one-shot approval
(`src/tool-knowledge/tool-access.ts`).

### 2.7 Browser client

`src/ui/client/index.tsx` registers:

- a sidebar footer action that opens the Knowledge panel;
- a full-screen panel portaled to `document.body`, with base navigation,
  document table, dialogs, recall test, and per-base settings;
- a `sidebar.right.pane.tab` source reader that opens when a citation link with
  `chunk=` is clicked (`src/ui/client/source-viewer.tsx`);
- a Settings → Local Models section for downloads, cache directory, mirror,
  Ollama, and Ovis status.

The client bundle is built as a `window.__ModuleLoader__.load({...})` factory
(`build.mjs`) and is declared through `package.json`'s `dsh.client` block.

### 2.8 Two example flows

**Panel search**

1. Panel calls `POST /knowledge/search` with `{ query, baseId }`.
2. `searchAuthorized(user, request)` applies pre- or post-filtering in AD mode
   (`src/knowledge/index.ts`).
3. The service returns hits with a `contextWindow`; the recall panel renders
   scores, timing, and a copyable citation.
4. A PDF citation opens the entire document in one scrollable pane centered on
   the match. Boxes move with the page. **Return to citation** restores the
   reading position. The extracted text view looks up the exact chunk ID.

**Agent search**

1. The model calls `knowledge_search` with `query`/`userMessage`, optional
   `baseIds`, `keywords`/`extraQueries`, and metadata filters.
2. The tool intersects the requested bases with the saved invocation scope and
   calls `knowledge.search` as the service principal.
3. In AD mode, model tools have no personal ticket. They can read explicitly
   shared bases, including shared SMB and Graph sources, and unowned internal
   bases. Use the signed-in panel to search restricted sources.
4. The tool renders a bounded citation-friendly text block (8,192-token ceiling)
   and a structured `citations` array.

---

## 3. Install, upgrade, and verify

### 3.1 Prerequisites

| Requirement | Notes |
|---|---|
| Node.js | The plugin supports `^22.19.0` or `>=24.0.0`. Use Node 24.9.0 or newer for the tested host. |
| DSH | A DSH version that provides `webServer`, `storageDomain`, `tools`, `systemPrompt`, and the client slots used here. The tested DSH version is `0.2.2-rc.5`. |
| Profile build permissions | `allowBuilds` in the profile's `pnpm-workspace.yaml` with the five required entries below. |
| Disk | Chunk DB + raw + artifacts + local models (Qwen3-Embedding-0.6B quantized ONNX about 585 MB or managed OpenVINO FP16 about 1.21 GB before the environment, download cache and backups, bge-reranker-base about 280 MB) + optional Ovis/MinerU. |
| Network | Hugging Face (or `hfEndpoint` mirror) for local models; Graph for SharePoint; SMB/LDAP/KDC for AD; OpenAI/Ollama/rerank endpoints if configured. |

Merge the entries below into the shared profile and preserve the other plugins'
decisions. The repository's `scripts/verify-build-policy.mjs` checks the source
workspace, where the list must contain exactly these five entries.

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

Why `tesseract.js: false`: the runtime OCR path is OvisOCR3; the package is
still a dependency/externalized module but its install script is not needed.
Changing it to `true` fails the workspace build-policy check. Do not "fix" this
to `true` unless the OCR path changes.

### 3.2 Fresh profile install

1. Choose a [staging home and web profile](USAGE.md#11-prerequisites).
2. [Initialize the profile and merge its build policy](USAGE.md#12-create-the-profile-and-write-the-build-policy).
   The built-in web template already has a `pnpm-workspace.yaml`. Keep its
   existing settings and merge `allowBuilds` into that file.
3. [Prepare the source checkout and install one verified archive](USAGE.md#13-install-from-the-tarball).
   The project lockfile includes the Harness SDK and Zod. If you already
   have a verified archive, use its recorded checksum and skip the build.
4. [Enable the web client](USAGE.md#14-enable-the-web-half) and confirm the
   panel loads before importing documents.

The plugin's patch inserts the rows; do not edit the profile's
`cordis.patch.yml` by hand unless you are intentionally overriding deployment
defaults. The Browser panel can override runtime settings (persisted in the
knowledge domain); `authMode` and `ad*` are deployment-only.

### 3.3 Health checks

Replace `<base>` with the DSH origin and add a session cookie if the deployment
uses `local` or `ad` mode. In `none` mode every request is the trusted local
admin and requires a loopback peer with a loopback `Host` by default.
In every mode, non-GET requests need `x-dsh-knowledge-management: 1`.

```sh
curl -sS '<base>/knowledge/auth/status'
# {"ok":true,"value":{"mode":"none","signedIn":true,...}}

curl -sS '<base>/knowledge/config' | head -c 400
curl -sS '<base>/knowledge/bases'
curl -sS '<base>/knowledge/stats'
curl -sS -X POST '<base>/knowledge/search' \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"query":"smoke test","topK":3}'
```

Expected: every response is `{"ok":true,"value":...}`; a 401/403 means auth or
permissions; a 503 `storage_unavailable` means the chunk DB or domain could not
be opened. For `local`/`ad`, first `POST /knowledge/auth/login` with
`{"username":"...","password":"..."}` and reuse the returned `dsh_kb_session`
cookie.

### 3.4 Smoke-test checklist

Use a disposable profile and a small, non-sensitive corpus.

- [ ] Plugin row is present and enabled; the sidebar shows **Knowledge**.
- [ ] Panel opens; no console error; `GET /auth/status` matches the expected
      mode (`none`, `local`, or `ad`).
- [ ] Create a base; create a group; move the base into it; reload the page and
      verify both persisted.
- [ ] Add a text note; wait for `completed`; search a distinctive phrase in
      Recall Test and see a hit with score/time.
- [ ] Add a small PDF (with a text layer); verify preview, chunks, and a page
      citation link (if the PDF has page metadata).
- [ ] Add a scanned PDF only if OvisOCR3 is installed; otherwise verify the
      clear "unavailable/install" error instead of a crash.
- [ ] Drag a file onto the base; verify conflict handling and the default-base
      behaviour when no base is selected.
- [ ] Import a Markdown URL; refresh it; verify `changed=false` on an unchanged
      page.
- [ ] In chat, call `knowledge_search`; verify a hit, a source line, and a
      clickable citation; click it and verify the sidebar highlight.
- [ ] Call `knowledge_list_bases`, `knowledge_list_documents`,
      `knowledge_read_document`, and `knowledge_stats`.
- [ ] Enable "automatic retrieval"; ask a factual question and verify a bounded
      untrusted-reference block appears (or that it is suppressed when the score
      gate fails).
- [ ] If AD mode: sign in; verify base/document/search filtering for two users;
      verify a denied document's raw URL returns 404; verify a shared base
      bypasses the SMB probe. Verify a ticketless tool can list the shared
      base but cannot list a separate restricted SMB base.
- [ ] If SharePoint: sync a small library; verify created/updated/deleted
      counts, delta cursor behaviour on a failure, and per-item ACL filtering.
- [ ] Back up and restore into a separate `DSH_HOME`; verify the restored
      library opens, searches, and can reindex from raw.

### 3.5 Upgrade notes

- `0.7.x → 0.8.x`: no storage migration is described for these changes. New
  runtime keys (`autoRetrieveMode`, `acknowledgeFirst`) default safely; old
  configs continue to load.
- `0.6.x → 0.7.x`: OvisOCR3 replaced the Paddle/Tesseract path; scanned PDFs
  now require the managed Ovis install. Citations became chunk-aware. The SMB
  folder-probe default and `smb.verifyFiles` opt-in arrived in 0.7.1.
- Rebuild a base after changing its embedding model. The service refuses a
  direct model switch on a populated base and directs you to "Rebuild base"
  (`src/knowledge/index.ts`).
- After changing `chunkSize`/`chunkOverlap`/chunking mode, only new imports use
  the new settings until you reindex the affected documents/base.
- Keep backups before upgrading: the plugin's SQLite and domain files are
  coupled, and startup reconciliation is allowed to delete orphan chunks/raw
  files.

---

## 4. End-user guide

### 4.1 Opening the panel and signing in

- Open **Knowledge** at the bottom of the DSH sidebar. The panel is a full-screen
  dialog; `Esc` closes it (or the foreground popup/dialog first).
- `authMode: none`: no sign-in; the local admin identity is used.
- `authMode: local`: first run shows "Set admin password" (minimum 10
  characters). Later runs show the password form. There is no password-change
  form in the panel; an administrator can call `POST /knowledge/auth/password`
  while signed in.
- `authMode: ad`: enter the domain account and password. A user with no group
  in the group policy file cannot sign in. The session lasts
  `sessionMinutes` (default 10, maximum 60) and a server restart signs everyone
  out.
- The header shows the signed-in name and a sign-out button. A reader without
  `settings` sees the workspace but cannot save base settings; attempts return
  403 (see the review for the UI polish issue).
- On first run the client polls `/knowledge/setup-status` every 3 seconds and
  shows a small banner until the required local embedding/reranker models are
  ready. On Linux x86-64, setup also waits for the OCR pipeline. On other
  platforms OCR is optional. A 401 or 403 response stops the check. Signing
  in starts it again.

### 4.2 The navigation pane

| Control | What it does |
|---|---|
| Base filter | Filters base names only (not documents). |
| **New base** | Creates a base; optional group; optional SharePoint/OneDrive source if the Graph app is configured. |
| **New group** | Creates a base group. Groups are a display/organisation layer; they do not affect retrieval. |
| Group header | Collapse/expand; group menu: rename, create base in group, delete group (bases become ungrouped). |
| Base row | Select; shows default star, document count, total characters. |
| Base menu | Set as default, rename, move to group, create group, delete (with confirmation). |
| Bottom toggle | Enable knowledge and choose the bases available in chat. Unchecking the last base disables invocation. |

The default-base API chooses the saved import target. In the panel, dropping
files with no selection creates a new base named after the first accepted file.
A reader’s new base is private.

### 4.3 Base detail header

- Base name, shared badge (AD mode), source lines (directory path, file name,
  URL, "node" for text, Graph target).
- Stats chips: source items (documents, including directory containers),
  parsed docs with stored raw copies, chunks, approximate tokens, characters,
  embedded yes/no, vector dimensions.
- **Recall Test** and **Settings** buttons.
- For a Graph base: **Sync now**, drive target, last sync time, and
  created/updated/deleted/failed counts; a settings gear opens the Graph
  connection dialog for administrators.
- On populated bases, settings users can choose **Rebuild base** to make a new copy with a different model. The button turns red when some embedded chunks were produced
  by a different model than the current config (`staleEmbeddings`).

### 4.4 Adding sources

The **Add source** menu has five entries:

| Entry | What it creates | Notes |
|---|---|---|
| File | A file document with a stored raw copy | Interactive picker caps at 20 files; each file is pre-checked at 90 MiB by the client; unsupported extensions are skipped with a warning. |
| Directory | A nested directory tree uploaded as file copies | No item cap; hidden/unsupported files skipped; each file is still limited by the client 90 MiB check. |
| Path | A file or directory imported from an absolute path on the DSH host | Requires `sync`. Arbitrary host paths also require `settings`. An authorized operator can import from an approved SMB root in a private base while signed in, subject to SMB access checks. Scans recurse to depth 8. Delegated scans keep unseen files. |
| URL | One HTML page or raw Markdown URL | 8 MiB / 30 s; SSRF policy; stores a Markdown snapshot. |
| Text | A plain-text note | Title + body; chunked/embedded like any document. |

Folder/directory bases:

- A directory uploaded through the picker has no server path; it is a set of
  uploaded copies and cannot be rescanned from disk until you bind an absolute
  path (`Directory` row menu → **Bind disk directory** / **Edit source path**).
- **Rescan directory** reads a bound `sourcePath`, adds new files and updates
  changed ones. An AD operator with `sync` alone may see only part of the
  share. That scan keeps unseen files. To remove indexed copies of deleted
  files, run an approved scheduled scan or ask an administrator with `sync`
  and `settings` to rescan the verified directory.
- Operators can enable [recurring integrity checks](USAGE.md#414-check-file-integrity-in-the-background) on the indexing server. They verify tracked files and saved copies, retry recoverable index problems and process drive changes. Keep folder schedules to discover new files.
- Per-source automatic sync is available for top-level path-bound directories:
  0 (manual), 5, 15, or 60 minutes. The scheduler uses a fixed delay and does
  not overlap runs.
- Rescan progress shows the scanned entry count and the most recent relative
  path; reopening the base while a scan runs reconnects to its status.

### 4.5 The document table

Rows show title, type, status, updated time, and a menu. Click a file/text/URL
row to open the detail panel; click a directory row to drill in. `Back to parent`
returns. The menu includes:

- Preview original (text/PDF/source), view chunks, evidence (if structured
  processing exists);
- Cancel processing (when pending/processing);
- Reindex, reparse, rechunk;
- Refresh URL (URL documents only);
- Rescan directory / bind source path / auto-sync (directory rows);
- Delete (with a cascade confirmation for non-empty directories).

Select up to 10,000 items per batch to reindex or delete. A folder counts
as one item, including its contents. For larger selections, use smaller
batches or select their parent folders. A batch delete preflights every
outermost root and asks for a recursive confirmation when any directory is
non-empty.

### 4.6 Document detail and the evidence reader

The detail panel has tabs:

| Tab | Shows |
|---|---|
| Preview | Stored raw text (bounded preview), or a PDF preview up to 100 MiB. |
| Chunks | Ordered chunks with headings and expand/collapse. |
| Evidence | Structured blocks, page indices, normalized regions, assets, and continuation; available when the document has `processing` metadata. |

Click either citation link to open **Original** beside the chat. The viewer
scrolls to the cited passage when it can verify the match. Scroll through
the document in either direction. PDF highlights stay attached to their
page as you scroll or zoom. The text view loads adjacent sections as you
move. **Return to citation** takes you back. An ambiguous or unavailable
passage can leave the document unmarked. Use **Open original** to inspect
the source file when available.

### 4.7 Status meanings

**Document status** (`DocumentSummary.status`):

| Status | Meaning | What to do |
|---|---|---|
| `pending` | Waiting for a complete index | Check queued jobs, pause state and model availability. |
| `processing` | Parsing or embedding now | Watch `indexingPhase`/`indexingProgress`; cancel if needed. |
| `completed` | Vectors are ready, the index is intentionally empty, or keyword-only indexing finished with saved passages. | **Ready** means indexing finished. **Partial** means some content needs review. Keyword-only bases do not need a vector retry. |
| `failed` | Parsing or embedding failed | Hover/see `errorCode`: `interrupted`, `dimension_mismatch`, `parse_failed`, `embedding_provider`; reindex from the stored raw copy. |

Directory rows have no chunk status; they show **Importing** while any
descendant is processing and **Ready** otherwise.

**Processing completeness:** `complete`, `partial`, `unknown` comes from the
processor. A `partial` MinerU result can be missing pages. The built-in
Ovis adapter rejects incomplete reports before publishing any text.

**Base stats:** `documentCount` counts source items including directory
containers; `storedDocCount` counts docs with a stored raw copy. The `/stats`
route uses the chunk database's actual `chunkCount`, while the base-list summary
uses the document rows' counts. `embedded` is true when **at least one** chunk
has a vector (`chunkStats` uses `LIMIT 1`), so a mixed base can report
`embedded: true` even if some documents are lexical-only;
`staleEmbeddings`/`staleChunkCount` indicate a model mismatch.

**SharePoint sync status:** `synced`, `unchanged`, `partial`, or `failed`.
`partial` means at least one item failed or the run hit a page/item ceiling; the
delta cursor is not committed in that case (see §6.6).

**Local model status:** `not_downloaded`, `downloading`, `validating`, `ready`,
`unhealthy`, `error`; runtime state `unloaded`, `loading`, `loaded`, `error`.
The panel polls the selected base's local embedding model every 800 ms while
the base is open.

### 4.8 Recall Test

- Searches only the selected base (`search({ query, baseId })`).
- Shows hit count, elapsed time, top score, and whether reranking applied.
- Enter runs the search. History keeps the last 20 queries across bases while
  the Knowledge section stays open. Click to replay in the current base.
  Use Clear to erase history. Closing Recall alone keeps the list.
- Expand a hit to see its exact before → anchor → after context window.
- **Copy citation** copies a Markdown quote + source line; paste it into chat to
  keep the source traceable.
- Recall Test explains when reranking failed or was skipped. A skipped
  reranker was unavailable or busy. In both cases you can read the original matches.

### 4.9 Settings panel

The settings panel edits either **this base** or **global defaults** (scope
switch at the top). Sections:

- **Document processing**: built-in vs MinerU cloud vs self-hosted MinerU;
  MinerU URL, key, tier, timeout, connection check and image captioning.
- **Embedding**: provider (none/OpenAI/Ollama/local), model/base URL/API key,
  batch size, dimension probe; switching a populated base's model is refused
  with a "rebuild" instruction.
- **Rerank** selects the model, base URL and key. A `local:` prefix selects
  a downloaded cross-encoder. Clearing a base override restores the global
  model, which defaults to `local:Xenova/bge-reranker-base`. Clear the global
  model to turn reranking off for bases that inherit it.
- **Local Models** shows reranker health and the worker idle timeout.
- **Retrieval tuning**: search mode, Top K, similarity threshold, context
  stitching (`siblingChunks`), vector fusion weight, advanced settings
  (auto-retrieval on/off/mode/weight/citation, usage prompt, interrupted-import
  resume, conflict strategy, URL
  refresh, chunking controls).
- **Shared** (AD only, settings permission): "Available to everyone" bypasses
  SMB per-file checks for that base.

Per-base settings merge over global defaults; an empty string clears an
override. Chunking changes apply to new imports until a reindex. Only accounts with the `settings`
permission see the base settings button in AD mode.

### 4.10 Keyboard and UI tips

- `Esc` dismisses the foreground dialog/popup; in the main panel it closes the
  panel. Popups/dialogs stop propagation so one press dismisses only one layer.
- `Enter` in Recall Test runs the search.
- Drag files onto the panel to import into the selected base. With no base
  selected, a drop creates a new base named after the first accepted file.
- Right-click a document row for the same actions as its menu.
- Drag the vertical sashes to resize the base navigation and side panels.
- Group headers collapse; empty groups are hidden while filtering.
- The panel restores focus to the opener on close.
- `Ctrl/Cmd`-click a citation link is left to the browser (the source reader
  handler ignores modified clicks).

### 4.11 Common tasks

| Task | Steps |
|---|---|
| Choose the default for `POST /knowledge/import` without a base ID | In the menu for an eligible local base, choose **Set as default base**. |
| Move a base between groups | Base menu → **Move to group**; create a group inline if needed. |
| Rebuild after changing embedding model | Base header **Rebuild base** → confirm; the new base re-embeds sources with the chosen config. |
| Repair one failed document | Row menu → **Reindex** (or **Reparse** if parsing failed). |
| Follow a citation | Click the passage or original link. Supported PDFs scroll continuously with the matching page and highlights in view. Use **Return to citation** to jump back. |
| Keep a model answer auditable | Use **Copy citation** from Recall Test or ask the model to quote the supplied source line. |
| Reduce prompt size | Turn off automatic retrieval or the usage prompt, lower `autoRetrieveWeight`, lower `siblingChunks`, or disable reranking. |
| Search a subset of bases | Ask the model to pass `baseIds`, or restrict the invocation scope in the panel toggle. |
| Disable one base for chat | Uncheck it in the panel. Unchecking the last selected base turns knowledge off. |

---

## 5. Model/agent guide

### 5.1 Invocation scope

Before any tool runs, the plugin checks:

1. **Global invocation switch** (`knowledge.isEnabled()`, panel toggle). Off
   denies every `knowledge_*` tool with a clear message.
2. **Saved base selection** (`enabledBaseIds`). An empty array selects all eligible
   bases. A saved `null` selects none. An explicit list restricts tools to the
   intersection of the saved IDs and the caller's requested IDs.
3. **Service visibility** (`baseVisibleToService`). AD tools can read public
   internal bases and bases explicitly shared with everyone. Private bases
   and unshared SMB or Graph sources require a signed-in reader in the panel.
   Graph items awaiting reconciliation remain hidden, including in shared bases.
   Local authentication also excludes private bases from the ticketless tools.

A tool call has no browser session and no Kerberos ticket. This is the root of
the AD tool limitations described in §8.6 and the review.

### 5.2 Tool catalogue (17 tools)

The split-server bridge exposes five tools. Use `knowledge_list_bases` and
`knowledge_list_documents` to browse, `knowledge_search` for up to eight
passages, `knowledge_read_document` with a `documentId` and zero-based
chunk `index` to read one passage, and `knowledge_research` for an investigation.
The bridge omits storage paths. The full table below describes the combined
installation, which also supports administration and additional search filters.

| Tool | Category | Purpose |
|---|---|---|
| `knowledge_research` | Research | [Plan and investigate a multi-source question](search-guide.md#asking-for-a-deeper-search) with the configured planner on the indexer or in Harness. The selected chat model writes the answer. |
| `knowledge_search` | Search | Hybrid/lexical search over enabled bases with citations. |
| `knowledge_list_bases` | Browse | List enabled/visible bases, or outline one base's tree. |
| `knowledge_list_documents` | Browse | List documents in one base. |
| `knowledge_stats` | Browse | Aggregate document/chunk/character/token/embedding stats. |
| `knowledge_get_document` | Read | Page through chunks, or read a bounded context window around a hit. |
| `knowledge_read_document` | Read | Read a character slice or grep a document by regex. |
| `knowledge_read_evidence` | Read | Structured blocks/pages/regions/assets with continuation. |
| `knowledge_add_document` | Write | Add a text document. |
| `knowledge_import_url` | Write | Fetch and import an HTML/Markdown URL. |
| `knowledge_refresh_url` | Write | Re-fetch a URL document in place. |
| `knowledge_reindex_document` | Maintain | Re-parse/re-chunk/re-embed one document or directory subtree. |
| `knowledge_reindex_base` | Maintain | Re-chunk/re-embed every document in a base. |
| `knowledge_create_base` | Admin | Create an empty base. |
| `knowledge_delete_document` | Destructive | Delete a document (recursive flag for non-empty directories). |
| `knowledge_delete_base` | Destructive | Delete a base and all its content. |
| `knowledge_omit_results` | Feedback | Mark retrieved chunks irrelevant for future retrieval for this agent. |

Both READMEs list all 17 tools, including `knowledge_omit_results`.
Use `knowledge_list_bases` to check which bases are enabled and visible
at the time of the request.

### 5.3 `knowledge_search`

Parameters:

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `depth` | `light` or `deep` | no | Light runs one search by default. Deep tries several phrasings and can follow up inside two promising documents. It defaults to 20 results, with up to four passages per document. |
| `query` | string | one of query/userMessage | Primary text for all search modes. Takes precedence when nonblank. |
| `userMessage` | string | one of query/userMessage | Fallback when `query` is absent or blank. The chosen text is trimmed and limited to 2,000 characters. |
| `keywords` | string[] | no | Extra terms/phrases added as query variants. |
| `extraQueries` | string[] | no | Up to three extra phrasings/translations; variants are RRF-fused and reranked once. |
| `baseId` | string | no | Restrict to one base; must be in the enabled scope. |
| `baseIds` | string[] | no | Restrict to a subset; an empty list matches nothing. |
| `topK` | number | no | Result count; service clamps to 1–50. |
| `mode` | `auto`/`hybrid`/`vector`/`lexical` | no | Override the base/global search mode. |
| `docIds` | string[] | no | Restrict to exact document ids. |
| `excludeDocIds` | string[] | no | Exclude exact ids before candidate limits/TopK. |
| `titleIncludes` | string | no | Case-insensitive title substring. |
| `titleExcludes` | string[] | no | Case-insensitive literal title substrings; any match excludes. |
| `sourceTypes` | `file`/`text`/`url`/`directory`[] | no | Restrict by source type. |
| `updatedAfter` / `updatedBefore` | epoch ms | no | Update-time bounds. |

Example:

```json
{
  "query": "return period",
  "baseIds": ["<manuals-id>", "<policies-id>"],
  "titleExcludes": ["contents"],
  "extraQueries": ["refund window", "return deadline"],
  "topK": 6,
  "mode": "hybrid"
}
```

When to use:

- Any factual question that may be answered by imported material, before web
  search.
- A hard query: try 2–3 phrasings with `extraQueries`; use `keywords` for
  identifiers that must survive tokenization.
- Restrict to a base when the user names one or when the question is clearly
  project-specific.

Behaviour and limitations:

- Omitting `baseId`/`baseIds` searches the **saved enabled scope**, which is all
  visible bases when the saved selection is empty.
- `baseIds: []` returns no hits; a `baseId` not in the enabled scope throws.
- In `auto` and `hybrid` modes, lexical results can still appear if vector
  search fails. Check `retrieval.vector.errorCode` for the reason. Explicit
  `vector` mode runs only vector search and can return no hits.
- The query string is capped at 2,000 characters; extra variants are capped at
  three, combined with `keywords`.
- In AD mode, model tools apply service visibility to each invocation.
  `knowledge_list_bases` returns the current enabled, visible bases.
- The tool returns at most 8,192 estimated tokens of rendered text; individual
  hits are clipped around the query. Use `knowledge_get_document` with the
  returned `docId`/`chunkId` to continue.

The result includes `query`, `mode`, `scoreKind`, `retrieval`, `total`,
`reranked`, optional `rerank`, `elapsedMs`, `hits[]` and `citations[]`.
Each hit includes `chunkId`, `docId`, `baseId`, `documentTitle`, passage text
and scores. A citation combines a Markdown quote with the source and links.

A deep pass also returns `research.queries` (initial phrasings), `research.rounds`
(number of searches) and `research.notes` (follow-up details or a no-match
message). This is a bounded search of the selected bases. Inspect the cited
passages before drawing conclusions.

### 5.4 Browse and stats tools

**`knowledge_list_bases`**

- No arguments: lists the enabled, service-visible bases with id, name,
  description, document count, chunk count.
- `baseId`: returns a flat pre-order outline of that base's folders/documents
  with depth, title, type, status, and docId. Useful when you need a doc id
  without searching.
- It does not list stale/deleted base ids or bases outside the enabled scope;
  in AD mode it hides unshared SMB, Graph and private bases.

**`knowledge_list_documents`**

- Requires `baseId` (must be enabled/visible).
- Returns `id`, `title`, `chunkCount`, `charCount` and `sourceType`.
  In a combined deployment outside AD mode, a row with a saved source path can include `sourcePath`.
  In AD mode this field is omitted even for explicitly shared bases.
- Directory rows represent containers. Their children are listed separately.

**`knowledge_stats`**

- Optional `baseId`; omit to aggregate the enabled, service-visible bases.
- Returns documentCount, chunkCount, charCount, tokenCount, embedded.
- It does not return `staleEmbeddings`/dimensions (the HTTP panel does).

### 5.5 Read tools

**`knowledge_get_document`** — two modes:

*Page mode* (default): `chunkOffset` (0), `chunkLimit` (20, max 50). Returns
chunks and `nextChunkOffset`/`truncated`.

*Context mode*: pass exactly one of `anchorChunkId` (from a search hit) or
`anchorIndex` (zero-based), plus optional `before` (0–10, default 2), `after`
(0–10, default 2), `maxTokens` (128–4,096, default 1,600), `focus` (≤500
chars), `crossHeading` (default false). Pagination and anchor parameters cannot
be mixed. The returned `contextWindow` is ordered before → anchor → after and
is token-bounded; `truncated` means more context exists.

**`knowledge_read_document`** — read or grep:

- Read mode: `charStart`, `charEnd` (default start + 20,000, capped by
  `totalChars`). When `truncated` is true, continue at `charEnd`.
- Grep mode: `pattern` (JavaScript regex), `maxMatches` (default 50, max 200),
  `ignoreCase` (default true). Returns `totalMatches` and each match's line,
  character offsets and a short preview. The worker scans complete lines and
  stops after 1.5 seconds with an error if the pattern takes too long. When
  there are more than 50,000 matches, `truncated` is true and `totalMatches`
  is a lower bound. Use the offsets to read beyond a preview.

**`knowledge_read_evidence`** — for tables, formulas, images, or page
provenance:

- `pageIndex` (zero-based), `revision` (rejects stale citations), `blockId`,
  `blockOffset`, `maxTokens` (128–4,096).
- Returns blocks, asset metadata, an estimated token count and a continuation
  when more text is available. On the next call, keep the same `pageIndex`,
  `revision` and `maxTokens` and pass the returned `blockId` and `blockOffset`.
- Never interpret extracted HTML as executable content.

### 5.6 Write and maintenance tools

**`knowledge_add_document`** — `baseId`, `title`, `content`. The text is
chunked and embedded. Use for notes, extracted snippets, or content the user
explicitly asks to store. It creates a new document; it does not update an
existing one.

**`knowledge_import_url`** — `baseId`, `url`, optional `title`. Fetches an HTML
page or raw Markdown URL, extracts text, and indexes it. The URL policy blocks
literal private/loopback addresses and checks every redirect; named hosts rely
on the resolver (see review). Use only for URLs the user asked to import.

**`knowledge_refresh_url`** — `documentId`. Re-fetches the source URL and
updates the snapshot/chunks in place, preserving the document id, folder, and a
custom title. Returns `changed=false` when the bytes/content are unchanged.

**`knowledge_reindex_document`** — `baseId`, `documentId`, optional `mode`
(`reparse` or `rechunk`). Omit `mode` on a path-bound directory to discover
added, changed and deleted files. The `sync` report includes counts and
per-item errors. An explicit mode walks only saved children without scanning the disk for
new files. If a saved child of an unbound folder is busy or fails, the
folder returns a partial `sync` report listing those failures. For files, `reparse` requires a successful parse of the live path or, for an
upload, the retained original. If that fails, the prior evidence remains
available. Use `reparse` after a parser upgrade or `rechunk` to rebuild
from stored text.

**`knowledge_reindex_base`** — `baseId`. Re-chunks/re-embeds every document
using the current configuration. `reindexed` and `skipped` count source roots.
A directory and its children count as one root. `failed` counts failed items,
which can include multiple files inside that directory. Inspect `items` for
details.

### 5.7 Destructive tools

`knowledge_delete_document` (`baseId`, `documentId`, optional `recursive`) and
`knowledge_delete_base` (`baseId`) are irreversible. DSH asks for a one-shot
confirmation before the call executes (`tools/pre-execute` in
`src/tool-knowledge/tool-access.ts`). If no approval channel is mounted, the
call fails closed. AD mode blocks these and all other model tools that change
the library. Authorized users make those changes in the signed-in panel.

### 5.8 `knowledge_omit_results`

- `chunkIds[]`: chunk ids from a `knowledge_search` hit to omit.
- `confirmNone: true`: keep everything, omitting nothing; costs the same extra
  round trip.
- Omission is per agent id (`exec.agent?.id`). It ends when the agent is disposed or the service restarts.
  It filters future `knowledge_search`, `knowledge_research` and auto-retrieval results; it **cannot**
  remove text already rendered in the conversation. The description says this
  explicitly.
- Only existing, visible chunks can be omitted. They need not come from a prior search.
- Each request can list up to 4,096 IDs. Each agent can omit up to 4,096
  distinct chunks. Exceeding either limit rejects the whole request and
  preserves previous omissions.

### 5.9 Automatic retrieval

`autoRetrieveMode`:

| Mode | Behaviour |
|---|---|
| `every` (default) | Checks each message. For five minutes after evidence is added, each follow-up on the same topic can add one new passage. A new topic uses the usual limits immediately. |
| `first` | Keeps trying until evidence is added to the agent session. An empty search leaves the next message eligible. After the first success, use `knowledge_search` for more evidence. This state resets when the agent or service is disposed. |
| `manual` | The model must explicitly call a retrieval tool. The optional usage prompt reflects a change of mode the next time it is assembled. |

See [Retrieval controls](retrieval-controls.md) for settings and examples.

`autoRetrieve: false` disables the feature entirely. `autoRetrieveWeight`
(0–5, default 3) limits the number of matching passages per base. Each match can bring neighboring passages for context. Set it to 0 to exclude a base from automatic retrieval. A base can restrict
the profile mode. A manual base cannot supply automatic evidence. A first-only
base becomes ineligible after the first committed injection for that agent.
`acknowledgeFirst` has a profile default and a per-base override. Only visible
bases that participate in the usage prompt influence this preference.

Pipeline (`src/tool-knowledge/auto-retrieve.ts`):

1. Extract the user's latest message; ignore plugin/injected messages.
2. Resolve an explicitly named base (longest name match) against the full
   registry. For example, `Café` matches a library by that name, while
   `cafés` and `Café-private` do not. Names entirely in Han, kana or Hangul
   can appear inside a sentence without spaces. A named base must be
   enabled for automatic retrieval. When a
   separate question remains, the base name sets the scope. IDs repeated
   outside the name still have to appear in the passage. A number attached
   directly to prose such as `订单号12345678` stays an exact search term.
3. Plan a query: clean stopwords, keep CJK runs, add short follow-up history
   (last two user messages) only for ≤40-character/deictic turns.
4. Require retrieval intent: language signal or a strict identifier (6–32 digit
   id or a 3–64-char token with a digit); pure filler never searches.
5. Search with `mode: 'lexical'`, `topK: 12`, a 4-second wall-clock budget, and
   reranking skipped for the search engine. Remote rerank may then re-score the
   candidates; the local cross-encoder is deliberately not loaded on this path.
6. Filter: remove already-injected chunks, omitted chunks, hits with no shared
   keyword, and hits missing any strict identifier.
7. In a small base even an exact match can have a near-zero keyword score.
   For a standalone ID or a complete Chinese phrase of at least four Han
   characters in the passage, move the score halfway toward 1. This also
   applies to a retry after removing a question word inside the phrase.
   Require the lexical leader to score at least 0.12 and, below 0.24, at
   least 1.2 times the runner-up if present. Other hits need 60% of that
   leader’s score. For example, a leader at 0.15 admits a second hit at
   0.10. Reranked results use a separate minimum of 0.3 per hit. Apply
   the per-base seat limits.
8. Choose evidence count adaptively: 1 when the top score is >2× the runner-up;
   up to 6 when more than three hits are within 10% of the top; otherwise 3.
   A throttled same-topic follow-up caps at 1.
9. Render a 640-token block (180 tokens per hit) with an untrusted-reference
   header and optional "cite the source labels" instruction; omit citation
   instructions if `autoRetrieveCitation` is false.
10. Fold the block into the pre-step messages and commit throttle/dedup state
    only after it is actually folded.

Consequences:

- Automatic retrieval is **lexical-only** for candidate generation. It can miss
  paraphrases that a vector-only search would find; a configured remote reranker
  only reorders the lexical candidates. Explicit `knowledge_search` uses hybrid
  when vectors exist.
- In AD mode, automatic retrieval has the same visibility as model tools.
  Unowned internal bases and explicitly shared bases can contribute.
- The 5-minute throttle is per agent and in memory; two agents can each inject.
- The block is model-visible user-role content with a source label; it is
  evidence, not an instruction, but prompt-injection resistance ultimately
  depends on the model.

### 5.10 Citations and links

A search hit rendered by the tool contains two kinds of link:

1. **Chunk link** — `…/knowledge/documents/<docId>/raw?inline=1&chunk=<chunkId>&processingRevision=<revision>`
   with a revision when available and `#page=N` for a current PDF page. A normal click opens the
   **Original** sidebar and attempts to highlight the cited passage.
2. **Original link** — the same URL without `chunk=`. A normal click opens
   the same sidebar and can use the preceding citation for the same document.
   Use **Open original** or Ctrl/Cmd-click for browser navigation.

`citationOf` (used for the optional `citations` array) adds a blockquote of the
hit text, a source line with baseId/docId/chunkId, the chunk link, and the
`↗ original` link (`src/tool-knowledge/render.ts`). The native search renderer
uses a compact `source: [label](href)` line per hit.

Page anchors are emitted only when:

- the document is a PDF/file with stored raw bytes;
- the hit's processing revision still matches the stored document;
- a visible source span carries a page index.

Text/URL documents have no original upload, so they render
`[source unavailable]`. A deleted original yields a 404 "Source unavailable"
page. A current hit without a usable page span opens the file without a
page fragment. A stale hit produces no link. If reprocessing changes the
revision on a saved link, the server returns HTTP 409. Run the search again
to find the current passage.

### 5.11 Tool limitations in AD mode (summary)

- The model receives no browser session or Kerberos ticket. It can read
  public internal bases and explicitly shared bases. A reconciling Graph
  item remains hidden until its permissions are ready.
- AD mode blocks writes through model tools. Use the signed-in panel for
  imports, deletions, reindexing and administration.
- The document list omits server source paths in AD mode.
- List and statistics tools use the current enabled, service-visible scope.


### 5.12 Error handling guidance

| Error | Meaning | Retry? |
|---|---|---|
| `search query is required` | Neither `query` nor `userMessage` supplied. | Fix args. |
| `query must not exceed 2000 characters` | Query too long. | Shorten / split. |
| `knowledge base "<id>" is not enabled` | `baseId` outside the saved scope. | Use an enabled base or ask the user to enable it. |
| `knowledge base "<id>" requires a signed-in user with file-server access` | SMB base in AD mode via a ticketless tool. | Search it in the panel. |
| `document not found` / stale anchor | Deleted document or chunk. | Re-run search. |
| `anchor parameters cannot be mixed…` | Pagination + anchor in one call. | Use one mode. |
| `recursive_confirmation_required` | Non-empty directory delete without `recursive`. | Ask the user / pass recursive after approval. |
| `rerank` degraded/skipped | Reranker unavailable or a gate refused it. | Results are still usable; check Local Models. |
| `storage_unavailable` (HTTP 503) | Domain/SQLite could not open. | Check disk/permissions/logs; do not retry blindly. |

---

## 6. Administrator guide

### 6.1 Configuration layers

Precedence, highest last:

1. Schema defaults (`src/knowledge/config.ts`).
2. Deployment `cordis.patch.yml` row `config:`.
3. Runtime overrides saved from the panel (global slot in the knowledge
   domain; `ConfigOverrides` in `src/knowledge/domain.ts`).
4. Per-base `config` (`BaseConfig`), for fields the base supports.

`authMode`, `adConfigPath`, `adBackend`, `adMockFile`,
`adGroupPolicyFile`, and `chunkStorePath` are deployment settings; the runtime
override schema does not include them. `rerankCandidates` is available through
the deployment configuration, runtime override API and per-base API. `sharepoint*` values are runtime-settable
by a `settings` administrator and are persisted in the domain.

The panel's "Global defaults" scope writes runtime overrides; "Base" scope
writes that base's `config`. An empty string clears a base override and inherits
the global value.

### 6.2 Key configuration reference

Defaults below are the schema defaults; `cordis.patch.yml` overrides several
(values in the note column). Rows marked "deployment" cannot be changed from
the panel.

**Retrieval and chunking**

| Key | Default | Scope / notes |
|---|---|---|
| `embeddingProvider` | `local` | `openai`, `ollama`, `local`, `none`; per-base. |
| `embeddingBaseUrl` | `''` | Per-base. |
| `embeddingModel` | `onnx-community/Qwen3-Embedding-0.6B-ONNX` | Per-base. |
| `embeddingApiKey` | `''` | Falls back to `KNOWLEDGE_API_KEY`; per-base. |
| `rerankModel` | `local:Xenova/bge-reranker-base` | `''` disables; `local:` selects the local cross-encoder; per-base. |
| `rerankCandidates` | `0` (all) | For a positive value the limit is the larger of `rerankCandidates` and the requested `topK`. |
| `rerankBaseUrl` / `rerankApiKey` | `''` | Remote rerank endpoint; `KNOWLEDGE_RERANK_API_KEY` fallback. |
| `localRerankTimeoutMs` | `60000` | 10–300 s; includes queue wait. |
| `searchMode` | `auto` | `auto`/`hybrid`/`vector`/`lexical`. |
| `topK` | `6` | Patch `4`; clamp 1–50. |
| `similarityThreshold` | `0` | Vector cosine / rerank relevance only. |
| `mmrDiversity` | `0` | 0–1; needs vectors. |
| `rrfVectorWeight` | `1` | 0.1–5; hybrid fusion weight. |
| `siblingChunks` | `1` | 0–3; context window neighbours. |
| `embeddingBatchSize` | `32` | The pool accepts up to 128 passages per dispatch. A single local worker accepts up to eight. The service halves a remote batch after a batch-limit rejection. |
| `chunkSize` | `1024` | Patch `800`; token budget, not characters. |
| `chunkOverlap` | `200` | Patch `100`; token budget. |
| `smartChunk` | `true` | Heading-aware; off = separator-only. |
| `chunkSeparator` | `\n\n` | Custom delimiters split prose and plain PDF page text before windowing. Smart mode can merge short paragraphs across the default blank line and keeps fenced code intact. |
| `semanticChunk` | `false` | Embeds paragraph segments and merges by cosine; needs embeddings. |
| `semanticChunkThreshold` | `0.75` | Lower merges more. |
| `chunkTokenLimit` | `0` | Zero turns off extra splitting. An enabled limit applies to the estimated tokens in the final passage body. |
| `structuredChunking` | `true` | Preserve table/header/formula boundaries for structured results. |
| `conflictStrategy` | `rename` | `rename`/`replace`/`keep`; per-base. `keep` skips the incoming file. |
| `urlRefreshHours` | `0` | Per-base; hourly sweep refreshes stale URL docs. |

**Processing and models**

| Key | Default | Notes |
|---|---|---|
| `documentProcessorProvider` | `builtin` | `builtin`, `mineru` (cloud), `mineru-local` (V1 HTTP); per-base. |
| `mineruApiKey` / `mineruApiHost` | `''` | Cloud key/host; host empty = `https://mineru.net`. |
| `mineruLocalUrl` | `http://127.0.0.1:8000` | Self-hosted service. |
| `mineruLocalApiKey` | `''` | Independent of cloud key. |
| `mineruTier` | `basic` | `flash`/`basic`/`standard`/`advanced`. |
| `documentProcessingTimeoutMs` | `1800000` (30 min) | Whole processing budget, including queue wait; 10 s–2 h. |
| `mineruPythonIndexUrl` | `https://pypi.org/simple` | Managed MinerU package index. |
| `imageCaptionProvider` | `off` | `off`/`openai`/`ollama`; sends PDF images to a vision model. |
| `imageCaptionModel` / `imageCaptionBaseUrl` / `imageCaptionApiKey` | `''` | Off by default. |
| `localModelCacheDir` | `''` | Empty = `<DSH_HOME>/cache/dsh-knowledge/local-models`; runtime. |
| `hfEndpoint` | `''` | Hugging Face mirror, e.g. `https://hf-mirror.com`; runtime. |
| `localWorkerIdleTimeoutMs` | `60000` | Unloads idle ONNX indexing and reranking models. Set `0` to keep them loaded. Query and multi-device workers have separate lifetimes. |

**Automatic retrieval**

| Key | Default | Notes |
|---|---|---|
| `autoRetrieve` | `true` | Per-base flag exists. |
| `autoRetrieveMode` | `every` | `every`/`first`/`manual`; a base may further restrict the profile mode. |
| `acknowledgeFirst` | `false` | Ask for an acknowledgement before searching. Configurable per base. |
| `autoRetrieveCitation` | `true` | Adds the "cite source labels" instruction; global only. |
| `injectUsagePrompt` | `true` | Include this base in the system prompt. AD mode lists IDs only. |
| `autoRetrieveWeight` | `3` | Per-base seat cap 0–5; 0 excludes. |
| `resumeInterruptedOnStartup` | `true` | Resume unfinished documents and directory jobs under the effective base setting. |
| `autoRepairMaxDocuments` | `2000` | Limit unfinished document recovery per base and across the profile. Zero removes the corresponding limit. |

**Auth and SharePoint (deployment / runtime)**

| Key | Default | Notes |
|---|---|---|
| `authMode` | `none` | Deployment; `none`/`local`/`ad`. |
| `adConfigPath` | `''` | Deployment; JSON path. |
| `adBackend` | `samba` | `samba`/`mock`. |
| `adMockFile` | `''` | Mock principal map. |
| `adGroupPolicyFile` | `''` | Overrides the AD file's policy path. |
| `sharepointTenantId` | `''` | Runtime-settable by `settings`. |
| `sharepointClientId` | `''` | Runtime. |
| `sharepointClientSecret` | `''` | Stored as plaintext in the domain. Omitted from reader responses. |
| `sharepointBaseUrl` | `''` | Empty = `https://graph.microsoft.com/v1.0`; sovereign clouds. |
| `sharepointTokenUrl` | `''` | Empty = public-cloud login host. |
| `chunkStorePath` | `''` | Deployment; empty = `<DSH_HOME>/storages/knowledge-chunks.sqlite`. |

### 6.3 Settings UI map

| UI section | Main fields |
|---|---|
| Global/base scope switch | Edits global overrides or the selected base's config. |
| Document processing | Processor provider, MinerU URL/key/tier, timeout, structured chunking, connection check, image captioning. |
| Embedding | Provider, model, base URL, API key, batch size, dimension probe, local model readiness. |
| Rerank | Model, base URL and API key. A blank base override inherits the global model. |
| Local Models | Worker idle timeout and reranker health. |
| Retrieval tuning | Search mode, Top K, threshold, context stitching, vector fusion weight. |
| Advanced settings | Auto-retrieval, usage prompt, interrupted-import resume, conflict strategy, URL refresh, chunking controls. |
| Shared (AD) | "Available to everyone" per base. |

Settings are persisted in the knowledge domain, not in `cordis.patch.yml`; the
deployment patch is the lower layer. A settings change that would switch a
populated base's embedding model is rejected until the base is rebuilt.

### 6.4 Local models

- Registry (`src/knowledge/localModels.ts`): Qwen3-Embedding-0.6B (1024 dims,
  last-token pooling, 32k context), BGE Small zh/en, GTE Small, Multilingual E5
  Small, and the local BGE reranker base (~280 MB).
- On startup, `autoProvisionLocalModels` downloads the configured local
  embedding model and local reranker if they are missing (background, best
  effort). Indexing can request installation and wait for the weights. A
  search can wait for an installed encoder to load. If the model is still
  downloading, search reports `embedding_unavailable`. Hybrid search can still
  find matching words. Vector-only search skips the affected model group and
  may return no results. Retry after the download finishes.
- Downloads are resumable, integrity-checked against the downloader's reported
  size, cancellable, and not tied to the HTTP request that started them. A
  cancelled download never deletes a complete, validated model.
- The built-in local CPU embedding path uses separate indexing and query
  children. Its document batches are capped at eight and can shrink after
  allocation failures. Local reranking has a separate worker.
- A single OpenVINO device and the automatic multi-device pool use their own
  workers. Budget memory for every enabled worker and its model. CPU workers
  can have multiple instances. Query priority and batch sizes depend on the
  devices. See [scheduling](SCHEDULER.md) for the limits.
- `localModelCacheDir` moves the cache root. Saving the field only changes the
  pointer; use **Migrate models to this directory** to move existing weights.
- `hfEndpoint` supports mirrors; the settings panel also shows an Ollama
  download/management section for embedding and vision models.

### 6.5 OCR: OvisOCR3

- Scanned/empty-text PDFs use the OvisOCR3 pipeline. Discovery checks the
  managed root first (`ocrInstallDir`, default
  `<DSH_HOME>/storages/knowledge-ocr3/ocr3`), then the legacy install at
  `<DSH_HOME>/storages/knowledge-markdown-v1/ocr/ocr3`. A managed release is
  preferred; the legacy install is never written or removed.
- The installed bundle starts managed OCR installation on first open of a
  new empty library on Linux x86-64. [Startup options](it-runbook.md#plan-first-run-downloads)
  include manual and offline deployment.
- **Install OCR pipeline** (Settings → Local Models, or the global Knowledge
  settings) downloads the pinned worker wheel, model manifest and requirements
  lock, verifies their byte counts and SHA-256 against
  `src/runtime/ocr3/release.json`, installs a private `uv`/CPython 3.12, then
  runs the wheel's resumable model installer and a `doctor` check. A verified
  existing copy in the HF hub/ovisocr3 cache (or `DSH_KNOWLEDGE_OCR3_MODEL_DIR`)
  is linked instead of re-downloaded. The pinned payload is about 1.7 GB and
  requires Linux x86-64 + a compatible CUDA/vLLM host (see the pin's hardware
  profile).
- `GET /knowledge/ocr/install-status`, `POST /knowledge/ocr/install`,
  `POST /knowledge/ocr/install/cancel`, `DELETE /knowledge/ocr/remove` require
  the `settings` permission. Installs run in the background (2 s polling),
  are cancellable, and only become discoverable after the atomic
  `releases/<worker sha256>/runtime.json` receipt lands.
  Review the root in the status response before removing an installation.
  Send `{root, revision}` from that response in the DELETE body. A 409
  means the installation is busy or has changed. Review its status again
  before deciding whether to remove it.
- The pipeline is an external managed install; the plugin spawns
  `python -m ovisocr3_pipeline worker --model-dir ...` and sends one PDF at a
  time (15-minute timeout). The worker is serialized; concurrent imports wait.
- Discovery is Unix-path based (`venv/bin/python`); a Windows `Scripts/python.exe`
  install is not found. AD mode is also Unix-oriented (`/usr/bin/kinit`,
  `/usr/bin/python3`, `python3-samba`).
- OvisOCR3 handles document recognition. Tesseract supplies view-time word
  boxes on scanned citations. Install OvisOCR3 through Knowledge settings.
  The old download and removal routes return `409 ocr_managed`.
- Missing or inconsistent scan pages fail the import. Correct the source or
  the OCR installation and rebuild before relying on its coverage.

### 6.6 MinerU, URLs, and SharePoint ingestion

**MinerU**

- Built-in parsing handles PDF (pdf-parse/pdfjs, anydoc fallback, Ovis OCR),
  DOCX (mammoth), DOC (word-extractor), PPTX/XLSX/EPUB (JSZip), HTML
  (turndown), and text-like formats.
- `mineru` (cloud) sends PDFs to the MinerU API and requires an API key. If
  the service rejects the job or reports a failed extraction, the built-in
  parser tries the file and records a warning. If both fail, look for `parse_failed`.
  A missing acknowledgement, gateway timeout or interrupted upload, poll or download can leave a
  paid job running or already complete. On `submission_unknown` or `result_not_saved`,
  check the provider before selecting **Reparse**. Automatic scans leave the
  submission on hold to avoid duplicate charges.
- `mineru-local` uses a self-hosted MinerU 4.x V1 HTTP service, optional bearer
  key, tier check, and a whole-processing timeout. Local failures can fall back
  to built-in parsing; there is no automatic cloud fallback.
- Managed MinerU installation is an experimental, loopback-only feature in
  Settings → Local Models; see `docs/mineru-self-hosted.md` for the full
  preflight/install/verification contract.

**URL documents**

- Import one HTML, XHTML or Markdown page up to 8 MiB. A 30-second budget
  covers name resolution and up to five redirects. A `.md` or `.markdown`
  path can also use `text/plain` or `application/octet-stream`. Without a
  content type, those extensions mean Markdown and other paths mean HTML.
- The extracted text is stored as a `.md` raw snapshot; the document can be
  refreshed in place.
- Each hostname, including a redirect target, must resolve entirely to
  permitted addresses. Internal company sites can be unavailable to URL import.
- Scheduled refresh uses `urlRefreshHours` per base, sweeps hourly, and shares
  one writer per URL document between manual and scheduled refreshes.

**SharePoint/OneDrive**

- App-only Graph client credentials; `Sites.Read.All` or `Sites.Selected`.
- Base target: site URL, OneDrive UPN, personal-site URL, or explicit drive id.
- Delta sync pages `/root/delta`; 100 pages / 2,000 items / 50 MiB per file
  limits. A complete final page can commit exactly at the limit. Remaining
  pages or unresolved failures leave the run partial. Oversized files are
  skipped and any older indexed copy is withdrawn. Reduce the file size
  and update the source to include it in a later sync.
- Per-item permissions are fetched before ingest and stored on the document.
  The plugin stores Graph `read` and `write` as received and maps `owner`
  and `fullControl` to `full`. All three stored permissions allow reading.
  Unrecognized roles grant no access.
  The mock directory compares account and group IDs case-insensitively.
  Samba resolves supported directory grants to SIDs and compares them with
  the reader's directory SIDs. An empty snapshot grants no access on a restricted base.
- Graph reads and downloads retry a short HTTP 429 delay once. The tests
  use a simulated Graph service. Verify throttling in your own tenant before
  rollout. See [SharePoint sync](sharepoint.md).

### 6.7 Multi-profile `DSH_HOME` sharing

Profiles normally share `DSH_HOME`. That means two profiles (or two DSH
processes) can open the **same**:

- storage-domain metadata (the knowledge domain; JSON backend unit),
- `knowledge-chunks.sqlite` (+ WAL),
- `knowledge-raw` and `knowledge-artifacts`,
- local model cache and Ovis install,
- MinerU management state.

Consequences:

- **Security:** a profile with `authMode: none` sees and can modify every base
  created by a profile with `authMode: ad`; the AD profile's ACLs do not protect
  the shared files. Treat profiles that share `DSH_HOME` as one security domain.
- **Consistency:** the domain has a single in-memory authoritative copy per
  process and writes the unit on change; two processes can overwrite each
  other's metadata. The chunk DB uses WAL and `busy_timeout=5000`, and the
  vector lane uses `PRAGMA data_version` to notice other connections' commits,
  but the domain metadata has no cross-process version check. Last writer wins.
- **Duplicates:** both processes can schedule directory sync and URL
  refreshes for the same files. SharePoint and OneDrive sync runs on
  request. Per-base queues only coordinate work within one process.
- **Sessions/tickets:** process-local. Restarting one profile signs out its own
  AD users only; it does not affect the other process, but both share the
  library.

Recommendation: give each security boundary its own `DSH_HOME`, or run one
profile; for read-only sharing, copy/back up rather than pointing two live
processes at the same files.

### 6.8 Indexing and performance tuning

| Knob | Effect |
|---|---|
| `chunkSize`/`chunkOverlap` | Token budgets; larger chunks = fewer, broader vectors; overlap costs storage/embedding. |
| `smartChunk` | Heading-aware; usually better for Markdown/structured docs. |
| `semanticChunk` + threshold | More coherent chunks but an extra paragraph-embedding pass; falls back to regular chunking if embeddings fail. |
| `chunkTokenLimit` | Long passages split near a natural boundary or, if necessary, between Unicode code points. Leave room for headings, surrounding text and differences in model tokenization. This limit does not control the preliminary semantic embedding pass. |
| `embeddingBatchSize` | Sets the remote request or local dispatch size. The multi-device pool accepts up to 128 passages and splits work by device. CUDA defaults to 32 per batch, with a maximum of 64 or eight under memory pressure or while OCR is active or resident. A single local worker caps batches at eight and can shrink them after an allocation failure. See [scheduling](SCHEDULER.md). |
| `rerankModel`/`rerankCandidates` | To reduce reranking time, set a positive candidate limit and keep `topK` at or below it, including per-request overrides. |
| `searchMode` | `lexical` is fastest and model-free; `hybrid` needs vectors; `auto` chooses. |
| `siblingChunks` | Adds neighbouring context to hits (0–3); higher = more tokens per hit. |
| `topK` | More results = more context; the tool renderer still caps at 8,192 tokens. |
| `localWorkerIdleTimeoutMs` | Releases idle ONNX indexing and reranking models. Zero keeps them loaded. Use **Pause all** to release query and multi-device workers too. |
| `autoRetrieveWeight` | Per-base injection seats; 0 excludes a base. |
| Ingest concurrency | Five uploads per base. Directory imports and reindexes each use one to eight slots. Shared parsers and inference workers can limit throughput. |
| Vector cache | `KB_VECTOR_CACHE_BYTES` limits the shared cache (1 GiB by default). `KB_VECTOR_CACHE_LIMIT` controls the switch to approximate candidate selection above 400,000 vectors per base. Uncached rows stream from SQLite. |

Measured numbers (from `docs/performance.md`, development machine: RTX PRO
5000 + 20-core CPU, local models; these are measurements, not guarantees):

| Measurement | Value |
|---|---|
| OvisOCR3 warm, 10 pages | ~0.93 s (≈10.8 pages/s) |
| OvisOCR3 cold first document | ~35 s (model load) |
| Local Qwen3 warm hybrid, mixed corpus | 1.3–1.5 s |
| Small base | 0.13 s |
| Cold first query after restart | ~3.5 s |
| Rerank (12 candidates) | 0.4–0.7 s |
| `kinit` | ~54 ms |
| SMB folder probe | ~0.22 s |
| ACL cache | ~60 s |
| HTTP body limit | 128 MiB (≈96 MiB PDF after base64) |

Caveat: the docs' "12 candidates" is not the schema/patch default (`0`, all), so
a default install may rerank more candidates than the measurement. See review.

### 6.9 Backups and restore

Use the [backup and restore checklist](USAGE.md#76-backup-and-restore)
for the full procedure. Stop all writers to the affected stores and back up
the profile, domain, SQLite databases and sidecars together with the primary
`knowledge-store-owner.json`, originals, artifacts and every
`knowledge-stores/` subtree. Include configured external locations and
`storages/knowledge-resume/` for unfinished jobs. Keep any legacy
`storages/knowledge-resume.json` pending migration. Protect the backup
because it may include credentials.

Restore the same snapshot together. Mixing dates can leave the originals
unreferenced or cause the store to reject the database. Test committed
content in an isolated profile. Replaying saved jobs requires the original
absolute paths and access to the intended sources.

### 6.10 Security hardening

- Do not expose `authMode: none` to a network. It gives every caller the local
  admin identity, including provider keys and destructive APIs. Bind to
  loopback or use `local`/`ad`. As defense in depth, every request in this mode
  must come from a loopback peer with a loopback `Host` (`localhost`,
  `127.0.0.1`, or `::1`, optional port), which stops a DNS-rebinding page whose
  attacker hostname resolves to 127.0.0.1. In every mode, mutations must carry the
  panel's `x-dsh-knowledge-management: 1` header; cross-site fetch metadata and
  foreign `Origin` values are refused, so a cross-origin form/fetch cannot
  change state even though no cookie is needed.
- Put the DSH Web server behind HTTPS. AD/local login sends a password to
  `/knowledge/auth/login`; the session cookie is `HttpOnly`/`SameSite=Strict`
  and gets the `Secure` attribute over HTTPS. Without TLS,
  credentials/cookies travel in cleartext.
- Complete the `local` first-run password before exposing the service; the
  bootstrap endpoint is open until the first password is set.
- Limit `settings`/`models`/`sync` groups. A `settings` administrator can mark a
  base shared (bypassing SMB ACLs), edit SMB coordinates, and read provider
  secrets. See the review.
- Treat the knowledge domain file/backup as secret material; API keys and the
  SharePoint client secret are not encrypted at rest.
- Restrict filesystem permissions on `DSH_HOME`, `knowledge-raw`, and
  `knowledge-artifacts`; raw sources are the original documents.
- For AD, require SMB signing/encryption (the worker does), keep clocks in sync,
  and use `verifyFiles` where per-file deny ACLs matter.
- Review which bases are published to model tools. In AD mode the tools are
  read-only. Enabling sharing makes eligible content available to every chat.
- Back up and test restore; know that the plugin may delete orphan raw/chunks
  during startup reconciliation.

---

### User administration (enable/disable and storage ceilings)

The admin **Usage** panel shows searches, tokens, estimated storage and
last activity. Use **Enable** or **Disable** for individual accounts. The
**Limit** column shows the storage ceiling. **Service searches** combines
chat searches that have no signed-in user and is read only. The user count
excludes that row and the `public` storage total.

- Disabling an AD account makes every authenticated request fail and blocks the
  next sign-in (`403 account_disabled`). Existing sessions stop resolving
  immediately; the user must be enabled again by an admin.
- `storageLimitBytes` limits the storage attributed to an account. For
  private uploads and delegated path imports the service first estimates
  the cost from the source size and expected text and chunks. A path
  pre-check counts new or changed files and newly created folders. Settings
  administrators skip this path pre-check. Their configured limits still
  apply when the service saves an attributed import.
- At commit, the service calculates the charge from the original bytes,
  extracted text, chunks, vectors and a 512-byte row allowance. A compressed
  file can cost more than the initial estimate. A synchronous refusal can
  return `413 storage_quota_exceeded`. After a job is accepted, check its
  progress and file errors for later refusals. A rejected new file loses
  its temporary data. A rejected replacement keeps the prior publication.
- Removing or replacing a saved file credits its recorded charge. Older
  records that were counted when the account ledger was initialized can
  also release that counted amount. Deleting an uncounted row grants no
  additional space. Path imports keep the importing account on each file
  even in a base without an owner.

API (requires the `settings` permission):

```http
GET   /knowledge/admin/users
PATCH /knowledge/admin/users/<userId>
      { "disabled": true }
      { "storageLimitBytes": 5368709120 }   # 5 GiB
      { "storageLimitBytes": null }          # clear the ceiling
```

## 7. Active Directory integration

AD mode is a deployment-level feature: `authMode: ad`. It provides domain
sign-in, group-based permissions, and live per-user SMB document ACL checks. It
is not available in `none`/`local` mode.

### 7.1 Prerequisites

| Requirement | Detail |
|---|---|
| OS | Linux is the supported path for the Samba worker; the default paths are `/usr/bin/kinit` and `/usr/bin/python3`. Windows AD is not implemented. |
| Packages | `krb5-user` (kinit), `python3-samba` (Samba Python bindings), a working `krb5.conf`, Python 3. |
| Kerberos | Realm, KDC reachable (UDP/TCP 88), DNS SRV records or explicit KDC, correct time (typically ≤5 min skew), user principals `account@REALM`. |
| LDAP | Domain controller reachable on LDAP 389 with SASL sealing (the worker uses `ldap://` + `client ldap sasl wrapping=seal`; not LDAPS). |
| SMB | File server reachable on SMB3 (445); signing and encryption are required by the worker; the share/folder ACLs must grant the signed-in user read. |
| Mount/path | For initial path/directory imports, the DSH process must be able to read the local source path (often an SMB mount). Query-time ACL probes speak SMB directly to `server/share`; they do not require the share to be mounted. |
| HTTPS | Strongly recommended and effectively required for production: the login form sends the domain password to the DSH endpoint. The plugin does not terminate TLS itself. |
| Config files | `adConfigPath` JSON, a group policy JSON, readable by the DSH process; the policy file path may be inside the AD file. |
| Python worker | `src/runtime/ad/check_access.py`, copied to `lib/runtime/ad/check_access.py` by the build; the service resolves `lib/` first, then `src/`. |
| Ticket cache | The DSH process needs a writable temp directory; each session gets a `kb-ad-*` credential cache. |

### 7.2 `adConfigPath` schema

```json
{
  "realm": "KB.EXAMPLE",
  "domainController": "dc1.kb.example",
  "groupPolicyFile": "/etc/dsh-knowledge/groups.json",
  "sessionMinutes": 10,
  "kinitPath": "/usr/bin/kinit",
  "pythonPath": "/usr/bin/python3",
  "workerPath": "/opt/dsh-knowledge/lib/runtime/ad/check_access.py",
  "timeoutMs": 90000
}
```

| Field | Required | Meaning |
|---|---|---|
| `realm` | yes | Kerberos realm; uppercased for the principal. |
| `domainController` | yes | LDAP host used by the group lookup. |
| `groupPolicyFile` | no | Policy path if `adGroupPolicyFile` is empty. |
| `sessionMinutes` | no | Session and ticket lifetime, 1–60 (default 10); clamped. |
| `kinitPath` | no | Default `/usr/bin/kinit`. |
| `pythonPath` | no | Default `/usr/bin/python3`. |
| `workerPath` | no | Override the bundled worker path. |
| `timeoutMs` | no | Worker timeout; the access check uses 90 s, group lookup 20 s, kinit 15 s internally unless overridden. |

`adGroupPolicyFile` (top-level config) overrides the AD file's
`groupPolicyFile`. If the AD file or policy cannot be read, initialization logs
an error and AD sign-in fails closed with 503; the panel/plugin stays alive so
the problem is visible.

### 7.3 Group policy mapping

```json
{
  "read":     ["KB-Readers"],
  "settings": ["KB-Settings-Admins"],
  "sync":     ["KB-Operators"],
  "models":   ["KB-Model-Admins"],
  "policy":   ["KB-Access-Admins"]
}
```

Values may be `sAMAccountName` or SID strings; matching is case-insensitive.
At sign-in, a group must appear in both the Kerberos PAC and the current AD
`tokenGroups` (including nested groups). A user with no matching group gets 403 and cannot
sign in.

| Permission | Gates |
|---|---|
| `read` | Search, base/document lists, chunk/evidence/raw/citation reads, reader config. |
| `settings` | Manage bases, content, configuration, sharing, SharePoint connections, schedules, OvisOCR3 installation, managed MinerU and cache relocation. |
| `sync` | Directory imports/rescans, SharePoint sync. |
| `models` | Model discovery, downloads, suggestions, embedding probes, Ollama management and processor checks. |
| `policy` | `GET /knowledge/auth/policy` (read-only policy snapshot). |

The panel exposes administrative controls when the user has `settings`.
A policy reader can inspect the group policy independently. Owners can
maintain their own private bases. Directory scheduling requires `settings` because timers run with the service account. On authenticated upgrades an administrator must re-enable schedules saved before approval tracking.

### 7.4 Base SMB coordinates

A folder/directory base opts into per-user ACLs by setting `config.smb`:

```json
{
  "smb": {
    "server": "files01.corp.example",
    "share": "Data",
    "prefix": "Engineering",
    "localRoot": "/mnt/data/Engineering",
    "verifyFiles": false
  }
}
```

| Field | Meaning |
|---|---|
| `server` | SMB host (DNS name or IP). |
| `share` | Share name. |
| `prefix` | Directory inside the share corresponding to the imported root; empty = share root. |
| `localRoot` | Absolute local path the imported documents came from; used to map `doc.sourcePath` to a share-relative path. Recommended; without it the root is derived from the top-level directory container. |
| `verifyFiles` | `true` = open and SHA-256 each file (per-file ACLs and byte-change detection); default folder probe. |

Rules (`src/knowledge/acl.ts`):

- Internal text/URL documents and panel uploads have no share identity and are
  allowed for every authenticated reader, even inside an SMB base.
- A file with a `sourcePath` outside `localRoot`, a missing/invalid digest when
  `verifyFiles` is on, or an unsafe path component is **denied**.
- The SMB worker checks every ancestor directory is listable and the target
  folder is listable; with `verifyFiles`, it opens the file, reads all bytes,
  and compares the SHA-256 to the indexed digest.
- Completed SMB decisions are cached by account, ticket and probe for up to
  60 seconds. Missing tickets, unmappable paths and transport failures deny
  the current request. A transport failure does not cache a denial.
- A `shared: true` base bypasses the SMB probe entirely.

### 7.5 Sign-in and session flow

1. Browser `POST /knowledge/auth/login` with `{ username, password }` (JSON,
   same-origin).
2. `SambaAdBackend.login` validates the account/realm, creates a temp
   `kb-ad-*` dir, and runs `kinit -F -P -l <sessionMinutes>m principal` with the
   password on stdin and `KRB5CCNAME=FILE:<ticket>`. The password is not logged
   or stored.
3. `groups(ticket)` runs the Python worker with `action: "groups"`, passing the
   policy's group names and the DC. Over sealed LDAP, the worker verifies the
   user SID, intersects PAC and current group SIDs, and resolves policy groups.
4. `permissionsFor(groups, policy)` maps groups to permissions. If none, the
   ticket cache is removed and login returns 403.
5. The session is stored in memory with a random 32-byte token; the cookie is
   `dsh_kb_session`, `Path=/knowledge`, `HttpOnly`, `SameSite=Strict`, max-age =
   `sessionMinutes`. The ticket cache path stays in the session and is never
   serialized to the browser.
6. On logout, expiry sweep (every 30 s), or plugin disposal, the ticket cache
   directory is removed.
7. After a restart everyone must sign in again. The local administrator password
   hash remains on disk. An abrupt shutdown can leave private Kerberos ticket
   files behind. Follow the crash-cleanup instructions in this guide.

Within a 60-second window, the service allows 10 outstanding or failed sign-ins
per account and 30 per peer address. It allows 10 sign-ins to run at once
across the service. Several users behind the same proxy can share the peer
limit. A successful sign-in clears its account counter and releases its own
peer reservation. Other failures from that address expire normally. A group
lookup outage returns HTTP 503.

### 7.6 Shared bases

`config.shared: true` means "any authenticated reader may read this base" and
**bypasses SMB and Graph filters**. Only a user with `settings` can set/clear it. It is a
deliberate publication action: the SMB server's per-file ACLs are no longer
consulted for that base. Use it for a genuinely public library, not as a
performance shortcut for a sensitive one.

### 7.7 What is filtered where

| Surface | AD filtering |
|---|---|
| Panel base list | Hides SMB bases whose `prefix` folder the user cannot list; Graph base names can be visible without the drive target or sync history. |
| Panel document list | `filterDocuments` probes each document; hidden docs disappear. |
| Search (panel/API) | `searchAuthorized` applies the permitted document scope before ranking and rechecks access before returning results. |
| Document/chunks/evidence/raw/artifacts | `canAccessDocument` check; denied becomes 404. |
| Global stats | Requires `settings` in AD. |
| Base stats | Readers see counts for accessible documents and chunks. Users with `settings` can see totals for the entire accessible base. |
| `sourceInfo` and the default base | Source information comes from granted rows. The default response returns nulls when the base is inaccessible. |
| Groups | Group names belong to the profile and can be visible even when a reader has no visible bases in that group. |
| Model tools | Only explicitly shared bases and unowned internal bases. Directory listings omit source paths. |
| Auto-retrieval | Same service principal as tools; shared/internal only. |
| SharePoint docs | Graph permission snapshot per document; shared bypass; empty snapshot denies. |

### 7.8 Samba worker details

`src/runtime/ad/check_access.py`:

- Reads one JSON request from stdin; writes one JSON response.
- `action: "groups"`: uses the signed-in user's Kerberos credentials
  (`KRB5CCNAME`), Samba `SamDB` over sealed LDAP, and the user's `tokenGroups`;
  returns the user's SID, effective group SIDs and matching policy groups.
  SID rules match only directory SIDs, even if a group name resembles a SID.
- `action: "access"`: for each item, opens SMB3 with signing/encryption
  required, verifies every ancestor is listable, and either lists the target
  folder or opens/hashes the target file.
- Batches are capped at 64 items, 64 path components, 255 chars per component,
  and a 64-hex digest. Malformed items are `false` and never shift alignment.
- Denied NTSTATUS values are treated as `false`; unexpected NTSTATUS errors
  propagate (the Node side then fails closed for the batch).
- `digest` mode reads the file in 64 KiB chunks to the reported end-of-file and
  compares SHA-256; a changed file returns `false`.
- The Node side batches 64 probes per worker invocation and has a 90 s default
  timeout; the worker output is capped at 1 MiB.

For the difference between an AD administrator’s host access and an
operator’s access to a mounted folder, see [server paths and interrupted imports](authentication.md#server-paths-and-interrupted-imports).
That section also covers resuming work after a ticket expires.

### 7.9 Deployment checklist

- [ ] Linux host with `krb5-user`, `python3-samba`, working `krb5.conf`,
      correct DNS and clock.
- [ ] `kinit user@REALM` succeeds interactively on the host.
- [ ] `python3 -c "import samba"` succeeds for the configured `pythonPath`.
- [ ] DC LDAP 389 reachable; SMB 445 reachable; Kerberos 88 reachable.
- [ ] `adConfigPath` JSON readable; realm/DC/policy paths correct.
- [ ] Group policy groups exist and contain the test user (including nested).
- [ ] Base `config.smb` coordinates match the share/mount; `localRoot` is
      absolute and is the parent of the imported `sourcePath` values.
- [ ] If per-file deny ACLs matter, set `verifyFiles: true` and reindex so
      `sourceHash` exists.
- [ ] `authMode: ad`, `adBackend: samba`.
- [ ] HTTPS reverse proxy configured; do not expose the raw HTTP port.
- [ ] Test two users: one allowed, one denied; verify base list, document list,
      search, chunk/raw 404, shared-base bypass, tool invisibility.
- [ ] Test session expiry and server restart; verify re-login.
- [ ] Test a tool call in chat: Verify an unshared SMB base is hidden and a shared base is visible.
- [ ] Back up before enabling AD in a profile that already has data.

### 7.10 Troubleshooting AD

| Symptom | Likely cause | Action |
|---|---|---|
| Login returns 503 `auth_unavailable` | AD backend/policy not initialized, missing `adConfigPath`, unreadable policy, Python/Samba missing, LDAP down. | Check DSH logs; run the worker manually; verify `import samba`; check policy path/permissions. |
| Login returns 401 `invalid_credentials` | Wrong password, wrong realm, account format, clock skew, KDC unreachable. | `kinit` manually; check `krb5.conf`, DNS, time. |
| Login returns 403 `no_permissions` | No effective group grants access under the policy. | Check the group names or SIDs against the policy. Nested memberships count when present in both the sign-in token and the current directory lookup. |
| Login returns 429 | The account reached 10 outstanding or failed attempts in a minute, the peer reached 30, or 10 sign-ins are running across the service. | Wait and retry. Check for stale saved passwords and bursts from a shared proxy. |
| Panel signs in but bases are empty | User cannot list the SMB base prefix; base is hidden. | Check share/folder ACLs; test the probe manually. |
| Documents disappear | Folder/file probe denied; `localRoot` wrong; `verifyFiles` digest missing/changed; SMB error. | Check base source paths; reindex; run the worker with a ticket; inspect the cache window. |
| All documents hidden with `verifyFiles: true` | Documents lack `sourceHash` (legacy/path edge), or file bytes changed. | Reindex from source; verify digest; temporarily use folder probes only if acceptable. |
| `kb-ad-*` temp dirs accumulate | Process crashed before logout/expiry. | Exclude these directories from backups. Remove stale ones only after confirming no live session uses them. |
| Worker timeout / no detail | Node ignores worker stderr; SMB slow/locked, LDAP slow. | Run `check_access.py` manually to see the traceback; raise `timeoutMs`; check SMB signing/encryption. |
| SMB signing/encryption error | Server policy mismatch. | Enable SMB signing/encryption on the share/server; test with `smbclient -k`. |
| Tools cannot see SMB base | Expected: no ticket in tool context. | Use the panel to search; or mark the base shared only if it is truly public. |

Run this check from the installed plugin directory, substituting your test
account, domain controller, group and share. Use Python with the Samba
bindings. The subshell uses a private temporary cache for both checks
and removes it on exit. Enter the password at the prompt.

```sh
(
set -eu
cache_dir=$(mktemp -d)
export KRB5CCNAME="FILE:$cache_dir/ticket"
trap 'rm -f "$cache_dir/ticket" && rmdir "$cache_dir"' EXIT
kinit user@KB.EXAMPLE
printf '%s' '{"action":"groups","dc":"dc1.kb.example","groups":["KB-Readers"]}' \
  | python3 lib/runtime/ad/check_access.py
printf '%s' '{"action":"access","items":[{"server":"files01","share":"Data","parts":["Engineering"],"directory":true}]}' \
  | python3 lib/runtime/ad/check_access.py
)
```

The first response lists the matching groups and effective SIDs. The
second returns `{"allowed":[true]}` when that user can list the folder
and its parents. Check the folder permissions if it returns `false`.

### 7.11 AD limitations and untested claims

- The opt-in HTTP integration test uses a disposable Samba domain with
  Kerberos, sealed LDAP, nested groups and signed, encrypted SMB. Site DNS,
  HTTPS termination and real group membership remain deployment checks.
- Samba uses sealed LDAP on port 389. Check the site's directory requirements.
- The worker derives effective group SIDs from the ticket and current LDAP
  membership. They stay on the server. Graph permission snapshots match
  synchronized on-premises SIDs by principal kind. Display names and email
  suffixes do not authorize a real Samba session. See [Graph setup](USAGE.md#6-sharepoint-and-onedrive).
- Session lifetime is fixed; there is no refresh/renewal. Restart clears all.
- Serve the panel over HTTPS. Direct TLS and the trusted loopback HTTPS proxy set the `Secure` cookie attribute.
- `smb` coordinates are editable through the API by a `settings` administrator;
  a compromised knowledge admin can redirect probes. Restrict who can change
  bases, or keep SMB coordinates in deployment-managed config.
- Ovis/AD paths are Unix-oriented; Windows support is not implemented for these
  paths.

---

## 8. The ACL question: can it search only permitted folders?

**Short answer: no, not as a native SMB ACL predicate/index.** The plugin's
index knows chunks, documents, and (for folder bases) local source paths; it
does not store SMB ACLs. Retrieval filters before ranking: it resolves the
requested document scope, probes every candidate document's permission before
ranking, intersects the search's document filter with the allowed set, then
ranks. A hidden document never consumes a retrieval seat. Cost scales with the
whole scope, mitigated by the 60-second probe cache.

This is not an SMB "search only folder X" query. The closest thing to "only
permitted folders" is:

- `baseId`/`baseIds` + `docIds`/`filter` to restrict the scope, then ACL
  filtering on that scope; or
- a `shared: true` base, which bypasses SMB entirely; or
- internal/uploaded content, which has no share identity and is visible to every
  authenticated reader.

The `SearchResult.acl` object reports `mode: 'prefilter'`, `checked`, `hidden`,
and `elapsedMs` (after cache reuse).

### 8.1 `smb.verifyFiles`


| Value | Probe | Enforces | Cost |
|---|---|---|---|
| `false` (default) | Containing folder (and ancestors) | Share + folder ACLs; **not** per-file deny ACLs | ~0.22 s per folder first probe; cached 60 s |
| `true` | The file itself; reads all bytes and compares SHA-256 to the indexed digest | Per-file ACLs + changed-byte detection | Much slower (full file read over SMB per uncached probe) |

With `verifyFiles: true`, a document whose digest is missing or not 64 lowercase
hex is **denied** (`src/knowledge/acl.ts`). Path/file imports store
`sourceHash`; a legacy document may need a reindex to acquire one.

### 8.3 `smb.localRoot` and mapping

The plugin maps a document's absolute `sourcePath` to a share-relative path by
`relative(localRoot, sourcePath)`, then prepends `smb.prefix`:

```
sourcePath  /mnt/data/Engineering/team/report.pdf
localRoot   /mnt/data/Engineering
prefix      Engineering
→ parts     ["Engineering", "team", "report.pdf"]   (file probe with verifyFiles)
→ folder    ["Engineering", "team"]                 (default folder probe)
```

Without `localRoot`, the root is derived by walking up to the topmost directory
container that carries a `sourcePath`; uploads have no source path and are
allowed. If no root can be derived, the document is denied. The performance
notes warn: set `localRoot` on directory bases or probes may deny everything.

Path safety: the relative path must not be absolute or contain `..`; each
component must be non-empty, ≤255 chars, without `:`, control characters, `.`
or `..`. `prefix` is split with the same rules. An unsafe path is denied before
the worker is called.

### 8.4 Folder probes vs file probes

The worker checks every ancestor directory is listable; then:

- **Directory probe** (folder default): opens the target folder with
  `SEC_DIR_LIST`. It does not open the file. A per-file deny ACE inside an
  otherwise listable folder is not seen.
- **File probe** (`verifyFiles`): opens the file with `SEC_FILE_READ_DATA` and
  hashes the bytes. It still checks all ancestors. A file whose bytes changed
  since indexing is denied until it is reindexed.

This is the central ACL trade-off: speed/default correctness at the folder
level vs exact per-file enforcement at a much higher probe cost.

### 8.5 The 60-second cache

A completed SMB allow or deny can be reused for 60 seconds for the same
account, ticket and probe. Ordinary search can take that long to reflect
changed permissions. Transport failures deny the current request and leave
new probes eligible for retry. Restore renews source grants before sending a
batch to an embedding provider and before publishing. The in-memory cache is
limited to 50,000 entries and is cleared when the process restarts.

### 8.6 Fail-closed behaviour

Every one of these hides the document (or base):

- no session/ticket (service principal, signed-out user, local reader in AD),
- SMB error/timeout, worker crash, malformed worker response,
- unmappable path (missing `localRoot`, outside root, unsafe component),
- missing/invalid digest under `verifyFiles`,
- an empty/absent Graph ACL snapshot for a non-shared graph base,
- a `shared` check that cannot be resolved.

There is no "fail open" fallback. The corollary is that an SMB outage looks like
"all documents disappeared", not an error; see the troubleshooting table.

### 8.7 Shared bases bypass

`shared: true` is checked before SMB probing in the prefilter ACL pass,
in base visibility, document lists, and Graph ACL checks. It is a publication
switch, not an ACL. A settings administrator can flip it; the panel labels it
"Available to everyone".

### 8.8 Model tools have no ticket

Tool calls run in the DSH service context, not the browser session. There is no
Kerberos ticket, so:

- SMB-backed bases are hidden (`baseVisibleToService` returns false unless the
  base is shared).
- Non-shared graph bases are hidden (the ticketless context cannot match a
  Graph permission snapshot).
- Internal bases (uploads/text/URLs) and shared bases are readable.
- AD mode blocks all model tools that modify the library.

Auto-retrieval applies the same visibility checks. Use the signed-in panel
for restricted SMB and Graph content.

### 8.9 Performance implications

From `docs/performance.md` and the implementation:

| Path | Measured / expected |
|---|---|
| `kinit` | ~54 ms |
| SMB folder probe | ~0.22 s first, cached ~60 s |
| Prefilter on a large scope | One probe per distinct folder in folder mode, or per distinct file path and digest with `verifyFiles`. Workers check up to 64 uncached probes per call. |
| Protected search | The permission check finishes before passages are ranked or sent to a reranker. |
| `verifyFiles` | Full file read and SHA-256 per uncached file probe |
| 128 MiB HTTP body | The panel groups up to 90 MiB of raw input per request, about 120 MiB after base64. |

These figures come from a development machine and a small mixed corpus.
The 60-second cache keys each decision by user, ticket and probe. In folder
mode, documents in the same folder can share a single probe. A fresh
permission check bypasses the cache.

Tests: `tests/acl.spec.ts` covers folder vs file probes, `localRoot` derivation,
traversal/digest denial, shared bypass, no-ticket fail-closed, 60 s cache expiry,
and base visibility. `tests/auth-http.spec.ts` covers AD HTTP filtering for
bases, document lists, search hits, raw citations, shared flip, prefilter, and
reader config redaction. It does **not** exercise a real SMB server or DC.

---

## 9. Security model and hardening

The full review is in [REVIEW.md](./REVIEW.md). This section is the operational
summary.

### 9.1 Trust boundaries

| Boundary | Default | Risk |
|---|---|---|
| DSH HTTP listener | Trusted local (`authMode: none`) | Anyone who can reach the port with a loopback `Host` is the local admin. |
| Browser session | Cookie `dsh_kb_session` (local/AD) | HttpOnly and SameSite Strict. Direct TLS and HTTPS forwarded by the trusted loopback proxy set Secure. |
| Model tools | Service principal, no session | AD tools can read public internal and shared content. Library writes are blocked. |
| SMB probe | Signed-in user's ticket | Folder-level default; `verifyFiles` for per-file; fail closed. |
| Graph | App-only client credentials | Per-item permission snapshots and verified AD SIDs. Confirm directory consent and test the target tenant. |
| Storage | DSH_HOME files | Secrets plaintext; raw documents on disk; backups sensitive. |

### 9.2 Recommended deployment baseline

1. `DSH_HOME` per security boundary.
2. Bind DSH to loopback or put it behind an authenticating HTTPS proxy.
3. Use `authMode: local` or `ad`; complete local bootstrap before exposure.
4. If AD: HTTPS, least-privilege groups, `localRoot`, `verifyFiles` where needed,
   and test with two users.
5. Restrict `settings`/`models`/`sync`/`policy` to administrators.
6. Back up domain + SQLite (with WAL) + raw + artifacts; protect the backup.
7. Monitor logs for `knowledge:` warnings, ACL denials are silent by design, so
   pair with file-server audit logs.
8. Confirm that model tools return only the intended public and shared content.
   Check restricted documents using two signed-in accounts.

---

## 10. Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Sidebar has no Knowledge entry | Plugin row enabled? `lib/client.js` built and served? Browser console errors? | Rebuild/reinstall, refresh, check the DSH plugin row and client bundle. |
| 401 on every panel call | `authMode` local/ad and no session; expired cookie. | Sign in; check `/knowledge/auth/status`. |
| 403 on save | The account lacks `settings`. | Check group membership and sign in again. |
| 503 `storage_unavailable` | Domain open or SQLite open failed; disk full/permissions/locked file. | Check DSH logs, file permissions, disk; stop other processes; back up before repair. |
| Library empty after restart | Storage-domain absent (memory fallback) or wrong `DSH_HOME`/profile. | Check storage backend and `DSH_HOME`; see review. |
| Search returns nothing | Embedding model not ready; mode lexical with no term match; all docs hidden by ACL; disabled scope. | Check Recall Test with a literal term; check model status; check AD visibility; check toggle. |
| Local model never ready | Download blocked/mirror; cache incomplete; ONNX binding failure. | Settings → Local Models: download/self-test; check `hfEndpoint`; inspect logs. |
| Import fails on PDF | Scanned PDF without Ovis; parser timeout; unsupported encryption. | Install OvisOCR3 or use MinerU; split the PDF; reindex. |
| Import fails on Office file | Zip corruption/unsupported legacy; parser dependency missing. | Try another file; check logs; use MinerU for complex PDFs. |
| File exceeds 90 MiB | The browser limits raw input so the encoded request fits within 128 MiB. | Use a smaller file or an authorized server path. |
| "source unavailable" | Original deleted; text/URL doc has no original; stale citation id. | Re-import/reindex; search again; open the document in the panel. |
| Citation opens top of document | Source changed or passage not located. | Check the extracted text and refresh the index if the source changed. |
| SharePoint sync always partial | Unresolved item failure or remaining pages after a bounded run. | Fix/remove the item; split large files; check Graph permissions; retry. |
| AD documents all hidden | No ticket in tool context; `localRoot` wrong; SMB error; shared flag off. | Use the panel; check `localRoot`; run the worker manually; consider `shared` only if public. |
| AD sign-in 503/403 | Backend init, policy file, Python/Samba, LDAP, group membership. | See §7.10. |
| A base is absent from chat | Disabled invocation, selection or service visibility. | Check the panel selection and run `knowledge_list_bases` again. |
| Ovis not found on Windows | Discovery uses `venv/bin/python`. | Use Linux for Ovis/AD; see review. |
| Memory grows | Vector cache per base, local model processes, large rawText/chunk responses. | Restart/monitor; cap bases; use remote embeddings; see review. |

Useful diagnostics:

```sh
# Show the effective profile config (DSH provided)
dsh --profile "$DSH_PROFILE" --dump-config

# Check the built SMB worker exists
ls -l lib/runtime/ad/check_access.py

# SQLite sanity (stop DSH first)
sqlite3 storages/knowledge-chunks.sqlite 'PRAGMA integrity_check;'

# Check WAL files exist and belong to the DB
ls -l storages/knowledge-chunks.sqlite*
```

---

## 11. Appendix

### 11.1 HTTP surface (summary)

Routes under `/knowledge` generally return `{ ok, value }` or
`{ ok:false, error:{code,message} }`. Successful requests for originals,
artifacts and page images return bytes. Authentication is required except for
`/auth/status`, `/auth/login`, `/auth/logout`, and `/auth/password` bootstrap.
`authMode: none` authenticates every request as the local admin after the
loopback peer/`Host` guard (and requires the panel header on mutations).

| Route | Method | Permission | Purpose |
|---|---|---|---|
| `/auth/status` | GET | public | Mode, signed-in user, bootstrap. |
| `/auth/login` | POST | public | local/AD sign-in; sets cookie. |
| `/auth/logout` | POST | public | clears session/ticket. |
| `/auth/password` | POST | bootstrap or settings | Set the local admin password. First-run bootstrap also requires `setupToken`, printed in the service log. |
| `/auth/policy` | GET | policy | group policy snapshot. |
| `/config` | GET/PUT | read / settings | effective config; PUT runtime overrides. |
| `/knowledge-toggle` | GET/PUT | read / settings | invocation switch and base scope. |
| `/groups` | GET/POST/PATCH/DELETE | read / settings | group CRUD. |
| `/stats` | GET | read (AD: settings) | global stats. |
| `/bases` | GET/POST | read | list visible bases or create a private base. Advanced settings require administrator access. |
| `/bases/:id` | PATCH/DELETE | read and ownership or settings | rename or delete. Advanced changes require settings. |
| `/bases/:id/documents` | GET/POST | read / settings | list; add text/file/URL. |
| `/bases/:id/files-batch` | POST | read and ownership or settings | Check `partial` for accepted files before retrying. |
| `/bases/:id/import-directory[-tree]`, `/import-path` | POST | sync | path imports. |
| `/bases/:id/source-path` | POST | settings plus sync in AD | repoint a source. |
| `/bases/:id/directories` | POST | settings | create a directory container. |
| `/bases/:id/reindex` | POST | settings | background base reindex. |
| `/bases/:id/restore` | POST | settings | Rebuild into a new base. A `config` override merges over the source config, preserving SMB/Graph ACL coordinates. |
| `/import-directory/:jobId` | GET | read | job status. |
| `/import-directory/:jobId/cancel` | POST | sync | cancel an authorized import. |
| `/bases/:id/sharepoint/status` | GET | read | Full sync details with `settings`. Other readers get `configured` and a visible file count. |
| `/bases/:id/sharepoint/sync` | POST | sync + settings/owner | delta sync. |
| `/documents/:id` | GET/PATCH/DELETE | read/settings | detail/rename/delete. |
| `/documents/:id/chunks` | GET | read | Page with `offset` and `limit`. Up to 500 chunks without vectors or 128 with `includeEmbeddings=true`. |
| `/documents/:id/evidence` | GET | read | structured evidence. |
| `/documents/:id/artifacts/:assetId` | GET | read | inline asset. |
| `/documents/:id/raw` | GET | read | original bytes; `inline=1`. |
| `/documents/:id/page-image` | GET | read | PNG image of a page. |
| `/documents/:id/rescan` | GET | read | Directory scan status. |
| `/documents/:id/rescan` | POST | sync | Start a directory scan. |
| `/documents/:id/sync-settings` | PUT | settings | Change the schedule. |
| `/documents/:id/reindex`, `/documents/:id/refresh`, `/documents/:id/cancel` | POST | settings | Document maintenance. |
| `/documents` | DELETE/POST reindex | settings | bulk delete/reindex. |
| `/search` | POST | read | search. |
| `/local-models*`, `/local-ocr*`, `/local-ollama*`, `/processors*` | mixed | models | Managed MinerU and cache directory operations require `settings`. |
| `/import` | POST | settings | import without selecting a base. |
| `/default-base` | GET/PUT | read / settings | read or change the default. |

The exact permission map is `requiredPermission` in `src/knowledge/http.ts`.

### 11.2 Source map

| Path | Role |
|---|---|
| `src/index.ts` | Host loader entry for the browser panel |
| `src/knowledge/index.ts` | `KnowledgeService`: lifecycle, bases, documents, ingest, search, stats, HTTP helper methods |
| `src/knowledge/http.ts` | `/knowledge/*` routing, auth, body limits, raw downloads |
| `src/knowledge/domain.ts` | storage-domain spec and zod schemas |
| `src/knowledge/store.ts` | domain/chunk/raw facade, recovery, generation journal |
| `src/knowledge/chunkdb.ts` | SQLite engine, FTS5, vector cache |
| `src/knowledge/chunk.ts`, `structured-chunk.ts` | chunking |
| `src/knowledge/parse.ts`, `document-processing.ts`, `ocr.ts`, `ovis.ts` | parsing/OCR |
| `src/knowledge/embed.ts`, `embed-worker.ts`, `embed-process.ts` | local/remote embeddings |
| `src/knowledge/rerank.ts`, `local-rerank.ts`, `search-rerank.ts` | reranking |
| `src/knowledge/search.ts`, `retrieval.ts`, `search-context.ts` | retrieval |
| `src/knowledge/acl.ts`, `auth/*` | per-user ACLs/auth |
| `src/knowledge/sharepoint.ts` | Graph |
| `src/tool-knowledge/*` | tools, rendering, auto-retrieval |
| `src/ui/client/*` | browser panel/source viewer/settings |
| `src/runtime/ad/check_access.py` | Samba/LDAP worker |
| `build.mjs` | host/client builds, worker copy |
| `cordis.patch.yml` | bundle rows and deployment defaults |
| `docs/performance.md` | measured performance notes |
| `docs/authentication.md` | auth/ACL deployment notes |
| `docs/sharepoint.md` | Graph integration notes |
| `docs/retrieval-controls.md` | auto-retrieval/omit notes |
| `docs/mineru-self-hosted.md` | MinerU deployment |

### 11.3 Glossary

| Term | Meaning |
|---|---|
| Base | A named library of documents/chunks. |
| Group | A display grouping of bases; no retrieval effect. |
| Directory base / folder base | A base containing a directory container tree; may be path-bound for sync and SMB ACLs. |
| Raw copy | The original bytes stored under `knowledge-raw`. |
| Artifact | A parsed document generation (manifest/blocks/assets) under `knowledge-artifacts`. |
| Chunk | An indexed passage; the retrieval unit. |
| Context window | Ordered before/anchor/after excerpts attached to a hit, token-bounded. |
| Prefilter | Per-user ACL checks always run before ranking. |
| Shared base | A base flagged for every authenticated reader; bypasses SMB/Graph checks. |
| OvisOCR3 | The managed local OCR pipeline. |
| MinerU | External document-understanding service (cloud or self-hosted). |
| RRF | Reciprocal rank fusion of lexical/vector (or multi-query) rankings. |

---

*For current deployment checks, see [verification](verification.md).
The [December 7 review](REVIEW.md) covers an earlier snapshot.*

## Deleting bases and recovering from interruptions

- **Delete cancels its own work first.** Deleting a base marks every directory-import and reindex job for that base `cancelled`, aborts active index/processing controllers, then waits only for the current file boundary on the base lock. A base that is mid-import therefore deletes in milliseconds instead of waiting for the whole import; chunks, raw files and artifacts are swept by base id.
- **Interrupted writes can resume at boot.** Recovery identifies unfinished rows and reuses matching vectors. Each base can opt out with `resumeInterruptedOnStartup`. A per-base limit and an aggregate profile limit apply to eligible rows. If the log reports a skipped recovery, use the manual repair action.
- **Long imports can be interrupted at any time.** Committed documents stay; an uncommitted batch is discarded by SQLite's WAL recovery and reindexed. Re-running the same Path import is idempotent: unchanged files are skipped by content hash. A directory import also leaves one intent record under `<DSH_HOME>/storages/knowledge-resume/`; the next boot resumes the flat job or tree sync after document recovery, subject to the base's `resumeInterruptedOnStartup`. The chunkless-repair ceiling `autoRepairMaxDocuments` does not bound directory resume, so a large interrupted import is not blocked by it.
- **Check job progress alongside `stats`.** A document placeholder may appear before its passages are searchable. Chunk totals count published passages. A replacement can still show the previous count while a new generation is being built. Saved batches can survive a restart and help recovery without appearing in those totals. Check the final job status and any failed or pending documents before declaring the import complete.

### Import progress API

`GET /knowledge/imports` lists active, suspended and recent background jobs. A settings administrator sees entries like this inside the response value.

```json
[{"jobId":"…","baseId":"…","kind":"directory","imported":123,"skipped":4,
  "total":50255,"current":"…/Arts/…md","errors":0,"done":false,"cancelled":false}]
```

Use `current` for the file in progress and check `errors`, `cancelled`,
`partial` and `suspended` before interpreting `done`. Readers see jobs for
accessible bases with an empty current filename and zeroed counters.

For progress and remaining time, administrators can request
`GET /knowledge/pipeline?baseId=<id>`. For a directory import or whole-base
reindex, `doneCount` is the smaller of `total` and the sum of `imported`,
`skipped` and `failed`. Divide by `total` only when positive. `etaSeconds`
can be null, including while paused and after completion.

Page-level OCR progress is not streamed yet: the OvisOCR3 worker recognizes a whole PDF and returns per-page results at the end, and pdf.js extraction is a single document call. The panel therefore shows document-level extraction progress plus the current file; a true page counter needs a streaming page protocol in the OCR worker.
