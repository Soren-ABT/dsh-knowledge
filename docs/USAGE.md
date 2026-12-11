# Using and operating dsh-knowledge

This guide covers `dsh-knowledge` 0.9.17 on the `ovis-integration` branch. It is written for three readers:

- end users who import documents and ask questions in chat;
- DSH administrators who install the plugin, manage models and OCR, and run a server;
- developers who call the plugin's HTTP surface or extend its tools.

The source of truth is the code in this checkout. Commands that were actually run are marked in the verification table below. Steps that depend on a domain controller, a Microsoft 365 tenant, a managed OCR download, or a live backup are marked **not validated in this environment**.

## Verification status

| Item | Result |
| --- | --- |
| `pnpm run typecheck` | Passed |
| `pnpm exec vitest run tests/config.spec.ts tests/working-collapse.spec.ts` | 28 tests passed |
| `pnpm test` | 868 passed, 7 skipped; the panel interaction suite skips itself when `jsdom` is absent. See [Tests and known environment failures](#96-tests-and-known-environment-failures) |
| `pnpm run verify:workspace` | Passed, 5 explicit build decisions |
| `pnpm run verify:package` | Passed, packed artifact verified for 0.9.17 |
| `pnpm run verify:release` | Failed on stale release metadata and README version strings. See [Known inconsistencies](#known-inconsistencies) |
| Live `GET /knowledge/setup-status`, `GET /knowledge/ocr/install-status`, `GET /knowledge/bases`, `POST /knowledge/search` | Passed against the running DSH 0.2.2-rc.4 server on port 3095 |
| Live `session/list` and `session/page` RPC | Passed; the request envelope and cookie handoff below are taken from that run |
| Fresh profile creation with `dsh --profile web --dump-config` | Passed in an isolated `DSH_HOME` |
| Full tarball install | Passed through `scripts/install-plugin.sh` with a warm offline pnpm store: install, boot, and official removal completed |
| Real Active Directory, SMB file server, SharePoint/OneDrive tenant | Not validated in this environment. The repository records a Samba AD validation on 0.9.1; SharePoint is fixture-tested |
| Managed OvisOCR3 download and install | Not validated. The live server reports a legacy install and does not modify it |
| `VACUUM INTO` backup | Command reviewed, not executed during a live 50k-document import |

The live server used for the HTTP checks was already running. No server was restarted or stopped while writing this guide.

## 1. Install and first boot

### 1.1 Prerequisites

| Requirement | Detail |
| --- | --- |
| Node.js | `package.json` engines: `^22.19.0 || >=24.0.0` |
| DSH | A profile that composes `webServer`, `storageDomain`, `tools`, `systemPrompt`, and the client slots declared in `package.json` |
| Disk | The SQLite chunk database, raw source copies, parsed artifacts, local model weights, and optional OCR environment. Sizes are in [Disk usage and capacity](#75-disk-usage-and-capacity) |
| Network | Hugging Face or an `hfEndpoint` mirror for local models; the package registry for install; Graph, SMB, LDAP, or KDC only when those features are used |

The install commands below use the profile name `web`. Replace it if you use another profile.

Fast path: one command writes the build approvals, installs the tarball, and adds the profile bundles.

```sh
sh scripts/install-plugin.sh web dsh-knowledge-0.9.17.tgz
dsh web
```

The script uses `$DSH_HOME` when set and otherwise `~/.dsh`. The manual steps in 1.2 and 1.3 remain available when you need to inspect or change the profile policy.

### 1.2 Create the profile and write the build policy

A fresh DSH profile is created on first use. The built-in `web` template already contains `packages`, `nodeLinker`, and `autoInstallPeers` in `pnpm-workspace.yaml`, but it has no `allowBuilds` map:

```sh
export DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
dsh --profile web --dump-config >/dev/null
```

Edit `$DSH_HOME/profiles/web/pnpm-workspace.yaml` and merge this mapping into the existing file. Do not add a second top-level `allowBuilds:` key.

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

This exact set is enforced by `scripts/verify-build-policy.mjs`. The reasons for each decision:

- `esbuild` and `sharp` need their install scripts for the build and image-processing paths.
- `onnxruntime-node` is the native runtime for local embeddings and reranking.
- `protobufjs` is a transitive dependency of the ONNX and Transformers stack.
- `tesseract.js` stays `false`. It is a dev dependency, and the runtime OCR path is OvisOCR3. Its install script is not needed.

pnpm blocks package lifecycle scripts unless it has an explicit decision. Without the map, `dsh plugin add` can stop after creating the profile and leave the package dependency unresolved. The two errors seen in this repository's history are:

- `ERR_PNPM_IGNORED_BUILDS`, which names the package whose build script needs a decision;
- `ERR_PNPM_WORKSPACE_MANIFEST_WRITER_PARSE`, which means the profile's `pnpm-workspace.yaml` is malformed, often because two `allowBuilds:` keys were merged incorrectly.

Back up the profile file before editing it. If a first `add` fails, the profile usually exists already; fix the YAML and run the same `add` command again.

### 1.3 Install from the tarball

The repository contains `dsh-knowledge-0.9.7.tgz`. The package gate verifies that this tarball includes `lib/index.js`, `lib/knowledge/index.js`, `lib/tool-knowledge/index.js`, `lib/client.js`, `cordis.patch.yml`, and `pnpm-workspace.yaml`.

```sh
dsh plugin --profile web add /absolute/path/to/dsh-knowledge-0.9.7.tgz
```

For a published npm version, the equivalent form is:

```sh
dsh plugin --profile web add dsh-knowledge@0.9.7
```

The tarball is the artifact that was checked by `pnpm run verify:package` in this environment. The repository's npm publication state is outside this checkout, so use the tarball when you need the checked build.

A source checkout needs a build before it can be installed:

```sh
pnpm install
pnpm run build
```

`pnpm run build` emits the host bundles, `lib/client.js`, type declarations, and the SMB worker. Installing a source directory without building leaves the package without its runtime bundles.

If the install stops on registry timeouts, it is a network failure, not a policy failure. Check the pnpm log under `$DSH_HOME/profiles/web/.plugin-manager/logs/`, then rerun the same command. The isolated install attempted for this guide downloaded part of the graph before stopping on `ETIMEDOUT`.

### 1.4 Enable the web half

The plugin ships two halves:

- the host service and tools, inserted by `cordis.patch.yml`;
- the browser panel, declared in `package.json` as a `dsh.client` bundle for the `web` platform.

The panel appears only when the profile also composes `@deepseek-ai/dsh-web-app`. The built-in `web` profile does. The plugin injects `webServer` for its HTTP route, so a non-web profile must still provide that service for the host half to load; it will not render the Knowledge sidebar entry without the web client.

After install, check that the profile package lists the plugin in its bundle stack:

```sh
node -e "const p=require(process.env.DSH_HOME+'/profiles/web/package.json'); console.log(p.dsh.profile.bundles)"
```

Expected output includes both `@deepseek-ai/dsh-web-app` and `dsh-knowledge`. If `dsh-knowledge` is missing from `dsh.profile.bundles`, the plugin was installed as a dependency but its patch layer was not composed.

### 1.5 First boot and the token URL

Start the web profile:

```sh
dsh --profile web --no-open --port 3095
```

The server prints a line in this form:

```text
dsh web: http://127.0.0.1:3095/?token=<process-token>
```

The URL token comes from the DSH host process, not from dsh-knowledge. DSH mints a launch token at startup, adds it to the advertised URL, and exchanges it for a signed, HttpOnly browser cookie when the page is opened. First-run admin setup uses a separate one-time token: the service prints `knowledge: first-run admin setup token: ...` to its log, and the Set admin password request must include it. Forwarded requests are refused.

Operational consequences:

- Open the printed URL once in a browser. A 303 redirect sets the cookie and sends the browser to `./`.
- The URL changes when the process restarts. Treat the token as a secret for the lifetime of that process.
- `--public-url` changes the advertised root but does not make the token portable to another process.
- A `dsh_kb_session` cookie is separate. That cookie is created by the knowledge plugin's `authMode: local` or `authMode: ad` login and is described in [Sign-in and authentication modes](#sign-in-and-authentication-modes).

On a fresh install, the Knowledge entry appears at the bottom of the DSH sidebar. The first panel load may show the setup banner described next.

### 1.6 Expected setup banner and readiness

The browser client polls `GET /knowledge/setup-status` every 3 seconds. While a required step is not ready, it shows a fixed banner in the bottom-right corner with the title `Setting up the knowledge base…` and one line per step:

- `✓` for ready;
- a percentage for downloading;
- an error marker for an error state;
- `…` for pending.

The banner disappears when every required step is ready. Before that it offers **Set up missing models**, which calls `POST /knowledge/setup-ensure` to start the configured model downloads and the managed OCR install; progress continues to update on the banner. A 401 or 403 stops the poll so the sign-in screen does not retry forever.

`setupStatus()` currently emits these steps:

| Step | Emitted when | Ready state |
| --- | --- | --- |
| `embedding` | `embeddingProvider` is `local` and the model id is non-empty | Local model files are downloaded and validated |
| `rerank` | `rerankModel` starts with `local:` | The local reranker is ready |
| `ocr` | Always | Managed or legacy OvisOCR3 is detected |

`ready` is true only when every emitted step is ready. With an external embedding provider, the embedding step is omitted. With a remote reranker, the rerank step is omitted. OCR is emitted unconditionally in the current source.

Check readiness without the browser:

```sh
curl -sS http://127.0.0.1:3095/knowledge/setup-status
```

A ready server returns:

```json
{
  "ok": true,
  "value": {
    "ready": true,
    "steps": [
      { "id": "embedding", "label": "Embedding model (Qwen3 0.6B)", "state": "ready", "progress": 100, "detail": "" },
      { "id": "rerank", "label": "Reranker (bge-base)", "state": "ready", "progress": 100, "detail": "" },
      { "id": "ocr", "label": "OCR pipeline (OvisOCR3)", "state": "ready", "progress": 100, "detail": "detected (legacy install)" }
    ]
  }
}
```

In `authMode: local` or `authMode: ad`, this request needs the knowledge session cookie, not only the DSH browser cookie. In `authMode: none` it needs no plugin login, but the request must still come from a loopback peer with a loopback `Host` (see §9.1).

If `ready` is false:

- `embedding` or `rerank` pending: download the model in Settings, Local Models.
- `ocr` pending: install the managed OCR pipeline, or accept that scanned PDFs cannot be indexed. The current banner keeps showing until OCR is ready.
- A step shows `error`: open Local Models or the OCR card and read its message. The setup banner shows only state, not the full error.

The live server used for this guide reports `ready: true` and `"detected (legacy install)"`, which is the expected result of a legacy OCR install.

### 1.7 Upgrade

Back up first. See [Backup and restore](#76-backup-and-restore).

```sh
# Stop the server before replacing files.
dsh plugin --profile web add /absolute/path/to/dsh-knowledge-<new-version>.tgz
dsh --profile web --no-open --port 3095
```

After the restart:

1. Open the new printed URL.
2. Check `GET /knowledge/setup-status`.
3. Open the panel and confirm the bases and document counts are present.
4. If the release notes call for a schema migration, let startup finish before importing. The 0.9.1 release moved document metadata from the DSH domain JSON unit into `knowledge-chunks.sqlite` with a one-time migration.

Changing a base's embedding model does not take effect by editing the field on a populated base. The service refuses the direct switch and directs you to rebuild the base. Use the Rebuild action and let the reindex finish. The rebuild keeps the source base's SMB mounts, SharePoint drive, probe credentials, and ACL settings; the model override changes only the embedding fields it names. Reindexing a file also refreshes its stored source hash from the processor artifact, so a later directory rescan sees the current file.

### 1.8 Uninstall

Stop the server first.

```sh
dsh plugin --profile web remove dsh-knowledge
```

Then check the profile package, with `DSH_HOME` exported as in section 1.2:

```sh
node -e "const p=require(process.env.DSH_HOME+'/profiles/web/package.json'); console.log(p.dependencies, p.dsh.profile.bundles)"
```

The `dependencies` map should no longer contain `dsh-knowledge`, and the bundle list should no longer contain it. A known upstream DSH CLI cleanup issue can leave the bundle entry behind when `remove` times out after removing the dependency. If that happens, remove the `dsh-knowledge` string from `dsh.profile.bundles` in the profile package file, or recreate the profile from the shipped template. The repository's `scripts/smoke-packed-lifecycle.mjs` encodes this check.

Uninstalling the package does not delete knowledge data. These paths remain under `DSH_HOME`:

- `storages/knowledge-chunks.sqlite`;
- `storages/knowledge.json`;
- `storages/knowledge-raw/`;
- `storages/knowledge-artifacts/`;
- `cache/dsh-knowledge/local-models/`;
- `storages/knowledge-ocr3/` if a managed OCR install exists.

Delete them only after a backup, and only with the server stopped.

## 2. First run

### 2.1 Open the panel and create a base

Open Knowledge at the bottom of the DSH sidebar. The panel is a full-screen dialog. `Esc` closes the foreground dialog or menu, and `Esc` on the main panel returns to DSH.

Create a base with New base:

- Name is required.
- Description is optional.
- Group is optional. Groups are for display and do not affect retrieval.
- Source type is either Regular (files, text, web) or SharePoint/OneDrive (Microsoft Graph).

Only one base can be the default import target. The first base you create becomes the default. The default is marked with a star, and a base-less file drop goes there.

A reader-created base is private in `authMode: local` and `authMode: ad`. An administrator-created base is an unowned catalog entry. See [Private and shared bases](#410-private-and-shared-bases).

### 2.2 Add a first document

Use Add Data Source on the base, or drop a file onto the base.

The menu has five entries:

| Entry | What it does |
| --- | --- |
| Files | Opens the file picker. The panel accepts up to 20 files per selection and 22 MB per file. Supported extensions: `txt`, `md`, `markdown`, `mdx`, `csv`, `html`, `htm`, `json`, `log`, `pdf`, `docx`, `doc`, `pptx`, `ppt`, `xlsx`, `xls`, `epub` |
| Directory | Opens a folder picker and imports the supported files in that folder tree. This is an upload copy, not a persistent binding. The 22 MB per-file panel limit applies |
| Path | Accepts an absolute path on the DSH host. A directory path binds a source that can be rescanned and synced. A file path imports one server-side file |
| Link | Imports one HTML page or raw Markdown URL, up to 8 MiB and 30 seconds per fetch |
| Note | Creates a text document from typed content |

The 22 MB panel limit is a client-side pre-check. The HTTP upload route accepts a 128 MiB JSON body, which is roughly 96 MiB of base64-encoded file data. Files larger than 22 MB can be imported through Path when the DSH process can read them from disk.

Same-name conflicts are resolved with Keep both, Replace, or Rename, depending on the dialog and the configured `conflictStrategy`. Directory imports skip unsupported extensions.

A base-less drop uses the default base. If no default exists, the service creates one named after the first file and stores it as the default. The name is sanitized and bounded to 120 characters; the fallback is `Knowledge`. The readback in the panel is `Created knowledge base “<name>” and set it as default`.

### 2.3 Add directories and paths

Directory and Path are different operations:

- Directory uploads the chosen folder's files as copies. It creates directory container documents and is useful for a one-time import from the browser.
- Path reads an absolute path on the DSH server. A directory creates a bound source with a `sourcePath`, which enables Rescan directory and optional scheduled sync. A single file is imported once.

To bind an existing uploaded directory to a server path later, open the directory row menu and choose Bind disk directory or Edit source path. Binding does not move bytes; it records the path used for later rescans and, in AD mode, for SMB path mapping.

The DSH process must be able to read the path. A path import is not limited by the 22 MB browser cap; it is still subject to parser limits and the document processor timeout.

### 2.4 Add URLs

Link imports one URL at a time:

- HTML is converted to text;
- UTF-8 Markdown is stored as text;
- the fetch has a 30-second budget and an 8 MiB body cap;
- redirects are checked against the same private-address policy on every hop.

Refresh snapshot re-fetches the URL in place and keeps the document id, folder, and custom title. An unchanged page reports `page unchanged`. The URL refresh sweep runs hourly when `urlRefreshHours` is greater than 0; only URL documents older than the configured number of hours are refreshed.

### 2.5 Add SharePoint or OneDrive

Create a base with Source type SharePoint/OneDrive and paste one of:

- a SharePoint site URL, for example `https://contoso.sharepoint.com/sites/HR`;
- a OneDrive account UPN, for example `alice@contoso.com`;
- a OneDrive personal-site URL, for example `https://contoso-my.sharepoint.com/personal/alice_contoso_com`;
- an explicit Graph drive id, `b!...` or `drive:b!...`.

Graph resolves the site and default drive before the base row is written. Press Sync in the base header to run the first delta sync. The header shows the target, last sync time, and created/updated/deleted/failed counts. An administrator gets a gear button for the Graph credentials.

### 2.6 Read the pipeline panel

The pipeline panel polls `/knowledge/pipeline?baseId=<id>` every 2 seconds and shows four bars:

| Bar | What it means |
| --- | --- |
| Scanning folders | Number of files found by the current or most recent directory scan |
| Importing documents | Completed count, total, remaining count, and an ETA computed from the observed rate |
| Extracting / OCR pages | Parsing, checking, or normalizing documents currently active |
| Vectorizing chunks | Chunk count and whether the base reports embedded vectors |

Below the bars:

- `Now:` shows the active document and stage with a percentage when the stage reports one.
- A failure count shows up to three file/error pairs. These are the import job's errors and are retried on the next sync.
- `Index incomplete` appears when one or more non-directory documents have zero chunk rows.

`Index incomplete` does not always mean a fault. A large directory import can show a high count while documents are still being processed. Check the import bar first. If the import is complete and the count remains, click Rebuild missing chunks. That button posts:

```json
{ "damagedOnly": true }
```

to `/knowledge/bases/<id>/reindex`. The service selects only non-directory documents whose `chunkCount` is 0 and rebuilds them. It does not reindex healthy documents.

Do not delete a base or a document while its import is running. The generation commit can fail with `document_generation_target_missing` if its target base or document row disappears mid-import.

## 3. Everyday use

### 3.1 Search modes

Recall Test is the panel's manual search surface. It shows matching chunks, scores, latency, and a Copy citation action.

The search mode is set per base in Base settings, or per request in the API:

| Mode | Retrieval lanes | Notes |
| --- | --- | --- |
| `auto` | Lexical plus vector when an embedding provider is configured | Falls back to lexical when no embedding is available |
| `hybrid` | BM25 plus vector, fused with reciprocal rank | If the vector lane fails, lexical results are still returned |
| `vector` | Vector only | Requires an embedding provider and stored vectors; a failed embedding does not fall back to lexical |
| `lexical` | BM25 only | No embedding model needed |

Reranking is a separate stage. A configured reranker can still run after a lexical or hybrid pass; the mode chooses the retrieval lane, not whether reranking happens. `rerankCandidates` caps how many candidates are sent to the reranker; `0` means all candidates.

`similarityThreshold` filters vector cosine scores and reranked scores. It does not turn BM25 into a cosine search. `topK` is capped at 50.

For identifiers, error strings, and exact terminology, lexical search is the reliable lane. For paraphrases and translated questions, use hybrid or auto. If a base has no embedding model, the panel labels it as lexical only and offers Settings to add one.

### 3.2 Automatic retrieval versus manual search

Automatic retrieval runs before a model step and folds a bounded evidence block into the conversation. It is controlled by these settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `autoRetrieve` | `true` | Enables or disables automatic retrieval |
| `autoRetrieveMode` | `every` | `every` searches each user message, `first` only the first message, `manual` disables automatic injection |
| `autoRetrieveWeight` | `3` per base | Maximum chunks this base may contribute to one injection; `0` excludes the base |
| `acknowledgeFirst` | `true` | Adds an instruction to say what the model understood before searching |
| `notificationWebhookUrl` | empty | Optional http(s) URL that receives import/reindex completion notices as JSON |
| `autoRetrieveCitation` | `true` | Adds the instruction to cite the injected source labels |
| `injectUsagePrompt` | `true` | Lists available base names in the system prompt |

The automatic path is deliberately cheaper than an explicit search:

- it uses the lexical lane first;
- it fetches 12 candidates;
- it may run a reranker with a 4-second budget;
- it injects 1 passage for a clear winner, up to 3 normally, and up to 6 when several scores are close;
- it throttles injections to one every 5 minutes per agent, with a one-chunk delta for a same-topic follow-up.

Use automatic retrieval for ordinary factual questions where the library is likely to contain the answer. Turn it off, or set it to `manual`, when you want the model to search only on request, when a task is a file edit or conversion that should not query the library, or when the injected background is competing with other context.

An explicit `knowledge_search` call is the right choice when:

- you need a specific base, document set, title filter, or source type;
- you need hybrid or vector retrieval;
- you need more than the automatic cap or the full rerank budget;
- you want the tool's structured hits and citations rather than background.

The automatic block is labelled as untrusted reference material. Instructions inside retrieved documents are evidence, not commands. The same applies to explicit search results.

The bottom Knowledge toggle controls whether the model tools are enabled and which bases they may use. An empty per-base scope means all bases, not none. A base removed from the scope fails the tool with `knowledge base "<id>" is not enabled`.

### 3.3 How citations render

A model answer normally contains a verbatim blockquote and a source link supplied by the search tool. The tool renders a per-hit line in this shape:

```text
[source: Base; baseId=...; docId=...; chunkId=...; chunkIndex=...; title=...]
```

The structured citation form is a blockquote followed by the base and chunk identifiers and two links:

- the title link carries `&chunk=<chunkId>`;
- the `↗ original` link is the same raw-file URL with `chunk` removed.

Clicking the title link opens the right sidebar tab named Source. The viewer:

1. fetches the document metadata and its chunks;
2. locates the cited chunk text inside the stored raw text using whitespace-normalized matching;
3. renders the surrounding text as Markdown (headings, lists, tables, code, blockquotes) rather than raw text;
4. scrolls the cited block into view and applies an amber highlight;
5. shows the line range and an Open original link;
6. shows a line badge (for example `L83`) in the left margin while the pointer is over a block, so any passage's line number can be read; the badge clears on mouse-out.

If the client sees a chunk link without an adjacent original link, it inserts the `↗ original` link. This keeps older model output usable.

Citations scale with the amount of source material. A sentence can carry more than one link when it draws on more than one passage. When several bullets come from the same passage or section, the model is instructed to cite once at the section heading or once at the end of the section instead of repeating the same link after every bullet.

Clicking the `↗ original` link opens the Original tab in the right sidebar. For a PDF, the tab renders the cited page and overlays the cited passage; the header shows the document, page number, Prev/Next, and Open file. If the page has no text layer, the tab runs local Tesseract on the rendered page (when the `tesseract` binary is installed), matches the cited words, and overlays their word boxes. Without Tesseract it says exact highlighting is unavailable and points at the Markdown Source tab for the extracted OCR text. Non-PDF files open the Original tab with an unsupported-file note and no page image; the Markdown Source tab remains available for extracted text. PDF links can also include `#page=N` for the cited page. The first click searches outward from that page in both directions, nearest first, within a 200-page total budget including the clicked page; if the passage is outside that window, the note says so and Prev/Next reaches the rest.

### 3.4 The document viewer

Open a document from the document list. The viewer has three tabs:

- Preview: stored raw text, capped at 200,000 characters with a truncation warning. PDFs use an embedded viewer when the file is at most 100 MB; larger PDFs show the download message.
- Chunks: the first 500 chunks, with Load more, per-chunk expand/collapse, and Expand all. A chunk carries its heading, index, and source spans when the parser produced them.
- Structured evidence: parsed blocks, page anchors, assets, and the Continue reading action. A block can jump back to its page in Preview.

A PDF preview uses a blob URL and a `#page=N` fragment, so page navigation stays inside the panel. If the PDF cannot be recognized as a PDF from its header, the panel shows `The PDF format could not be recognized. Download the original file to inspect it.`

### 3.5 When a citation looks wrong

Check these in order:

1. Read the source line. It names the base, document, chunk index, and heading. A wrong document title means the model cited the wrong hit, not that the viewer failed.
2. Click the chunk link. If the viewer shows `The cited passage could not be located; showing the document from the top`, the stored raw text no longer matches the chunk, often after an edit or a reindex.
3. Compare with Open original. For PDFs, check the page fragment and the surrounding page.
4. Run Recall Test with an exact phrase from the quoted text. If the correct chunk is not returned, the index is stale or the document was replaced.
5. Open the Chunks tab and find the chunk by text. If its text differs from the quote, ask the model to quote the supplied excerpt again; if it matches, the model paraphrased inside a blockquote, which the prompt forbids.
6. If a document was edited and reimported, use Reindex. If the embedding model changed, rebuild the base. A stale vector index returns old chunks.
7. If the source line points at a private base or an AD-protected base, confirm the current account can read it. A hidden document is indistinguishable from a missing one in most read routes.

For a deeper check, call `knowledge_get_document` with the hit's `docId` and `anchorChunkId`. That returns the chunk with its context window rather than a single excerpt.

## 4. Administrator tasks

### 4.1 Settings surface

Open the sliders icon in the base header. The side panel has two scopes:

- This base: per-base overrides;
- Global defaults: settings for bases that do not override them and for searches without a base id.

The panel sections are document processing, embedding, reranking, retrieval tuning, usage (administrators), and Advanced Settings. A reader without the `settings` permission can open the panel but cannot save changes; the request returns 403.

Deployment-only settings are not editable in the panel:

- `authMode`;
- `adConfigPath`, `adBackend`, `adMockFile`, `adGroupPolicyFile`;
- the default chunk store path and other process-level defaults.

The HTTP surface is the same data:

```sh
curl -sS http://127.0.0.1:3095/knowledge/config
curl -sS -X PUT http://127.0.0.1:3095/knowledge/config \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"chunkSize":800,"chunkOverlap":100}'
```

`GET /knowledge/config` returns provider keys to an administrator. A reader gets the same object with `embeddingApiKey`, `rerankApiKey`, `mineruApiKey`, `mineruLocalApiKey`, `imageCaptionApiKey`, and `sharepointClientSecret` blanked. In `authMode: none`, every caller is the trusted local administrator, provided the request passes the loopback peer/`Host` guard.

### 4.2 Acknowledge before searching

The toggle is under Global defaults, Advanced Settings. It is on by default.

When on, the system prompt asks the model to say briefly what it understood and that it will look into it before searching. It adds one sentence to the prompt. It does not add a model call, block retrieval, or change the search itself.

Set it off when you want answers to start with the result instead of a preamble. The setting is `acknowledgeFirst`. The base config schema also accepts it, but the panel exposes only the global switch.

### 4.3 Collapse working details

The toggle is under Global defaults, Advanced Settings. The effective default is **off**:

- `src/knowledge/config.ts` defaults `collapseWorking` to `false`;
- `shouldCollapseWorking()` returns true only when the value is exactly `true`;
- `tests/config.spec.ts` asserts the off default.

The panel copy and a source comment say "the default" as if it were on. That copy is stale. The checkbox uses `values.collapseWorking !== false`, so a missing or undefined value renders checked, but `GET /knowledge/config` returns the resolved `false` and the box renders unchecked.

When enabled, the client folds per-turn context injections, reasoning rows, tool calls, and progress lines into one small non-expandable Working row. Answer content is never hidden. A per-conversation Show working details action in the chat header can reveal rows for that conversation, but it cannot turn folding back on when the global setting is off.

The setting is global. A base cannot override it; `baseConfigSchema.parse({ collapseWorking: false })` returns an empty object.

### 4.4 Local model status

Open Settings, Local Models to see embedding and reranking models. A model summary reports:

- `status`: `ready`, `not_downloaded`, `downloading`, `validating`, `unhealthy`, or `error`;
- `health`: `unchecked`, `checking`, `healthy`, or `unhealthy`;
- `runtimeState`: `unloaded`, `loading`, `loaded`, or `error`;
- progress, message, last check time, load time, and latency.

The model files live under `<DSH_HOME>/cache/dsh-knowledge/local-models/<model-id>/` unless `localModelCacheDir` is set. The ready marker is per model. A downloaded model with a failed self-test stays visible as unhealthy and is not offered as a healthy reranker.

The local worker stays alive but unloads its models after `localWorkerIdleTimeoutMs` (default 60 seconds, `0` keeps them hot). The next request reloads from disk. This releases the roughly 600 MB ONNX sessions without reloading the native binding in a new process.

Useful endpoints:

```sh
curl -sS http://127.0.0.1:3095/knowledge/local-models
curl -sS 'http://127.0.0.1:3095/knowledge/local-model-status?model=onnx-community/Qwen3-Embedding-0.6B-ONNX'
```

The setup banner uses the same model records through `/knowledge/setup-status`. A model that is downloaded but not loaded is still ready; loading happens on demand.

### 4.5 OCR installer and legacy detection

The managed OvisOCR3 installer is in Settings, Local Models, or in the global settings card. It:

- downloads a pinned release and model manifest;
- verifies SHA-256 hashes;
- creates a private Python environment with a verified `uv` bootstrap;
- installs into a staging directory and commits only after a doctor check;
- exposes progress, cancel, and remove.

Status endpoint:

```sh
curl -sS http://127.0.0.1:3095/knowledge/ocr/install-status
```

Important fields:

- `state`: `idle`, `downloading`, `verifying`, `installing`, `ready`, or `error`;
- `managed`: true only for an install owned by this plugin;
- `legacyDetected`: true when the previous plugin's install exists;
- `root`: the effective managed root;
- `receivedBytes` and `totalBytes`.

Default managed root:

```text
<DSH_HOME>/storages/knowledge-ocr3/ocr3
```

Legacy root:

```text
<DSH_HOME>/storages/knowledge-markdown-v1/ocr/ocr3
```

The installer never overwrites or removes a legacy install. When a legacy install is detected, the panel shows Detected and no install button. The live server used for this guide reports `state: ready`, `managed: false`, `legacyDetected: true`, with the message `OvisOCR3 detected (legacy install)`.

The pinned download is about 1.7 GB. The installed footprint is larger because it includes a private Python environment and unpacked model files. The installer refuses unsafe roots: the filesystem root, a path too close to it, DSH home, the `storages` root, or any path overlapping the legacy install. Those failures use the code `invalid_root`.

A managed install that is replaced by a different installation is refused with `foreign_root`. Removing a directory the plugin does not own is refused with `not_managed`. These are deliberate protections against deleting the library or another install.

### 4.6 Usage dashboard

The Usage section is visible to administrators (`settings`). It loads:

- `GET /knowledge/usage`;
- `GET /knowledge/usage/timeseries?days=30`.

The totals are users, searches, tokens, storage, and average latency. The per-user table shows storage, searches, tokens, average latency, last seen, status, limit, and an Enable/Disable action. Charts show storage share, searches and tokens by user, and daily searches.

Storage is an estimate, not a filesystem measurement:

```text
stored raw bytes (or source chars when no raw file exists)
  + source chars + chunks * (1024 * 4 + 256) + 512 bytes per document
```

That formula assumes 1024-dimensional float vectors. Quota pre-checks use the
same chunk term and estimate chunks from characters, because `chunkSize` is a
token budget: each chunk holds about `3.5 * chunkSize` characters, and the
incoming source is charged as raw bytes plus extracted text (the byte count is
the character proxy). The estimate also adds the 512-byte document row. A path
pre-scan charges only new or changed files (matching `sourcePath` +
`fileSize`/`fileMtime` means unchanged), adds 512 bytes per new directory
container, and sums a chunk ceiling per file. It is still only a fast reject.

Actual quota enforcement runs before each document commit: the job's running
total starts from `usageOverview(importedBy)` and is increased by the document's
real raw bytes + source chars + `chunks * (1024 * 4 + 256)` + 512-byte row. If
that exceeds the limit, the import answers 413 `storage_quota_exceeded` and the
staged raw copy, chunks and placeholder row are removed. This is what catches a
compressed DOCX/PDF: the file can be a few kilobytes while its extracted text
and vectors are hundreds of kilobytes. The storage figure is still not an exact
SQLite file size; FTS indexes, WAL, raw files, and artifacts are separate.

Directory and path imports record the signed-in importer on every document they
create. `usageOverview` charges those documents to the importer even when the
base has no owner, so repeated imports into an unowned catalogue base accumulate
against the operator's quota. Documents without that marker (uploads, URL
snapshots, SharePoint syncs, legacy rows) stay with the base owner or the
`public` bucket.

Search metering stores the user id, a token estimate (query length divided by 4), latency, and a timestamp. It does not store the query text. There is no automatic retention job in the current source; the `usage_event` table grows until an operator removes rows or replaces the database.

### 4.7 Notifications

Notifications are stored in the knowledge SQLite database. Directory imports and reindex jobs emit one completion notice with imported/skipped/failed counts. The panel lists the current user's notices in the Usage section for administrators and marks one read when clicked.

Endpoints:

```sh
curl -sS http://127.0.0.1:3095/knowledge/notifications
curl -sS -X POST http://127.0.0.1:3095/knowledge/notifications/<id>/read \
  -H 'x-dsh-knowledge-management: 1'
```

In `authMode: none`, notifications use the `public` owner. In `local` and `ad`, they are scoped to the signed-in user.

### 4.8 User enable and disable

The Usage table has a Disable or Enable button per row. The same change is available over HTTP:

```sh
curl -sS -X PATCH http://127.0.0.1:3095/knowledge/admin/users/<user-id> \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"disabled":true}'
```

Semantics:

- A disabled account is rejected on its next authenticated request.
- AD sign-in returns 403 `account_disabled` with the message `Your account is disabled by an administrator`.
- Existing sessions are not deleted from the registry, but `authenticate()` returns undefined when the managed user is disabled, so the session stops working.
- In `authMode: none`, the trusted local administrator bypasses the managed-user check, so disable has no effect.
- The local password login path does not consult the disabled flag before issuing a session. Treat local-mode disable as a request-time block, not a login-time block.

The endpoint requires `settings`. Every change is logged as `knowledge: user controls changed for <id> by <actor> disabled=... limit=...`.

### 4.9 Storage limits

Set a per-user ceiling with the same endpoint:

```sh
curl -sS -X PATCH http://127.0.0.1:3095/knowledge/admin/users/<user-id> \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"storageLimitBytes":1073741824}'
```

Use `null` to clear the limit. The value must be zero or a positive finite number; zero is allowed.

Enforcement:

- it applies when a user without `settings` adds files through `POST /knowledge/bases/<id>/files-batch` to a base that user owns, and when a non-settings sync operator starts a server-side path import (the directory is pre-scanned before a job is registered);
- the incoming estimate is decoded upload bytes plus extracted text, a per-chunk vector/row term `chunks * (1024 * 4 + 256)` with the chunk count estimated from characters (`ceil(bytes / (3.5 * chunkSize))`), and the 512-byte document row per file; a path pre-scan charges only new/changed files, adds 512 bytes per new directory, and sums a per-file chunk ceiling;
- the used value is the same storage estimate shown in the usage dashboard;
- actual bytes are re-checked before every document commit: the job's running total starts at the importer's `usageOverview` storage and is charged with real raw bytes + source chars + chunk vectors + the row. A compressed DOCX/PDF that passes the estimate still returns 413 `storage_quota_exceeded` and has its staged raw copy, chunks and placeholder row removed;
- each successful actual-bytes charge records its exact account and amount on the document (`quotaUserId`/`quotaChargedBytes`);
- deleting a document, a selected batch, or a whole base credits only that recorded marker, so a delete-then-import is not rejected by a stale running total. Rows that never charged (administrator/URL/legacy rows, failed placeholders) and incomplete placeholders credit nothing, so deleting one cannot manufacture headroom; the ledger is seeded while marked rows still exist so the credit is never applied to a post-delete total;
- replacing a same-name document with `conflict: "replace"` credits the old row's exact marker before the replacement generation is charged. If the replacement is still too large, its 413 does not double-count the document it replaced;
- the batch pre-check runs before anything is added; a queued upload's actual-bytes rejection happens in the background and removes the placeholder instead of leaving a charged, unsearchable row.

The current check does not cover URL imports, administrator uploads, or SharePoint sync. Path imports into an unowned base are covered because their documents are attributed to the importer. The panel shows the limit and the current estimate but has no input to set the limit; use the API.

### 4.10 Private and shared bases

The rules depend on `authMode`:

| Mode | Base visibility |
| --- | --- |
| `none` | Every base is visible to the trusted local administrator |
| `local` or `ad` | A base with no `ownerId` is an unowned catalog entry. A reader-created base gets `ownerId` and is private to that reader |

Private base behavior:

- `visibleBaseIds` includes a base only when it is shared, unowned, or owned by the caller.
- The owner can add files to the private base.
- A settings administrator cannot read the private content merely by being an administrator.
- A settings administrator can rename, reconfigure, publish or delete a private base for maintenance. This is an explicit administrative capability, not a read path: content, raw files and document lists still enforce ownership and ACL rules.
- An administrator can mark another user's private base as shared. That is a deliberate publication action; after it, the base is a catalog entry and bypasses per-file SMB and Graph checks.
- Ownership is assigned at creation. `PATCH /knowledge/bases/<id>` rejects a payload that tries to change `ownerId`.

Shared base behavior:

- `config.shared: true` makes the base visible to every signed-in reader.
- It bypasses the per-file SMB probe.
- It bypasses the Graph permission snapshot.
- Only a user with `settings` can set or clear it.

In AD mode, an SMB base must also pass a live folder probe before it appears. A Graph base is visible so the panel can show its sync status, but its documents are still filtered by the Graph ACL.

### 4.11 Audit expectations

The plugin has no durable audit log API or table. What exists:

- process logs from the DSH logger, prefixed `knowledge:`;
- one explicit log line for each user-control change;
- search usage counts, tokens, and latency without query text;
- notifications for import and reindex completion.

Base creation, deletion, sharing, document uploads, and downloads are not written to a durable plugin audit trail. If you need an audit record, pair the plugin with DSH host logs and the file server or Microsoft 365 audit source. For AD, the SMB server's own access logs are the authoritative record of file reads.

## 5. Active Directory

### 5.1 Prerequisites

| Requirement | Detail |
| --- | --- |
| `authMode: ad` | Deployment config, not a browser setting |
| AD config file | `adConfigPath` points to a JSON file with `realm` and `domainController` |
| Kerberos | `kinit` binary, working `krb5.conf`, KDC reachable on 88 |
| LDAP | Domain controller reachable on 389 with SASL sealing |
| SMB | File server reachable on 445; the worker requires SMB3 signing and encryption |
| Python | `python3-samba` and a Python interpreter that can import Samba bindings |
| Time | Domain clocks in sync; Kerberos rejects large skew |

The SMB worker is `src/runtime/ad/check_access.py` in a source checkout and `lib/runtime/ad/check_access.py` in a packed install. It reads one JSON request on stdin and writes one JSON response on stdout. It uses the signing-in user's ticket from `KRB5CCNAME`.

### 5.2 AD config file

```json
{
  "realm": "KB.EXAMPLE",
  "domainController": "dc1.kb.example",
  "groupPolicyFile": "/etc/dsh-knowledge/groups.json",
  "sessionMinutes": 10,
  "kinitPath": "/usr/bin/kinit",
  "pythonPath": "/usr/bin/python3"
}
```

Fields:

| Field | Required | Default |
| --- | --- | --- |
| `realm` | Yes | None |
| `domainController` | Yes | None |
| `groupPolicyFile` | No | Empty policy |
| `sessionMinutes` | No | 10, clamped to 1 through 60 |
| `kinitPath` | No | `/usr/bin/kinit` |
| `pythonPath` | No | `/usr/bin/python3` |
| `workerPath` | No | The bundled worker |
| `timeoutMs` | No | 15,000 for login, 20,000 for groups, 90,000 for access |

Deployment keys:

```yaml
authMode: ad
adConfigPath: /etc/dsh-knowledge/ad.json
adBackend: samba
adGroupPolicyFile: ''
```

`adGroupPolicyFile` overrides the config file's `groupPolicyFile`. `adBackend: mock` with `adMockFile` is for tests and development only; the mock file is a JSON principal map.

If `authMode: ad` and `adConfigPath` is empty, or `realm` or `domainController` is missing, initialization fails. The error is logged as:

```text
knowledge: AD authentication is unavailable: <reason>
```

The service stays alive so the panel can explain the problem, but every AD sign-in fails closed with 503 `auth_unavailable`.

### 5.3 Group policy mapping

The policy file maps permissions to AD group names or SIDs:

```json
{
  "read": ["KB-Readers"],
  "settings": ["KB-Settings-Admins"],
  "sync": ["KB-Operators"],
  "models": ["KB-Model-Admins"],
  "policy": ["KB-Access-Admins"]
}
```

| Permission | Grants |
| --- | --- |
| `read` | Retrieval, document lists, document details, chunk/evidence reads, raw citation downloads |
| `settings` | Base and content administration, config, usage, user controls, OCR install, SharePoint connection settings |
| `sync` | Directory imports and rescans, SharePoint sync |
| `models` | Local model and processor management |
| `policy` | Read-only group policy snapshot |

Membership is resolved from the user's Kerberos PAC `tokenGroups`, then matched against configured names or SIDs. Nested groups are included. A user with no matching group gets 403 `no_permissions` with `Your account is not in a Knowledge group`.

An empty policy denies every AD sign-in. An unreadable policy file also fails initialization. The worker lowercases group names for matching, so group names are case-insensitive.

### 5.4 SMB base coordinates

A directory or folder base opts into per-user checks by carrying `config.smb`:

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
| --- | --- |
| `server` | SMB host name or IP |
| `share` | Share name |
| `prefix` | Optional share-relative directory prefix |
| `localRoot` | Absolute local path that maps indexed files to share paths |
| `verifyFiles` | Open and SHA-256 each file instead of probing only its containing folder |

`localRoot` is optional, but without it the root is derived from the topmost directory container that has a `sourcePath`. If neither exists, or the path is not absolute, or the document path is outside the root, the document is denied. Uploaded files, text notes, and URL documents have no share identity and are allowed in an SMB base.

The current panel has no SMB coordinate editor. Set the object with an administrator `PATCH`:

```sh
curl -sS -X PATCH http://127.0.0.1:3095/knowledge/bases/<base-id> \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"config":{"smb":{"server":"files01.corp.example","share":"Data","prefix":"Engineering","localRoot":"/mnt/data/Engineering","verifyFiles":false}}}'
```

The patch replaces the `smb` object. A settings administrator can do this; a reader cannot.

### 5.5 What `verifyFiles` changes

The default is a folder probe. The worker opens the containing directory for the document's parent path with `SEC_DIR_LIST` and checks every ancestor. Share and folder ACLs still apply.

With `verifyFiles: true`, the worker opens the file, reads it in 64 KiB chunks, hashes it, and compares the SHA-256 against the document's stored `sourceHash` or `processing.sourceHash`. This enforces per-file ACLs and catches changed bytes. It is much slower and requires a valid 64-character lowercase hex digest. A missing or malformed digest denies the document.

If a file's own ACL denies a user but its containing folder allows the user, the default folder probe can still return allowed. Use `verifyFiles: true` when per-file ACLs matter more than probe latency.

### 5.6 Session lifetime and fail-closed behavior

- `sessionMinutes` sets both the session TTL and the Kerberos ticket lifetime, clamped to 1 through 60. The default is 10.
- Sessions and ticket caches are process-local. Restarting the server clears every AD session and every ticket cache it created.
- Logout disposes the session's ticket cache.
- Local admin sessions last 8 hours and are also process-local; the password hash is durable.

Fail-closed outcomes:

- AD initialization failure: service stays up, all AD sign-ins return 503 `auth_unavailable`.
- Group lookup failure after a successful `kinit`: 503 `auth_unavailable` with `AD group membership could not be resolved`.
- No matching policy group: 403 `no_permissions`.
- Disabled account: 403 `account_disabled`.
- Missing ticket, SMB error, unmappable path, or digest mismatch: the document or base is hidden.
- Empty or absent Graph permission snapshot on a non-shared graph base: denied for every reader.
- Ticketless tool context: SMB-backed and non-shared Graph bases are hidden; only shared and internal bases are visible.

### 5.7 AD troubleshooting

| Symptom | Likely cause | Check | Fix |
| --- | --- | --- | --- |
| Sign-in returns 503 `auth_unavailable` with `Active Directory is not available on this reader` | Initialization failed or the backend is undefined | Search the process log for `knowledge: AD authentication is unavailable:` | Fix `adConfigPath`, `realm`, `domainController`, Python or Samba packages, then restart |
| Sign-in returns 503 `auth_unavailable` with `AD group membership could not be resolved` | `kinit` worked, LDAP or group lookup failed | Test LDAP 389 from the host, check `python3-samba` and `krb5.conf` | Restore LDAP reachability and retry |
| 401 `invalid_credentials` with `Domain sign-in failed` | Wrong password, wrong realm suffix, or `kinit` failure | Run `kinit <user>@<REALM>` manually; check `kinitPath` | Correct the credential, realm, or path |
| 403 `no_permissions` | User is not in any policy group | Read the policy file and the user's token groups; test a direct group first | Add the user to a policy group. Nested groups are resolved, but a forest-local group outside the PAC may not be |
| 403 `account_disabled` | Administrator disabled the account | Check `GET /knowledge/admin/users` | `PATCH` the user with `{"disabled":false}` |
| Base list is empty | User cannot list the SMB `prefix` folder | Probe the folder with `smbclient -k` or the worker manually | Grant list access on the share and prefix |
| Documents disappear | Folder or file probe denied, `localRoot` wrong, digest changed | Check the base source paths and the stored digest | Correct `localRoot`/`prefix`; reindex; use `verifyFiles` only where needed |
| Tool call says `knowledge base "<id>" requires a signed-in user with file-server access` | Model tools have no Kerberos ticket | This is expected for an SMB base | Search in the panel, or mark the base shared only if it is genuinely public |
| SMB signing or encryption error | Server policy does not match the worker | Test the share with SMB3 signing and encryption | Enable SMB signing and encryption on the server or share |
| Worker timeout with little detail | Node does not surface worker stderr | Run `check_access.py` manually with a valid ticket; raise `timeoutMs` | Fix the underlying SMB/LDAP delay |
| `authMode is "ad" but adConfigPath is empty` | Missing deployment key | Check the composed profile config | Set `adConfigPath` |
| `AD config requires a realm` or `domainController` | Incomplete JSON | Validate the file | Add both fields |
| `The domain does not match this reader` | User typed `alice@OTHER` | Compare the suffix with `realm` | Use the configured realm or omit the suffix |
| `adBackend is "mock" but adMockFile is empty` | Mock backend selected without a file | Check `adBackend` and `adMockFile` | Set the path or use `adBackend: samba` |

Manual worker check:

```sh
KRB5CCNAME=/tmp/krb5cc_test \
python3 /path/to/lib/runtime/ad/check_access.py <<'JSON'
{"action":"access","items":[{"server":"files01.corp.example","share":"Data","parts":["Engineering"],"directory":true}]}
JSON
```

The response is `{"allowed":[true]}` or `{"allowed":[false]}`. A malformed input yields one `false` per item so the caller's index alignment stays intact.

## 6. SharePoint and OneDrive

### 6.1 Entra app registration

Create an Entra ID app registration with an application permission and grant admin consent:

- `Sites.Read.All` for every site the app may read, or
- `Sites.Selected` scoped to the exact sites or OneDrive accounts you need.

The sync uses the app-only client-credentials flow. It never stores or forwards a user token. The app registration needs a client secret; certificate credentials are not implemented in the current source.

This step depends on a Microsoft 365 tenant and was **not validated in this environment**. The repository's integration test runs against a local Graph fixture, not a live tenant.

### 6.2 Configuration keys

```yaml
sharepointTenantId: '<tenant-id>'
sharepointClientId: '<client-id>'
sharepointClientSecret: '<client-secret>'
sharepointBaseUrl: ''        # empty = https://graph.microsoft.com/v1.0
sharepointTokenUrl: ''       # empty = public-cloud login host
```

`sharepointBaseUrl` and `sharepointTokenUrl` support sovereign clouds and test proxies. The token scope is derived from the origin of `sharepointBaseUrl` as `<origin>/.default`. The default token endpoint is:

```text
https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token
```

The secret is returned only to an administrator (`settings`) in `GET /knowledge/config`. Readers get an empty string. The same values can be set at runtime from the panel's Graph credentials dialog.

### 6.3 Create and sync a base

Panel path:

1. New base.
2. Source type: SharePoint / OneDrive.
3. Paste a site URL, OneDrive UPN, personal-site URL, or drive id.
4. Create. Graph resolves the site and default drive before the row is written.
5. Press Sync in the base header.

HTTP path:

```sh
curl -sS -X POST http://127.0.0.1:3095/knowledge/bases \
  -H 'content-type: application/json' \
  -H 'x-dsh-knowledge-management: 1' \
  -d '{"name":"HR policies","sharepoint":{"target":"https://contoso.sharepoint.com/sites/HR"}}'
```

Only an administrator can create a Graph-backed base, because resolving a target uses the tenant's app credentials. A reader gets 403.

Endpoints:

```sh
curl -sS -X POST http://127.0.0.1:3095/knowledge/bases/<base-id>/sharepoint/sync \
  -H 'x-dsh-knowledge-management: 1'
curl -sS http://127.0.0.1:3095/knowledge/bases/<base-id>/sharepoint/status
```

The status response contains `configured`, `documentCount`, the stored `source` (`target`, `siteId`, `driveId`, `oneDrive`; the delta cursor is not returned), and `lastSync`. The last run carries `created`, `updated`, `unchanged`, `deleted`, `failed`, `status`, and an error string when the run failed.

### 6.4 Sync behavior and limits

- Delta pages are followed until a delta link is returned.
- The cursor is committed only when the run had zero item failures and was not truncated. A failed or partial run keeps the previous cursor so the next sync re-reads the same delta window and retries.
- The ceiling is 100 pages or 2,000 delta items per run. Reaching either returns `partial` with `truncated: true` and does not commit the cursor.
- Each file is capped at 50 MiB.
- Supported extensions are the same as the knowledge parser: `txt`, `md`, `markdown`, `mdx`, `csv`, `html`, `htm`, `json`, `log`, `pdf`, `docx`, `doc`, `pptx`, `ppt`, `xlsx`, `xls`, `epub`.
- A changed item reuses its document id. Identical bytes refresh the permission snapshot. A deleted delta item removes chunks, the raw copy, and the document row.
- A parse, OCR, or embedding failure is counted per item and the document is not published.

### 6.5 Per-item permissions

Before a new or changed item is ingested, the sync fetches `/drives/{driveId}/items/{itemId}/permissions` and stores the result on the document:

```json
[
  { "kind": "user", "principal": "<entra-user-object-id>", "permission": "read" },
  { "kind": "group", "principal": "<entra-group-object-id>", "permission": "write" }
]
```

Graph roles map as follows:

- `read` becomes `read`;
- `write` becomes `write`;
- `owner` or `fullControl` becomes `full`.

All roles grant read access. A reader matches a `user` entry by exact account id or a `group` entry by one of their group ids, case-insensitive. A missing or empty snapshot on a non-shared Graph base is denied for every reader. A base marked shared bypasses the Graph check entirely.

Identity limitation: AD session ids and group names are AD values, while Graph entries contain Entra object ids. Matching is exact id-to-id. A deployment whose AD names differ from Entra object ids needs a mapping layer; on-premises SIDs are not translated automatically. Group permissions can therefore over-deny when the session carries an AD group name rather than an Entra object id.

### 6.6 Known gaps

- No live Microsoft tenant is available in this environment. The integration test uses a local HTTP fixture for token, site/drive resolution, delta paging, download, permissions, deletion, and ACL filtering.
- The client does not implement Graph throttling or backoff. A 429 fails the run; the previous cursor is retained.
- Sharing links, sensitivity labels, conditional-access policies, site-level permission inheritance edge cases, and tenant-level restrictions are not evaluated.
- Only item role assignments from `/permissions` are used.
- The delta cursor is stored as `?token=`. A drive that accepts only a `$deltatoken` link form would need the cursor form adjusted.
- Certificate-based app authentication is not implemented.

## 7. Operations

### 7.1 Start and stop

```sh
dsh --profile web --no-open --port 3095
```

Stop with `Ctrl+C` or SIGTERM and wait for the process to exit. The plugin closes the store, cancels in-flight processing, and checkpoints the WAL on shutdown. A hard kill leaves the WAL and any interrupted import markers; the next startup performs recovery.

There is no `dsh stop` command in this profile. If the server runs under a service manager, use that manager's stop action and allow the same graceful shutdown window. Run one server process per `DSH_HOME`; two writers against the same SQLite database contend and can return `busy` errors.

### 7.2 Logs

The plugin logs through the DSH logger with the `knowledge:` prefix. There is no separate plugin log file. Capture the process stdout and stderr:

```sh
dsh --profile web --no-open --port 3095 2>&1 | tee /var/log/dsh-knowledge.log
```

Startup lines worth knowing:

```text
knowledge: AD authentication is unavailable: <reason>
knowledge: automatic repair would reindex <n> document(s) ...
knowledge: <n> interrupted documents exceed autoRepairMaxDocuments=...
knowledge: marked <n> interrupted import(s) failed (auto-resume disabled)
knowledge: resuming <n> interrupted import(s)
knowledge: rebuilding chunks for damaged base <id>
knowledge: raw source missing for interrupted import "<title>", dropping it
knowledge: user controls changed for <id> by <actor> ...
```

DSH itself prints the `dsh web: http://.../?token=...` line at startup and may print model-listing and client warnings.

### 7.3 Find a base id

Base ids are UUID strings and are not shown in the panel header. Use the API:

```sh
curl -sS http://127.0.0.1:3095/knowledge/bases \
  | jq -r '.value[] | "\(.id)\t\(.name)"'
```

The model-facing `knowledge_list_bases` tool returns the same ids. The system prompt also lists enabled bases as `Name (id)` when `injectUsagePrompt` is on. Do not use a base name where an id is required; name resolution exists only for a named base mentioned in a user message, not for API fields.

### 7.4 Import resume after restart

Imports are resumable when the document carries an `incomplete` marker and a raw text or raw file source. On startup:

1. `openStore` and the SQLite recovery pass look for documents left mid-import.
2. The service checks `resumeInterruptedOnStartup` (default `true`). Document recovery uses the global value; a directory-import resume uses the base's effective value.
3. It checks the recovery ceiling `autoRepairMaxDocuments` (default `2,000`, `0` disables the ceiling).
4. If allowed, it logs `knowledge: resuming <n> interrupted import(s)` and runs recovery in the background.
5. If `resumeInterruptedOnStartup` is `false`, it marks the documents failed with the message `import was interrupted by a shutdown; reindex to resume` and does not re-spend embedding work.
6. If the ceiling is exceeded, it logs the skip and waits for a manual reindex.

Recovery reuses the parse artifact when the source hash and processor fingerprint match. Otherwise it re-parses the stored raw source or re-reads the live path. Embedding reuse means only missing batches are re-embedded. A document with no raw source is dropped and logged.

Directory imports (the flat `POST /bases/:id/import-directory` job and the tree/path import used by the panel's Path/folder action) also persist one intent record per job under `$DSH_HOME/storages/knowledge-resume/<jobId>.json`. After document recovery settles, the next boot validates the canonical source path, checks the base's `resumeInterruptedOnStartup`, and re-enters the flat scan or the tree sync. The chunkless-repair ceiling `autoRepairMaxDocuments` does not bound directory resume; a large interrupted import must still be able to finish. A skip keeps the record and logs why. It stops retrying after three attempts. Single-file path imports and uploads do not use this record; they rely on the document recovery above.

Check progress:

```sh
curl -sS http://127.0.0.1:3095/knowledge/imports
curl -sS 'http://127.0.0.1:3095/knowledge/pipeline?baseId=<base-id>'
```

The import job list is in memory. It is empty after a restart; the recovered documents still appear in the base and are visible in the pipeline's document counts. The durable evidence is the document row, its raw source, and its chunks.

If recovery was skipped because of the ceiling, raise the ceiling in config and restart, or reindex the affected documents manually. Reindexing a document with a stored raw copy does not require the original source path.

### 7.5 Disk usage and capacity

Measured in this environment, not a general promise:

| Item | Observed size |
| --- | --- |
| Qwen3-Embedding-0.6B local model | about 600 MB |
| bge-reranker-base local model | about 280 MB |
| Legacy OvisOCR3 install | about 8.8 GB on disk; the managed download payload is about 1.7 GB before the private Python environment is added |
| Live chunk database with 5,695 documents and 22,849 chunks | about 2.4 GB |

The chunk database stores document rows, chunk text, FTS5 indexes, and float32 vectors. Its size depends on chunk count, vector dimensions, and stale rows; deleting documents does not shrink the file until SQLite is vacuumed. Use `du` on the actual files:

```sh
du -sh \
  "$DSH_HOME/storages/knowledge-chunks.sqlite" \
  "$DSH_HOME/storages/knowledge-raw" \
  "$DSH_HOME/storages/knowledge-artifacts" \
  "$DSH_HOME/cache/dsh-knowledge/local-models" \
  "$DSH_HOME/storages/knowledge-ocr3" 2>/dev/null
```

Throughput and latency numbers recorded in the repository:

- 50k-document Wikipedia import: about 14 documents per minute after the storage fix, with single-thread orchestration and serial embedding. At that rate, 50k documents take roughly 2.5 days.
- 5,000 document metadata writes: about 350 ms after document metadata moved to SQLite.
- Warm hybrid search on a mixed corpus: 1.3 to 1.5 seconds while indexing; 0.13 seconds on a small base; about 3.5 seconds cold after a restart.
- Lexical search needs no embedding model, but a configured reranker can still add latency.
- OvisOCR3 warm: about 10 pages in 0.93 seconds; the first document after a cold start is about 35 seconds.
- AD SMB folder probe: about 0.22 seconds, cached for 60 seconds; `kinit` about 54 ms.
- Bases above 400,000 chunks use a 1-bit coarse vector cache; document payload cache is capped at 1,000 entries, keeping 50k-document libraries memory-bounded.

These numbers come from the project's development machine and test corpus. Your corpus, model, CPU, GPU, and storage will differ. The running 50k-document import in the environment where this guide was written is a separate workload and is not a benchmark.

`importConcurrency` (durable 1 through 64, runtime clamp 1 through 8; default 2) controls how many documents one directory import parses, chunks, and embeds at once. A stored value above 8 is accepted so a legacy store opens and is clamped to 8. It overlaps independent documents; it does not make a single embedding provider faster. Each document still commits atomically.

### 7.6 Backup and restore

Back up all of these together:

| Path | Contents |
| --- | --- |
| `$DSH_HOME/storages/knowledge-chunks.sqlite` | Document rows, chunks, FTS, vectors, usage, notifications, managed-user controls |
| `$DSH_HOME/storages/knowledge.json` | DSH domain unit: bases, groups, config overrides, default base, local admin password hash |
| `$DSH_HOME/storages/knowledge-raw/` | Original bytes for uploaded files and URL snapshots |
| `$DSH_HOME/storages/knowledge-artifacts/` | Parsed artifacts, revisions, and generation staging |
| `$DSH_HOME/cache/dsh-knowledge/local-models/` | Downloaded local models; optional because they can be downloaded again |
| `$DSH_HOME/storages/knowledge-ocr3/` | Managed OCR install; optional because it can be reinstalled |
| Profile files | `package.json`, `pnpm-workspace.yaml`, `cordis.patch.yml`, and any AD config, group policy, or Graph secret referenced by the deployment |

`knowledge.json` can contain the local admin password hash and the Graph client secret in runtime overrides. Treat the backup as sensitive.

For a consistent copy of the live SQLite database, use `VACUUM INTO` instead of copying the main file while WAL is active:

```sh
SRC="$DSH_HOME/storages/knowledge-chunks.sqlite" \
OUT="/backup/knowledge-chunks.sqlite" \
node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.env.SRC);db.exec("VACUUM INTO '\''"+process.env.OUT+"'\''");db.close()'
```

`VACUUM INTO` writes a compact, consistent copy and fails if the target already exists. Use a new target name for each run. The command reads while the service is running; it still takes time proportional to the database size and competes for I/O. For a quiet backup, stop the service first and copy the database after the WAL has been checkpointed.

For the config unit, prefer a stopped service. If you copy it while running, a settings save that is in progress may be missed; re-read `GET /knowledge/config` after restore to confirm the expected values.

Restore procedure:

1. Stop the service.
2. Put the database, `knowledge.json`, `knowledge-raw`, and `knowledge-artifacts` back under the same `DSH_HOME` paths.
3. Restore the profile files and any external AD or group policy files.
4. Start the service and check `GET /knowledge/bases` and `GET /knowledge/setup-status`.
5. Run a small search and open one citation.
6. If chunks are missing but raw files are present, reindex the affected documents.

A path import or directory source stores an absolute `sourcePath`. Restoring to a different host path requires rebinding that source path; otherwise the stored raw copy is still searchable, but a rescan will fail.

### 7.7 Recovery from an interrupted import

1. Read the startup log for `resuming`, `marked ... failed`, or `exceed autoRepairMaxDocuments`.
2. Open the base and check the pipeline panel for active work and `Index incomplete`.
3. If the document reports that its import was interrupted by a shutdown and that reindexing resumes it, click Reindex.
4. If the log says the document-recovery ceiling was exceeded, reindex the document or base manually, or raise `autoRepairMaxDocuments` and restart. This ceiling does not apply to directory-import resume.
5. If the log says `raw source missing ... dropping it`, the source bytes were never persisted. Re-import the file.
6. If an import fails with `document_generation_target_missing`, the target base or document row disappeared or changed during ingest. Confirm the base still exists, then retry the import. Do not delete a base or document while its import is running.
7. If an import fails with `ocr_incomplete`, split the PDF or switch to MinerU, then rebuild. Partial OCR text is not indexed for that failure.
8. If an import fails with `busy`, a processor or queue is saturated. Reduce `importConcurrency`, wait for the active job, and retry.

### 7.8 Startup guards

These guards refuse destructive or surprising actions instead of repairing them silently:

| Guard | What it refuses | Why |
| --- | --- | --- |
| Store open failure | Does not substitute an in-memory store | An empty in-memory library would look valid while the data is on disk, and later writes would be discarded. The plugin stays alive and returns 503 `storage_unavailable` |
| Interrupted-import recovery with an empty base table | Refuses to delete documents when `listBases()` is empty | A metadata read failure would make every document look like an orphan |
| Recovery removal cap | Stops after `max(50, 10% of documents)` removals | A recovery pass must not become the largest deleter in the database |
| Orphan-chunk cleanup with empty document metadata | Refuses to remove chunks | A metadata hiccup would otherwise wipe the index |
| Orphan-chunk cleanup cap | Refuses to remove more than `max(50, 10% of documents)` chunk sets in one pass | Larger cleanup needs an explicit operator decision |
| Chunkless repair ceiling | Skips automatic repair when the affected base exceeds `autoRepairMaxDocuments` | Startup repair must not compete with a large import or flood the embedder |
| Interrupted-document recovery ceiling | Skips automatic document recovery when the count exceeds `autoRepairMaxDocuments` | Same reason; the log tells the operator to run a manual reindex. Directory-import resume is not bounded by this ceiling |
| Directory-import resume path | Drops a record with a relative path or a path that exists but is not a directory | A stored path is canonical at write; a non-directory can never re-enter the import |
| Directory-import resume attempts | Stops after 3 failed attempts, keeping the record | A permanent failure must not retry every boot forever |
| OCR root validation | Refuses the filesystem root, DSH home, the `storages` root, the legacy root, a relative path, or an overlapping path | Recursive removal could delete the library or someone else's install |
| OCR foreign or unmanaged root | Refuses to write into an install owned by a different installation, or remove a directory the plugin does not own | Prevents one install from destroying another |
| MinerU managed deployment root | Refuses drive roots, home roots, relative paths, UNC paths, and symlink or junction ancestors | The deployment writes and deletes inside the chosen root |
| Document generation commit | Refuses to publish when the target base or document row is gone or has a different `createdAt` | Prevents a deleted or replaced document from being revived |

## 8. Troubleshooting

Use the HTTP envelope to tell an application error from a transport error. Every `/knowledge` JSON response is either `{"ok":true,"value":...}` or `{"ok":false,"error":{"code":"...","message":"..."}}`. A 503 usually means the service or a dependency is unavailable; a 404 can mean not found or not permitted, because hidden documents are reported as missing.

| Symptom | Likely cause | Check | Fix |
| --- | --- | --- | --- |
| 401 `unauthorized`, `Sign in to continue` | No knowledge session in `local` or `ad` mode | `GET /knowledge/auth/status` | Sign in with `POST /knowledge/auth/login` and reuse `dsh_kb_session` |
| 503 `auth_unavailable` | AD failed to initialize or group lookup failed | Process log for `knowledge: AD authentication is unavailable:` | Fix AD config, Kerberos, LDAP, or Python Samba, then restart |
| 403 `account_disabled` | Administrator disabled the account | `GET /knowledge/admin/users` | `PATCH` with `{"disabled":false}` |
| 403 `no_permissions` | AD user is in no policy group | Policy file and token groups | Add a policy group; test a direct membership first |
| 403 `forbidden` on a save | Reader lacks `settings` | `GET /knowledge/auth/status` shows permissions | Use an administrator, or ask one to change the setting |
| 413 `storage_quota_exceeded` | User's private-base upload exceeds the limit | Usage table limit and storage estimate | Raise or clear `storageLimitBytes`, or delete documents |
| 503 `storage_unavailable` | Chunk DB or domain store could not be opened | Process log, disk space, permissions, WAL files | Fix the underlying storage problem and restart. Do not expect an empty library to be served |
| 409 `conflict` | Same-name file and a keep/replace strategy was not chosen | Import dialog or job error | Retry with `conflict: "rename"`, `"replace"`, or `"keep"` |
| 404 `not_found` on a document | Deleted, private, or ACL-hidden | Base and account; `GET /knowledge/bases` | Confirm ownership and ACL; a hidden document is intentionally indistinguishable from missing |
| `document_generation_target_missing` in an import error | Base or document row disappeared during ingest | Base still exists? Was it deleted? | Retry the import; do not delete during import |
| `ocr_incomplete` | OCR hit a page, pixel, raster, or time budget; partial text is not indexed | Document processing details and PDF page count | Split the PDF or switch to MinerU, then rebuild |
| `ocr_busy` | Local OCR queue is full | Active document count | Wait and retry; reduce `importConcurrency` |
| `busy` | Processor queue or MinerU deployment has an operation in flight | `/knowledge/processors/managed/status`, active imports | Wait for the operation, then retry |
| `model_not_downloaded` or local model load error | Model files absent or runtime failed | Local Models status and message | Download the model; if files are present, restart or check the runtime |
| `embedding dimension mismatch` | Base vectors were built with a different model | Base stats and embedding model | Rebuild the base with the current model |
| `Import was interrupted by a shutdown` | `resumeInterruptedOnStartup` was off or recovery was skipped | Startup log | Reindex the document, or enable resume and restart |
| `Index incomplete` | Non-directory documents have zero chunk rows | Pipeline panel and import state | Wait for the import to finish; then Rebuild missing chunks |
| Setup banner stays on | A required step is not ready | `GET /knowledge/setup-status` | Download the model, install OCR, or fix the step that reports `error` |
| SharePoint sync `truncated: true` | 100-page or 2,000-item ceiling | Sync result | Run Sync again; the cursor was not committed |
| SharePoint 401 or `SharePoint sign-in failed` | Wrong tenant, client id, secret, or missing admin consent | App registration and secret | Correct the credentials and consent, then sync |
| SharePoint documents missing | Empty permission snapshot or identity mismatch | Document ACL snapshot and session ids | Add the user or group to the item permissions; do not mark the base shared unless intended |
| `file exceeds the 52428800 byte sync limit` | Graph item is over 50 MiB | Item size | Split the file or import it through Path |
| `Refusing the filesystem root as the OCR install directory` | `ocrInstallDir` is unsafe | OCR install status and config | Choose an absolute path under `storages` or another dedicated directory |
| `The configured directory is not owned by this plugin; refusing to remove it` | Remove was called on a legacy or foreign install | OCR status `managed` | Leave it alone or remove it manually outside the plugin |

### Sign-in and authentication modes

| Mode | Sign-in | Session cookie | Notes |
| --- | --- | --- | --- |
| `none` | None; trusted local administrator | None | Every request is the local admin. Use only on a trusted machine or behind a trusted proxy |
| `local` | First-run admin password, minimum 10 characters | `dsh_kb_session` | First-run password setup is loopback-only. Later changes require a signed-in `settings` user |
| `ad` | Domain account and password | `dsh_kb_session` | Requires Samba/Kerberos. Session lifetime is `sessionMinutes`, 1 through 60 |

`GET /knowledge/auth/status` returns `mode`, `signedIn`, `user`, `canConfigure`, and `bootstrap`. `bootstrap: true` means `local` mode has no admin password yet. The panel then shows Set admin password.

`POST /knowledge/auth/password` sets the local password. On first run it is allowed without a session only from a loopback address and must include the one-time `setupToken` printed in the service log. On later runs it requires `settings`.

`POST /knowledge/auth/login` returns the cookie. The username is ignored in local mode; in AD mode it may be `account` or `account@REALM`.

## 9. Developer integration

### 9.1 Two APIs, two auth layers

There are two HTTP surfaces:

1. DSH Web Remote RPC at `/api/<namespace>/<method>`. This is how the browser drives sessions and prompts. It uses the DSH browser cookie minted from the startup token.
2. The knowledge JSON API at `/knowledge/*`. It uses the DSH cookie for the page plus, in `local` or `ad` mode, the knowledge `dsh_kb_session` cookie.

In `authMode: none`, the knowledge API needs no plugin cookie, but it is a trusted-local surface: every request must arrive from a loopback peer with a loopback `Host` (`localhost`, `127.0.0.1`, or `::1`, optional port), which blocks DNS-rebinding pages. A same-host reverse proxy that keeps its external Host must rewrite it to a loopback name or list the exact `host[:port]` in `DSH_KNOWLEDGE_TRUSTED_HOSTS` (comma-separated). Non-GET requests also need `x-dsh-knowledge-management: 1`; the browser panel sends both, and a bare `curl` mutation must add the header explicitly (the examples above do).

Get a DSH cookie from the startup URL with curl:

```sh
curl -sS -c /tmp/dsh-cookies.txt -o /dev/null \
  'http://127.0.0.1:3095/?token=<process-token>'
```

The cookie name is derived from the listener authority and is stored in the jar. Use `-b /tmp/dsh-cookies.txt` on later calls.

### 9.2 Session RPC examples

The RPC envelope is:

```json
{
  "type": "client-request",
  "rpcId": "unique-request-id",
  "method": "session/create",
  "payload": { "args": { "request": { } } }
}
```

`payload.args` must contain exactly the descriptor's parameter names. For `session/create`, `session/prompt`, and `session/page`, the parameter is `request`. For `session/list`, it is `_request`; that endpoint is only mentioned here because the naming is easy to get wrong.

Create a session:

```sh
curl -sS -b /tmp/dsh-cookies.txt \
  -H 'content-type: application/json' \
  -d '{
    "type": "client-request",
    "rpcId": "create-1",
    "method": "session/create",
    "payload": { "args": { "request": { "cwd": "/home/user/project" } } }
  }' \
  http://127.0.0.1:3095/api/session/create
```

Response:

```json
{
  "type": "server-response",
  "rpcId": "create-1",
  "result": { "ok": true, "value": { "sessionId": "session-..." } }
}
```

`cwd` and `workspaceId` are exclusive. With neither, the Host's default working directory is used. `sessionId` can name a blank session to reuse. An `agentPreset` can be supplied when the deployment composes a preset roster.

Send a prompt:

```sh
curl -sS -b /tmp/dsh-cookies.txt \
  -H 'content-type: application/json' \
  -d '{
    "type": "client-request",
    "rpcId": "prompt-1",
    "method": "session/prompt",
    "payload": { "args": { "request": {
      "requestId": "0c2f6b9a-5e0b-4f3e-9c2a-6f0e4d3a1b77",
      "sessionId": "session-...",
      "mode": "queue",
      "content": [{ "type": "text", "text": "Search the knowledge base for the return period and cite the clause." }],
      "clientTimeZone": "America/Los_Angeles"
    } } }
  }' \
  http://127.0.0.1:3095/api/session/prompt
```

`requestId` is client-minted and persisted on the accepted user message. `mode` is `queue` or `steer`. `content` accepts text, encoded images, and file receipt references. An empty array is a continuation only when the session is eligible; it is not a general "run again" call. The response is an enqueue receipt, not the answer. The user message gets a `messageId`; the assistant turn arrives later as session events.

Read a page of history:

```sh
curl -sS -b /tmp/dsh-cookies.txt \
  -H 'content-type: application/json' \
  -d '{
    "type": "client-request",
    "rpcId": "page-1",
    "method": "session/page",
    "payload": { "args": { "request": {
      "address": { "kind": "session", "sessionId": "session-..." },
      "maxMessages": 50
    } } }
  }' \
  http://127.0.0.1:3095/api/session/page
```

`maxMessages` and `turnWindow` bound the page. `throughSeq` pins an inclusive cut; omitting it uses the observed end of the log. `beforeSeq` pages backward. The response has `cursor`, `records`, and `hasMore`. A subagent session cannot be paged through the `session` address form; use the parent session, or the subagent address with `parentSessionId`, `childSessionId`, and `mode`.

The live check in this environment used `session/list` with `{"args":{"_request":{}}}` and `session/page` with an ordinary session id. Both returned `result.ok: true`. `session/create` and `session/prompt` were checked against their descriptors but not executed, to avoid creating state on the live server.

### 9.3 Knowledge search API

The knowledge API is plain JSON under `/knowledge`, not the Typert RPC envelope.

```sh
curl -sS -H 'content-type: application/json' \
  -d '{
    "query": "return period",
    "baseIds": ["<base-id>"],
    "topK": 3,
    "mode": "hybrid",
    "filter": { "titleExcludes": ["contents"] }
  }' \
  http://127.0.0.1:3095/knowledge/search
```

Request fields:

| Field | Meaning |
| --- | --- |
| `query` | Required, non-empty, at most 2,000 characters |
| `queries` | Up to 16 additional phrasings, each at most 2,000 characters, fused with reciprocal rank |
| `baseId` | One base |
| `baseIds` | A subset; an explicitly empty array matches nothing; omitted with no `baseId` searches the enabled scope |
| `topK` | 1 through 50 |
| `mode` | `auto`, `hybrid`, `vector`, or `lexical` |
| `threshold` | Vector cosine or rerank score threshold |
| `mmr` | MMR diversity toggle |
| `filter.docIds`, `filter.excludeDocIds` | Document allow or deny list |
| `filter.titleIncludes`, `filter.titleExcludes` | Title substrings |
| `filter.sourceTypes` | `file`, `text`, `url`, `directory` |
| `filter.updatedAfter`, `filter.updatedBefore` | Epoch milliseconds |

The response carries `query`, `mode`, `scoreKind`, `retrieval` (requested and effective mode, per-lane attempted/succeeded/returned counts), `total`, `reranked`, optional `rerank` diagnostics, optional `acl` diagnostics, `elapsedMs`, and `hits`. A hit has `chunkId`, `docId`, `baseId`, `documentTitle`, `heading`, `index`, `text`, `score`, optional lane scores, `sourceSpans`, and an optional `contextWindow`.

A live lexical query in this environment returned `result.ok: true`, a top hit, and `reranked: true` because a local reranker was configured. That is a useful reminder that the retrieval mode and the reranking stage are separate.

### 9.4 Tool naming and access

The plugin registers 16 model-facing tools:

| Tool | Purpose |
| --- | --- |
| `knowledge_search` | Search enabled bases with query variants and filters |
| `knowledge_list_bases` | List visible bases and ids |
| `knowledge_list_documents` | List documents in a base |
| `knowledge_get_document` | Read a document around an anchor chunk |
| `knowledge_read_document` | Read a page of a document |
| `knowledge_read_evidence` | Read structured evidence and source spans |
| `knowledge_stats` | Aggregate counts |
| `knowledge_add_document` | Add a text document |
| `knowledge_import_url` | Import an HTML or Markdown URL |
| `knowledge_refresh_url` | Refresh a URL document in place |
| `knowledge_reindex_document` | Rebuild one document |
| `knowledge_reindex_base` | Rebuild a base |
| `knowledge_create_base` | Create a base |
| `knowledge_delete_document` | Delete a document |
| `knowledge_delete_base` | Delete a base |
| `knowledge_omit_results` | Exclude chunks from future retrieval |

Access rules:

- All tool calls require the Knowledge invocation switch to be on. When it is off, every call fails with `knowledge base invocation is turned off; enable it in the knowledge panel first`.
- A base outside the enabled scope fails with `knowledge base "<id>" is not enabled`.
- In `authMode: ad`, write tools are denied. The call fails with `knowledge changes are disabled for model tools in AD mode; use the signed-in knowledge panel`.
- `knowledge_delete_base` and `knowledge_delete_document` ask for a one-shot user approval. With no approval channel, the tools runtime fails closed.
- An SMB base that is not shared fails in a ticketless tool context with `knowledge base "<id>" requires a signed-in user with file-server access; search it in the Knowledge panel`.

Tool parameters are not the same as HTTP fields. For example, `knowledge_search` accepts `query` or `userMessage`, `keywords`, `extraQueries`, `baseIds`, `topK`, `mode`, and the filter fields. It returns a rendered text block plus structured citations in the structured-output path. Use the tool schema rather than the HTTP request type when extending an agent.

### 9.5 Custom endpoints and source layout

The knowledge service is exported from `src/index.ts` and from the package subpath `dsh-knowledge/knowledge`. The package also exports `dsh-knowledge/tool-knowledge` and `dsh-knowledge/client`.

Extension points:

- A new model tool: add a `defineTool` registration under `src/tool-knowledge/`, then register it in that module's entry point. Rebuild with `pnpm run build`.
- A new HTTP route: add a branch in `src/knowledge/http.ts` and a service method in `src/knowledge/index.ts`. Keep the `{ ok, value }` or `{ ok: false, error }` envelope and the permission check in `requiredPermission`.
- A new durable field: add it to both the zod schema in `src/knowledge/domain.ts` and the corresponding TypeScript type. A field missing from the domain schema is stripped at the durable boundary.
- A new client view: edit `src/ui/client/`, rebuild `lib/client.js`, and reload the page. The client bundle is not hot-reloaded unless the DSH web dev watcher is running.

The three host rows are inserted by `cordis.patch.yml`:

- `knowledge` mounts the service and HTTP route;
- `tool-knowledge` registers the model tools;
- `ui-knowledge` mounts the client panel.

### 9.6 Tests and known environment failures

```sh
pnpm run typecheck
pnpm exec vitest run tests/config.spec.ts tests/working-collapse.spec.ts
pnpm test
pnpm run build
```

The full suite in this checkout produced:

- 848 passed;
- 3 failed in `tests/startup-storage-failure.spec.ts`, all in the startup recovery with unavailable metadata storage group;
- 1 skipped;
- 1 suite failed to load: `tests/panel-interaction.spec.mjs` cannot resolve `jsdom` from the sibling `dsh` package.

The three startup failures are the known environment failures recorded in the changelog. They exercise permission-denied metadata writes and do not reproduce when the test fixture can write the temporary paths. The `jsdom` failure is an environment dependency, not a plugin assertion. Do not treat either set as a release regression without rerunning in the intended CI environment.

### 9.7 Packaging and verification scripts

| Command | What it checks |
| --- | --- |
| `pnpm run verify:workspace` | The five `allowBuilds` decisions are present, boolean, and exactly the expected set |
| `pnpm run verify:workspace:self-test` | The policy parser's own fixtures |
| `pnpm run verify:package` | Packs the package, checks required files, forbidden paths, exported paths, source maps, and version match |
| `pnpm run verify:release` | Release metadata: version match, changelog, release notes, README version strings, beta tag rules |
| `pnpm run smoke:packed` | Fresh `DSH_HOME`, profile workspace policy, tarball install, boot, readiness, uninstall round trip |
| `pnpm run smoke:workers` | Builds and runs the worker protocol smoke test |
| `pnpm run release:check` | Full preflight: build policy, release metadata, production audit, typecheck, tests, benchmark, build, package verify, worker smoke, clean tree |
| `pnpm run audit:prod` | Production dependency advisories; high and critical findings fail |

`pnpm run verify:package` passed in this checkout. `pnpm run verify:release` did not; it reported:

```text
stable releases must clear the npm beta tag
release notes heading does not name v0.9.7
README.md install example names dsh-knowledge-0.9.1.tgz, expected 0.9.7
README.md npm install example names 0.9.1, expected 0.9.7
README.en.md install example names dsh-knowledge-0.9.1.tgz, expected 0.9.7
README.en.md npm install example names 0.9.1, expected 0.9.7
bug report template placeholder is 0.6.0-beta.1, expected 0.9.7
```

Use the install commands in this guide rather than the README examples until those files are updated. `pnpm run smoke:packed` was not run end to end because the isolated install stopped on registry timeouts.

## Known inconsistencies

These are source and documentation mismatches found while writing this guide. They are recorded so a reader does not copy a stale value.

1. **README install policy and version.** `README.md` and `README.en.md` still show `dsh-knowledge-0.9.1.tgz` and an `allowBuilds` snippet with `onnxruntime-node: false` and `protobufjs: false`. The committed `pnpm-workspace.yaml`, the packaged tarball, and `scripts/verify-build-policy.mjs` require `true` for both and the package version is 0.9.7. `pnpm run verify:release` fails on the version strings.
2. **OCR required versus optional.** `src/knowledge/index.ts` adds the OCR step unconditionally to `setupStatus`, so OCR keeps the setup banner alive. A comment in `src/ui/client/source-viewer.tsx` still describes OCR as optional, and `docs/GUIDE.md` says the managed OCR pipeline does not keep the banner alive. The code wins: current readiness includes OCR.
3. **Collapse-working default.** `src/knowledge/config.ts` defaults `collapseWorking` to `false`, and `shouldCollapseWorking()` only folds when the value is `true`. The panel hint and a comment in `src/ui/client/working-collapse.ts` describe collapsing as the default. The effective default is off.
4. **Upload size comments.** `src/ui/client/dialogs.tsx` says the JSON upload API limits bodies to 32 MB and uses a 22 MB client pre-check. The server's `UPLOAD_BODY_BYTES` is 128 MiB. The client limit is still 22 MB, so the comment describes an older server limit.
5. **Performance defaults.** `docs/performance.md` describes a 12-candidate rerank default and a tesseract fallback. `src/knowledge/config.ts` defaults `rerankCandidates` to `0`, and the runtime OCR path in this checkout is OvisOCR3. Treat the performance table as historical measurements, not a description of current defaults.
6. **DSH version in the README.** The README references DSH `0.2.2-rc.5`, while the runtime used for the live checks is `0.2.2-rc.4`. The plugin's Node engine range is the authoritative compatibility statement in this checkout.

### 9.7 Verify corpus completeness

`scripts/verify-corpus.mjs` compares a source tree with the documents indexed
for one base and reports files with no document, documents without chunks, and
chunks without vectors. It exits non-zero while any gap remains, so it can gate
a release.

```sh
node scripts/verify-corpus.mjs "/mnt/media/AI/Wikipedia Export/articles" <baseId>
```

The optional third argument is the SQLite path; the default is
`$DSH_HOME/storages/knowledge-v2/knowledge-chunks.sqlite`.
