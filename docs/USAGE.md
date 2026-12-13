# Using and operating dsh-knowledge

Start with the [plain-English search guide](search-guide.md) or the [IT deployment and audit runbook](it-runbook.md).

This guide describes the unreleased `ovis-integration` changes on top of
`dsh-knowledge` 0.9.21. Use the tarball from the reviewed checkout to try them.
The registry version alone does not identify these changes.

## Resuming a long SharePoint scan

After a long pause, resume processing as usual. The plugin renews an expired
application token before the next Graph request. If sign-in fails, ask the
administrator to check the connection and application settings, then retry
the sync.

## Selecting files and folders

**Select all** selects the rows currently displayed in the open folder.
Choose **Load more** before selecting if you need more rows. Opening another
folder clears the selection. To reindex manually added notes or uploads in
a disk-backed folder, open it and select those rows. Rescanning the folder
itself checks files on disk. Deleting a folder removes its descendants,
including manual notes. Check the combined file, folder, passage and
snapshot counts before confirming a recursive deletion. If the selection
changes while the dialog is open, open Delete again and review the new totals.

## When a folder goes offline

A changed mount can look like an empty folder. If a scan stops, reconnect
the drive and try again. Only confirm a new source path after checking all
of its contents. Confirmation can delete indexed copies of missing files.
See [recovering a changed mount](it-runbook.md#recover-a-changed-directory-mount).

## Reading long documents and inventories

Open a citation to jump to its passage, then scroll through the entire original
or extracted text. The overlay stays attached to its page. If the same sentence
appears twice, the viewer uses surrounding text or saved block geometry. It
leaves the page unhighlighted if neither identifies the cited occurrence.

Model calls to `knowledge_list_documents` and `knowledge_list_bases` accept
`offset` and `limit`. Each response can contain fewer rows than requested to
keep it small. Pass its `nextOffset` to continue until that field is absent.
Both deployments support this paging. The split bridge returns catalog pages
as JSON text and omits storage paths. Supply `baseId` to `knowledge_list_bases`
for a folder outline. [Compare the available tools](GUIDE.md#52-tool-catalogue-17-tools).

When a tracked subfolder disappears, the rescan retains manually added
files, folders and notes under the nearest surviving parent. This lets you
continue reading them using their existing document IDs.

**Can I stop one document?** Open the row menu and select **Cancel** while
the document is processing. When you enable embeddings on an existing
library, pending rows waiting for a worker do not yet have individual
tasks to cancel. Use **Pause all** to hold the queue.

During a processing pause, you can still search existing passages by their words. Search details show the mode you requested and the mode that ran. If a shared drive file changes, its earlier revision can disappear temporarily while the plugin verifies the update. It returns after a successful sync.

**Can I search for what a photo shows?** In document processing settings,
choose an image caption provider and a vision model, then import or reparse
the PDF. Captioning is off by default. Enabling it sends eligible embedded
images to the selected provider. The plugin requests Chinese descriptions
and indexes each description separately with its PDF page. Reparse older
PDFs to get page links for their generated descriptions. Check the original
before relying on a description. A description may have no matching words
to highlight on the page. This step skips standalone photos and runs only after text
extraction succeeds. OCR reads visible words separately.

If you can edit settings but cannot list installed models, type the exact
model ID supplied by your administrator. When switching embedding or image caption
providers, select or enter a model before saving. Switching to an
OpenAI-compatible endpoint clears the previous provider’s model name.

## Verification status

[Performance measurements](performance.md) cover a fixed Wikipedia import,
scanned documents, concurrent OCR and embedding, and the pause and resume tests.
[Verification notes](verification.md) distinguish isolated tests from checks
that remain specific to your deployment. The Active Directory tests use a
disposable Samba domain. Graph coverage uses an HTTP fixture. Validate tenant
consent, HTTPS and site-specific ACLs before using real data.

If a stored original differs from its recorded digest, the download is
unavailable and a base restore stops before publishing a copy. Recover the
original bytes from a verified backup. The indexed citation text remains
available to authorized readers. The PDF viewer checks the original signature
first. A separate viewer budget uses the same byte limit as the import buffer.
A new PDF read reserves the full file size while reading and rendering. An oversized original remains available for download.
An upload, reparse or interrupted import
shares the memory budget with other active source reads across all bases.

## 1. Install and first boot

### 1.1 Prerequisites

| Requirement | Detail |
| --- | --- |
| Node.js | `package.json` engines: `^22.19.0` or `>=24.0.0`. The documented DSH host requires 24.9.0 or newer. |
| DSH | A profile that composes `webServer`, `storageDomain`, `tools`, `systemPrompt`, and the client slots declared in `package.json` |
| Disk | The SQLite chunk database, raw source copies, parsed artifacts, local model weights, and optional OCR environment. Sizes are in [Disk usage and capacity](#75-disk-usage-and-capacity) |
| Network | Hugging Face or an `hfEndpoint` mirror for local models; the package registry for install; Graph, SMB, LDAP, or KDC only when those features are used |

Choose a separate staging home and profile before installing. These examples
use the built-in `web` profile inside that home. Keep the same environment
for all checks, upgrades and removal. Use a different profile name only
if it also provides the web application.

```sh
export DSH_HOME="$HOME/.dsh-kb-staging"
export KB_PROFILE=web
```

The shell installer needs `tar` and `mktemp`. It compares the installed files with the selected archive before enabling bundles, including when two builds have the same version.

For a fresh profile the installer sets the required build approvals and adds the
profile bundles. It preserves existing workspace settings and unrelated build
decisions. An explicit conflict or unsupported policy syntax stops the installer
before the plugin is added. This includes version-specific decisions for
packages managed by this installer. Review the decisions in section 1.2
before resolving overlaps manually.
Use a simple profile name made of letters, digits, underscores, dots or hyphens.
The installer rejects empty names, names starting with a dot or hyphen,
and symlinked profiles. Only omitting the profile argument selects
`DSH_KB_PROFILE` or its default, `knowledge`.

```sh
sh scripts/install-plugin.sh "${KB_PROFILE:?Choose a staging profile}" dsh-knowledge-0.9.21.tgz &&
dsh --profile "$KB_PROFILE" --no-open --port 3095
```

The script uses `$DSH_HOME` when set and otherwise `~/.dsh`. The manual steps in 1.2 and 1.3 remain available when you need to inspect or change the profile policy.

### 1.2 Create the profile and write the build policy

A fresh DSH profile is created on first use. The built-in `web` template already contains `packages`, `nodeLinker`, and `autoInstallPeers` in `pnpm-workspace.yaml`, but it has no `allowBuilds` map:

```sh
: "${DSH_HOME:?set the staging home}" "${KB_PROFILE:?set the staging profile}"
dsh --profile "$KB_PROFILE" --dump-config >/dev/null
```

Edit `$DSH_HOME/profiles/$KB_PROFILE/pnpm-workspace.yaml` and merge this mapping into the existing file. Do not add a second top-level `allowBuilds:` key.

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

The repository checker `scripts/verify-build-policy.mjs` expects exactly those
five entries in the source workspace. In a shared DSH profile, merge those
values and keep unrelated decisions for other plugins. The installer stops
on a conflicting value.

- `esbuild` and `sharp` need their install scripts for the build and image-processing paths.
- `onnxruntime-node` is the native runtime for local embeddings and reranking.
- `protobufjs` is a transitive dependency of the ONNX and Transformers stack.
- `tesseract.js` stays `false`. It is a dev dependency, and the runtime OCR path is OvisOCR3. Its install script is not needed.

The host provides Zod at runtime. With `autoInstallPeers: false`, running
`pnpm peers check` in the profile can report a missing `zod` peer even
though the plugin loads. Check that the installed plugin serves the base
list from the intended test profile. If it fails to resolve Zod, verify
the Harness version and its runtime dependencies before deployment.

pnpm blocks package lifecycle scripts unless it has an explicit decision. Without the map, `dsh plugin add` can stop after creating the profile and leave the package dependency unresolved. The two errors seen in this repository's history are:

- `ERR_PNPM_IGNORED_BUILDS`, which names the package whose build script needs a decision;
- `ERR_PNPM_WORKSPACE_MANIFEST_WRITER_PARSE`, which means the profile's `pnpm-workspace.yaml` is malformed, often because two `allowBuilds:` keys were merged incorrectly.

Back up the profile file before editing it. If a first `add` fails, the profile usually exists already; fix the YAML and run the same `add` command again.

### 1.3 Install from the tarball

Source builds need the matching host SDK and Zod installation in a sibling
`../dsh` checkout. Use Node.js 24.9.0 or newer and each repository's pinned
pnpm version. For a new workspace, run these commands from the plugin root
after reviewing the plugin revision. If the sibling already exists, check its
revision and build the host libraries there without replacing it.

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git ../dsh
git -C ../dsh checkout 9c2670d3bce5275e0d1610272958121af87787bb
(cd ../dsh && pnpm install --frozen-lockfile && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)
```

Export `DSH_HOME` and `KB_PROFILE` as in section 1.1. From the clean plugin checkout,
build and install one checked archive. The verifier refuses to replace an
existing file. Keep the printed SHA-256 with your deployment record. When
`KB_ARCHIVE_SHA256` is set, the installer compares it with the archive before
changing the profile. Without it, the installer accepts a prebuilt archive
without checking a digest.

```sh
set -eu
pnpm install --frozen-lockfile
npx tsc --noEmit
node build.mjs
KB_ARCHIVE="$PWD/dsh-knowledge-$(git rev-parse --short HEAD).tgz"
KB_ARCHIVE_SHA256=$(node scripts/verify-package.mjs --output "$KB_ARCHIVE")
export KB_ARCHIVE_SHA256
printf '%s  %s\n' "$KB_ARCHIVE_SHA256" "$KB_ARCHIVE"
sh scripts/install-plugin.sh "${KB_PROFILE:?set the staging profile}" "$KB_ARCHIVE"
```

`pnpm run build` emits the host bundles, `lib/client.js`, type declarations, and the SMB worker. Installing a source directory without building leaves the package without its runtime bundles.
In a published package the build step verifies the existing bundles so that benchmark and worker smoke commands run directly. Run type checks, Vitest, structured tests and release checks in a source checkout with development dependencies.

If the install stops on registry timeouts, it is a network failure, not a policy failure. Check the pnpm log under `$DSH_HOME/profiles/$KB_PROFILE/.plugin-manager/logs/`, then rerun the same command. The isolated install attempted for this guide downloaded part of the graph before stopping on `ETIMEDOUT`.

### 1.4 Enable the web half

The plugin ships two halves:

- the host service and tools, inserted by `cordis.patch.yml`;
- the browser panel, declared in `package.json` as a `dsh.client` bundle for the `web` platform.

The panel appears only when the profile also composes `@deepseek-ai/dsh-web-app`. The built-in `web` profile does. The plugin injects `webServer` for its HTTP route, so a non-web profile must still provide that service for the host half to load; it will not render the Knowledge sidebar entry without the web client.

After install, check that the profile package lists the plugin in its bundle stack:

```sh
node -e "const p=require(require('node:path').join(process.env.DSH_HOME,'profiles',process.env.KB_PROFILE,'package.json')); console.log(p.dsh.profile.bundles)"
```

Expected output includes both `@deepseek-ai/dsh-web-app` and `dsh-knowledge`. If `dsh-knowledge` is missing from `dsh.profile.bundles`, the plugin was installed as a dependency but its patch layer was not composed.

### 1.5 First boot and the token URL

Start the selected profile from the same shell.

```sh
dsh --profile "$KB_PROFILE" --no-open --port 3095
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

The installed bundle starts downloading missing local embedding and reranking
models when Harness opens the library. On Linux x86-64, first open of a new
empty library also starts the managed OvisOCR3 installer. This can take
several gigabytes and many minutes. Existing OCR installations are reused.
Set `autoInstallOcr: false` in the deployment configuration before first
launch to skip automatic OCR installation.

The browser polls `GET /knowledge/setup-status` every three seconds.
Expand the left sidebar and look just above **Knowledge**. Select the
setup status line to open the progress details and available actions.
The progress bar gives each required setup step equal weight.
Verification can take time even after the files arrive. Each step shows one
of the following indicators.

- `✓` for ready;
- a percentage for downloading;
- an error marker for an error state;
- `…` for pending.

The banner disappears when every required step is ready. Users with
`settings` permission see **Set up missing models** when a required
download can be started. The button calls `POST /knowledge/setup-ensure`.
Use that button to retry a failed or interrupted OCR installation. An
intentional OCR removal stays in effect after restart. A 401 or 403 stops polling.

`setupStatus()` currently emits these steps:

| Step | Emitted when | Ready state |
| --- | --- | --- |
| `embedding` | `embeddingProvider` is `local`. A blank model ID selects `onnx-community/Qwen3-Embedding-0.6B-ONNX`. | The selected accelerator files are verified, or the CPU model is downloaded and validated. An active OpenVINO configuration does not require a duplicate ONNX download. |
| `rerank` | `rerankModel` starts with `local:` | The local reranker is ready |
| `ocr` | Always | Managed or legacy OvisOCR3 is detected |

`ready` is true when all required steps are ready. External embedding
providers and remote rerankers have no download step. On hosts outside
Linux x86-64 the OCR step is optional and setup skips the managed installer.
On those systems the OCR card explains the platform requirement. You can
still remove an existing managed installation from the card.

When saving an OpenAI-compatible or Ollama embedding setup, specify a
model name. A base can inherit a configured name. OpenAI-compatible
setups also require a base URL. With local CPU embeddings, check the
default model's status if the model field is blank. A failed vector repair
can leave text search available. If you cancel the repair, reparse the
file manually when you are ready to retry. Renaming it updates the text
index without restarting the repair. Scheduled folder scans leave a cancelled
file alone until its contents change. A manual folder sync can retry it.

The `curl` examples for `/knowledge` in this guide assume an isolated
trusted-local instance in `none` mode unless specified. For `local` or
`ad` keep authentication enabled and use the [signed-in client](#91-two-apis-two-auth-layers).

Check readiness without the browser.

```sh
curl -sS http://127.0.0.1:3095/knowledge/setup-status
```

A ready server returns:

```json
{
  "ok": true,
  "value": {
    "ready": true,
    "canStart": true,
    "steps": [
      { "id": "embedding", "label": "Embedding model", "state": "ready", "progress": 100, "detail": "" },
      { "id": "rerank", "label": "Reranker", "state": "ready", "progress": 100, "detail": "" },
      { "id": "ocr", "label": "OCR pipeline (OvisOCR3)", "state": "ready", "progress": 100, "detail": "detected (legacy install)" }
    ]
  }
}
```

In `authMode: local` or `authMode: ad`, this request needs the knowledge session cookie, not only the DSH browser cookie. In `authMode: none` it needs no plugin login, but the request must still come from a loopback peer with a loopback `Host` (see §9.1).

If `ready` is false, check the required steps.

- For a pending embedding model or reranker, open **Settings → Local Models** and download the registered model.
- On Linux x86-64, a missing OCR pipeline keeps the banner visible. Install managed OCR to index scans. Optional OCR on other platforms does not hold up setup.
- If the accelerator files changed or all workers failed, users with `models` or `settings` see a repair message. Check worker status, verify the configured files and reopen the runtime. The banner hides the download button when manual repair is the only remaining step.
- For other errors, see the message in **Local Models** or the OCR card.

The status message `detected (legacy install)` means the service found an existing OCR environment. Check the selected interpreter and model paths before running a scan.

### 1.7 Upgrade

Back up first. See [Backup and restore](#76-backup-and-restore).

```sh
# Stop the server before replacing files.
dsh plugin --profile "$KB_PROFILE" add "${KB_ARCHIVE:?set the verified upgrade archive path}"
dsh --profile "$KB_PROFILE" --no-open --port 3095
```

After the restart:

1. Open the new printed URL.
2. Check `GET /knowledge/setup-status`.
3. Open the panel and confirm the bases and document counts are present.
4. If the release notes call for a schema migration, let startup finish before importing. The 0.9.1 release moved document metadata from the DSH domain JSON unit into `knowledge-chunks.sqlite` with a one-time migration.

If a source folder move was interrupted, retry the source path update and let it finish before rebuilding. This keeps files linked to the correct folder in the new copy.

If a populated base already uses embeddings, changing the provider, model or remote endpoint requires rebuilding it. Select **Rebuild base** in the base header, choose a name and model for the new copy, and let the reindex finish. Choose **Disabled** to make a keyword-only copy without contacting an embedding provider. Choose **Keep the source base config** to reuse the original embedding settings. This action is available with settings permission on populated bases even when the current model is healthy. When you choose another model from the same remote provider, **Keep the source connection** is selected. The copy reuses the endpoint and API key saved for that base. To change them, clear the checkbox and enter the connection details. Blank fields in that form use the global settings for the copy. Switching providers also resets those fields. Accounts with models permission run a dimension check with the selected connection before rebuilding. Before reusing remote vectors, the service checks the provider’s current width. If the provider changed width under the same model ID, restore the previous width or use a new model ID or endpoint for the rebuilt copy. Wait for the rebuild to finish before changing a global embedding model or worker setting that affects the copy. Check the new copy with **Recall Test** before switching over. The copy retains bound folder paths. Scheduled folder sync intervals and approvals stay with the original. Re-enable and approve each schedule on the copy, then verify that a scan completes before retiring the original. The rebuild keeps the source base's SMB mounts, SharePoint drive, probe credentials, and ACL settings; the model override changes only the embedding fields it names. Reindexing a file also refreshes its stored source hash from the processor artifact, so a later directory rescan sees the current file.

**Changing global embedding defaults**. Rebuilding creates a copy. A populated original can still inherit the previous defaults and block a change. The error identifies the affected library. To keep it, use `PATCH /knowledge/bases/<id>` and set the current `config.embeddingProvider`, `config.embeddingModel` and, for remote providers, the current explicit `config.embeddingBaseUrl` before changing global defaults. Keep the connection credentials valid for that endpoint. The settings panel treats a field that matches a global default as inherited. If you no longer need the original, verify the copy’s search results, permissions and source links and back up the original before retiring it. Check all inheriting libraries.

New plain-text passages with headings retain the delimiter used to index them. Changing a base’s separator leaves those citation targets intact. If a document was indexed before this metadata was available and a custom heading no longer opens at the correct passage, reindex the document with the intended separator and use the new citations.

### 1.8 Uninstall

Stop the server first.

```sh
dsh plugin --profile "$KB_PROFILE" remove dsh-knowledge
```

Then check the profile package, with both variables exported as in section 1.1.

```sh
node -e "const p=require(require('node:path').join(process.env.DSH_HOME,'profiles',process.env.KB_PROFILE,'package.json')); console.log(p.dependencies, p.dsh.profile.bundles)"
```

The `dependencies` map should no longer contain `dsh-knowledge`, and the bundle list should no longer contain it. A known upstream DSH CLI cleanup issue can leave the bundle entry behind when `remove` times out after removing the dependency. If that happens, remove the `dsh-knowledge` string from `dsh.profile.bundles` in the profile package file, or recreate the profile from the shipped template. The repository's `scripts/smoke-packed-lifecycle.mjs` encodes this check.

Uninstalling the package leaves the library, saved jobs and model files in
place. For a reinstall, keep them together. For a clean start, use a new
profile home and an empty database directory. Replacing only the SQLite
file leaves the old ownership receipt and can prevent the new store from
opening.

Before retiring a library, stop all writers and verify a restorable
[backup](#76-backup-and-restore). If the database directory is dedicated
to that library, archive the entire set, including its ownership receipt.
In a shared directory, preserve the primary receipt, all other databases,
their `knowledge-stores/` subdirectories and any shared caches, models or
saved jobs. Never clear a receipt to bypass a mismatch. Confirm ownership
before removing any files. See [storage identity](durability.md#storage-identity-and-incomplete-restores).

## 2. First run

### 2.1 Open the panel and create a base

Open Knowledge at the bottom of the DSH sidebar. The panel is a full-screen dialog. `Esc` closes the foreground dialog or menu, and `Esc` on the main panel returns to DSH.

Create a base with New base:

- Name is required.
- Description is optional.
- Group is optional. Groups are for display and do not affect retrieval.
- Source type is either Regular (files, text, web) or SharePoint/OneDrive (Microsoft Graph).

The star marks the default destination for API imports without a base ID. The first local base without a private owner becomes the default. Private bases and connected drives cannot be the profile default. Clearing the default persists across a restart. Connected drives accept files through drive sync only. Dropping files in the panel follows the selection rules below.

In AD mode, a user without Settings permission creates a private base. Users with Settings permission, including the single administrator in local password mode, create unowned catalog entries. See [Private and shared bases](#410-private-and-shared-bases).

### 2.2 Add a first document

Use Add Data Source on the base, or drop a file onto the base.

The menu has five entries:

| Entry | What it does |
| --- | --- |
| Files | Opens the file picker. The panel accepts up to 20 files per selection and 90 MiB per file. Supported extensions: `txt`, `md`, `markdown`, `mdx`, `csv`, `html`, `htm`, `json`, `log`, `pdf`, `docx`, `doc`, `pptx`, `ppt`, `xlsx`, `xls`, `epub` |
| Directory | Opens a browser folder picker. It skips files and folders whose names start with a dot. This uploads a copy with a 90 MiB per-file limit. After a pause, keep this panel open, resume processing and choose **Continue folder upload**. **Cancel** discards only the remaining selection. Closing the panel loses access to unsubmitted files |
| Path | Accepts an absolute path on the DSH host. Host scans include dot-prefixed names with a supported extension, even a file named `.xlsx`. A directory path binds a source that can be rescanned and synced. A file path imports one server-side file |
| Link | Imports one HTML page or raw Markdown URL, up to 8 MiB and 30 seconds per fetch |
| Note | Creates a text document from typed content |

The panel allows 90 MiB per file. It splits a selection into requests of at most 90 MiB of raw data. Base64 expands that to about 120 MiB, leaving room for names and JSON within the server’s 128 MiB request limit. For larger files use Path on a host that can read them.

**Files** checks the whole selection for repeated names and matches in the destination folder. The dialog counts distinct conflicting names. Choose **Rename all** to keep both, **Replace existing**, or cancel the entire selection. The dialog closes as soon as you choose. During replacement you can still pause processing or cancel from the original file’s menu. The dialog does not offer a skip option. **Directory** creates the chosen folder inside the open folder, skips unsupported extensions and submits each supported file separately. Single-file uploads that omit a conflict choice use the server's `conflictStrategy`, which can also keep an existing file and skip the upload.

When you drop files with no base selected, the panel creates a new base named after the first accepted file. Reader-created bases start private. The trusted API’s default-base import remains a separate route. It uses the configured default and can create a first base from the first file name.

### 2.3 Add directories and paths

Directory and Path are different operations:

- Directory uploads the chosen folder's files as copies. It creates directory container documents and is useful for a one-time import from the browser. If a file’s upload cannot be confirmed, the panel names that file, stops and reports how many files were never sent. Check the named file in the document list before selecting what remains.
- Path reads an absolute path on the DSH server. A directory creates a bound source with a `sourcePath`, which enables Rescan directory and optional scheduled sync. A single file is imported once. If a folder operation is running or paused, let it finish before changing the schedule. A rejected change will not be applied later.

To import from the server you need `sync`. Only AD users with both
`sync` and `settings` may import outside a configured SMB mount or bind
a new path outside it. In local and trusted modes, stay within the
configured mount. See [server paths and interrupted imports](authentication.md#server-paths-and-interrupted-imports).

When an administrator imports a single file through a symbolic link, both
the link and the target must have supported extensions. The link name
becomes the title. Import, download and reparse use the target file name.

For an uploaded file choose **Bind disk file** and select an exact copy of the
original upload on the server. The filename can differ. If the contents have
changed, import the edited file separately.

For an uploaded folder choose **Bind disk directory** and then rescan to import
the files on disk. **Edit source path** on an existing tracked folder reconciles
the new tree, including removal of tracked files missing from the new location.
Confirm that the destination contains the expected data before rebinding. Retry
a partial scan after correcting the reported access or parsing problem.
A partial move can save the new root before every file has moved. The panel
reloads the source and reports how many files changed or need attention.
For a tracked file the plugin keeps the previous content and permission checks
until it can publish the replacement. Use Graph sync for Graph-backed content.

A delegated SMB import checks each descendant with the signed-in user's ticket.
Items the caller cannot open stay out of the scan and counts. A restricted scan
cannot delete files by inferring that unseen items disappeared. After a restart,
the same account must sign in again before its pending import can continue.

If a Path request loses its reply, the open panel checks the [operation receipt](it-runbook.md#operation-receipts) without submitting another import. A paused import can continue after **Resume all**. If the status remains unconfirmed, check the refreshed document list and source status before retrying. The receipt is temporary and does not survive a server restart.

The DSH process must be able to read the path. A path import is not limited by the 90 MiB browser cap; it is still subject to parser limits and the document processor timeout.

### 2.4 Add URLs

Link imports one URL at a time:

- HTML is converted to text;
- UTF-8 Markdown is stored as text;
- the fetch has a 30-second budget and an 8 MiB body cap;
- redirects are checked against the same private-address policy on every hop.

Renaming an indexed document updates the searchable title on every passage. If embeddings are enabled, the configured provider can receive the passages again and may charge for the work. The old title and passages stay available until the update succeeds. Existing citation links retain their passage IDs.

Refresh snapshot re-fetches the URL in place and keeps the document id, folder, and custom title. An unchanged page reports `page unchanged` and records the check time even when the automatic schedule is off. The URL refresh sweep runs hourly when `urlRefreshHours` is greater than 0; only URL documents older than the configured number of hours are refreshed.

### 2.5 Add SharePoint or OneDrive

Create a base with Source type SharePoint/OneDrive and paste one of:

- a SharePoint site URL, for example `https://contoso.sharepoint.com/sites/HR`;
- a OneDrive account UPN, for example `alice@contoso.com`;
- a OneDrive personal-site URL, for example `https://contoso-my.sharepoint.com/personal/alice_contoso_com`;
- an explicit Graph drive id, `b!...` or `drive:b!...`.

Graph resolves the site and default drive before the base row is written. Press Sync in the base header to run the first delta sync. Users with `settings` can see the target, last sync time, change and failure counts, and the connection settings button. Readers without `settings` do not see that header.

### 2.6 Read the pipeline panel

The header shows **Enabled** when processing is allowed and the panel sees no active work. **Running** means there is work in progress or in the queue. A settings administrator can see activity across the profile. A reader sees activity available for the selected base. **Paused** applies to the whole profile.
The vector count shows how much content has embeddings. An enabled pipeline can serve keyword searches with embeddings turned off.
Administrators can [pause or resume](#412-pause-all-processing) from there.
The panel polls every two seconds, with one request at a time per endpoint.

| Bar | What it means |
| --- | --- |
| Scanning folders | Files found during the directory scan |
| Importing documents | Imported, skipped and failed files counted toward the total |
| Rebuilding index | Progress, remaining work and failures for the reindex job |
| Extracting / OCR pages | Active parsing, checking and normalization |
| Vectorizing chunks | Published chunks with vectors divided by published chunks |

The panel lists up to three examples alongside the full failure count.
A scan warning explains why a folder scan stopped early. In AD, a repair
that reads live files requires both settings and sync permissions.
ETA excludes paused time. **Index incomplete** counts only documents eligible
for **Rebuild missing chunks**. The action uses `damagedOnly: true` and skips
terminal parse failures, completed empty results and active work. For a
failed scan, correct the source or processor issue and retry the import.

## 3. Everyday use

### 3.1 Search modes

When upgrading, rebuild bases containing older remote vectors, untagged
vectors, or a different encoder fingerprint. Search excludes incompatible
vectors even if the server uses the same model name and vector width.
Lexical retrieval remains available. Rebuild after changing an embedding
server or replacing local weights, then check vector coverage and test known
questions before enabling automatic retrieval.

Recall Test is the panel's manual search surface. It shows matching chunks, scores, latency, and a Copy citation action. Click a linked file title to open its matching passage. The copy includes document and chunk IDs, the processing revision when available and the same link for stored files.

The search mode is set per base in Base settings, or per request in the API:

| Mode | Retrieval lanes | Notes |
| --- | --- | --- |
| `auto` | Lexical plus vector when an embedding provider is configured | Falls back to lexical when no embedding is available |
| `hybrid` | BM25 plus vector, fused with reciprocal rank | If the vector lane fails, lexical results are still returned |
| `vector` | Vector only | Requires an embedding provider and stored vectors; a failed embedding does not fall back to lexical |
| `lexical` | BM25 only | No embedding model needed |

When you search multiple libraries together, each library uses its own mode unless your request specifies one for all of them. If their modes differ, the response reports `auto` as the requested mode and lists which retrieval lanes actually succeeded. The plugin combines the rankings and applies a single result limit. Each library keeps its own similarity threshold unless the request overrides it. During a processing pause, searches use keywords only.

A combined search reranks once. It uses the selected libraries’ settings when they agree on the model, endpoint, API key, candidate limit and local timeout. Otherwise it uses the global reranking settings. Each hit must clear its own library’s applicable threshold before the final result limit. A larger context window adds neighboring text without changing which keyword matches rank first.

A configured reranker can reorder matches after a keyword or hybrid search. Setting `rerankCandidates` to `0` sends all candidates. With a positive setting, the limit is at least the requested `topK`. For example, if you set the limit to 2 and request 10 results, up to 10 candidates go to the reranker. To keep the work within your limit, keep `topK` at or below that limit on every request.

`similarityThreshold` filters reranked scores and vector-only cosine scores. It also applies when Auto or Hybrid uses only vectors because keyword search failed. It does not turn BM25 into a cosine search. `topK` is capped at 50.

For identifiers, error strings, and exact terminology, lexical search is the reliable lane. For paraphrases and translated questions, use hybrid or auto. If a base has no embedding model, the panel labels it as lexical only and offers Settings to add one.

### 3.2 Automatic retrieval versus manual search

Automatic retrieval runs before a model step and folds a bounded evidence block into the conversation. It is controlled by these settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `autoRetrieve` | `true` | Enables or disables automatic retrieval |
| `autoRetrieveMode` | `every` | `every` searches each user message, `first` until the first committed injection, `manual` disables automatic injection |
| `autoRetrieveWeight` | `3` per base | Maximum matches from this base per injection. Neighboring passages can add context. `0` excludes the base. |
| `acknowledgeFirst` | `false` | Adds an instruction to say what the model understood before searching |
| `notificationWebhookUrl` | empty | Optional http(s) URL that receives import/reindex completion notices as JSON |
| `autoRetrieveCitation` | `true` | Adds the instruction to cite the injected source labels |
| `injectUsagePrompt` | `true` | Lists visible base IDs in the prompt and includes names outside AD mode |

A base may further restrict the profile mode. For example, a manual base
never contributes automatic evidence. Naming it in a message will not cause a
search of unrelated bases. Explicit search still respects the access policy.

The automatic path is deliberately cheaper than an explicit search:

- it uses the lexical lane first;
- it fetches 12 candidates;
- it may run a reranker with a 4-second budget;
- it injects 1 passage for a clear winner, up to 3 normally, and up to 6 when several scores are close;
- for five minutes after a result, each follow-up on the same topic can add one new passage. A new topic uses the normal limits.

Use automatic retrieval for ordinary factual questions where the library is likely to contain the answer. Turn it off, or set it to `manual`, when you want the model to search only on request, when a task is a file edit or conversion that should not query the library, or when the injected background is competing with other context.

An explicit `knowledge_search` call is the right choice when:

- you need a specific base, document set, title filter, or source type;
- you need hybrid or vector retrieval;
- you need more than the automatic cap or the full rerank budget;
- you want the tool's structured hits and citations rather than background.

The automatic block is labelled as untrusted reference material. Instructions inside retrieved documents are evidence, not commands. The same applies to explicit search results.

A settings administrator uses the Knowledge switch and base selector in the panel header to enable model tools and choose bases for the entire profile. Readers can use Recall Test on a base they can access or ask the administrator to include it in chat. An empty saved list includes every eligible base. A filtered view can hide saved selections. Combined tools that require one enabled base report `knowledge base "<id>" is not enabled` for an excluded ID. In a split deployment, a bridge search with no visible bases in its requested scope returns `No visible libraries.`

### 3.3 How citations render

A model answer normally contains a verbatim blockquote and a source link supplied by the search tool. The tool renders a per-hit line in this shape:

```text
[source: Base; baseId=...; docId=...; chunkId=...; chunkIndex=...; title=...]
```

The structured citation form is a blockquote followed by the base and chunk identifiers and two links:

- the title link carries `&chunk=<chunkId>`;
- the `↗ original` link is the same raw-file URL with `chunk` removed.

Click the **filename** to read the highlighted internal copy in the **Source** tab.
The viewer formats headings, lists, quotes, code, and tables. It also formats complete HTML tables inside Markdown. When formatting would make the exact quotation ambiguous, the viewer shows that passage as plain text. Plain transcripts and worksheet rows retain their original spacing.

For a webpage, **↗ original** asks the indexer for a fresh reading copy. It may differ from the saved quotation. **Extracted text** returns to the indexed passage. **Open webpage** opens the actual website in a new tab when the address can be shared without credentials or query parameters. If the website is unavailable, you can still read the indexed copy. Viewing a page does not reindex it. For an uploaded HTML file, **↗ original** displays the stored file in a separate frame. Interactive widgets and external page resources may be unavailable.

The viewer shows simple nonnegative bar charts in a `chart` fence and can compare values from a Mermaid pie chart as labeled bars. Other diagrams remain readable as code.

```chart
{"title":"Visits by site","labels":["Cedar","Birch"],"values":[24,36]}
```

Click **↗ original** to see the same passage highlighted on the original PDF in the **Original** tab.
Scroll up or down to read adjacent pages in the same
pane. The boxes stay attached to the words, including after a resize. The
toolbar shows the current page. If several pages fit in the pane, click a page to select it for the toolbar. Choose **Return to citation** to jump back,
**Extracted text** for the stored transcript, or **Open file** for the original PDF. Both actions use the page currently displayed. Choose **Return to citation** first to revisit the quoted passage.

When two numbers appear on separate rows, a quote that merges them into a
single amount will not be highlighted. Ordinary phrases can span lines.

For a citation with a saved page, the reader checks the page that contains the
cited span. For an older chunk with no saved page, it compares the surrounding
words across up to 200 pages within four seconds. It leaves the passage
unmarked if the check is incomplete or the evidence is tied. Local OCR can locate a scan even when the PDF contains a
native footer. The reader tries the cited page first and uses normalized word
boxes that remain attached to the same page during scrolling and resizing.
If the text cannot be located, the viewer explains why. The whole PDF remains
scrollable. Non-PDF sources open as extracted text with line highlights.
The reader starts at the cited occurrence even beyond the normal document
preview limit. More text loads automatically near either edge. Every PDF
image and text window is tied to one revision. Choose **Reload citation**
to retry a temporary failure. If the cited version has changed, run the search
again and open the new result. The old link stays tied to the earlier version. A page that failed to load
never displays a highlight on its own. If the PDF viewer cannot render the
first requested page, you can read the extracted text and select **Retry
original** to reopen the PDF in the same tab.

### 3.4 The document viewer

Open a document from the document list. The viewer has three tabs:

- Preview: stored raw text, capped at 200,000 characters with a truncation warning. PDFs use an embedded viewer when the file is at most 100 MB; larger PDFs show the download message.
- Chunks: the first 500 chunks, with Load more, per-chunk expand/collapse, and Expand all. A chunk carries its heading, index, and source spans when the parser produced them.
- Structured evidence: parsed blocks, page anchors, assets, and the Continue reading action. A block can jump back to its page in Preview.

A PDF preview uses a blob URL and a `#page=N` fragment, so page navigation stays inside the panel. If the PDF cannot be recognized as a PDF from its header, the panel shows `The PDF format could not be recognized. Download the original file to inspect it.`

### 3.5 When a citation looks wrong

1. Check the base, document title and chunk number on the source line. Confirm that your current account can open the document. A private or AD-protected document can look missing if your access changed.
2. Click the citation and compare the surrounding text with the original file. For a PDF, check the page number and nearby paragraphs. If a quote occurs more than once, the viewer may leave it unhighlighted.
3. Open **Chunks** and compare the passage with the quotation. If they differ, the model may have paraphrased the text, or the document may have changed. Ask for a verbatim quote from the current passage and verify it.
4. If the text matches but the highlight is misplaced, compare **Extracted text** with the original page. OCR, columns and tables can affect positioning. Record the chunk ID, page and expected location when reporting a viewer issue.
5. If the passage is hard to find, use **Recall Test** in the correct base. Try a distinctive phrase in lexical mode. Check the result limit, filters and score threshold. Ranking can put a relevant passage outside the returned results.
6. If the stored text is out of date, refresh the source or reimport the edited file. Use **Reindex** for incomplete indexing. If the embedding model changed, rebuild the base and verify the result before switching over. An older citation can still refer to a superseded chunk.

For more context, call `knowledge_get_document` with `documentId` set to the hit’s `docId` and `anchorChunkId` set to its `chunkId`. The response includes the surrounding passage.

## 4. Administrator tasks

### 4.1 Settings surface

Open the sliders icon in the base header. The side panel has two scopes:

- This base: per-base overrides;
- Global defaults: settings for bases that do not override them and for searches without a base id.

The panel sections are document processing, embedding, reranking, retrieval tuning, usage (administrators), and Advanced Settings. Only accounts with `settings` can open this panel. Readers can open their own notices from the library header.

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

`GET /knowledge/config` returns provider keys to an administrator. A reader receives a limited set of fields. Do not expect every administrator setting to appear, even with a blank value. In `authMode: none`, every caller is the trusted local administrator, provided the request passes the loopback peer/`Host` guard.

### 4.2 Acknowledge before searching

Under Advanced Settings, set `acknowledgeFirst` for the global defaults or a
single base. The default is off so the final answer leads with the conclusion. Enabling this asks the model to tell you briefly what it
understood before searching. When enabled bases have different preferences,
the prompt marks the ones that request this acknowledgement. A base excluded
from the prompt cannot change the instruction. This setting adds no model
call and leaves retrieval unchanged.

### 4.3 Collapse working details

The toggle is under Global defaults, Advanced Settings. The effective default is **off**:

- `src/knowledge/config.ts` defaults `collapseWorking` to `false`;
- `shouldCollapseWorking()` returns true only when the value is exactly `true`;
- `tests/config.spec.ts` asserts the off default.

When enabled, the client folds per-turn context injections, reasoning rows, tool calls, and progress lines into one small non-expandable Working row. Answer content is never hidden. A per-conversation Show working details action in the chat header can reveal rows for that conversation, but it cannot turn folding back on when the global setting is off.

The setting is global. A base cannot override it; `baseConfigSchema.parse({ collapseWorking: false })` returns an empty object.

### 4.4 Local model status

Open Settings, Local Models to see embedding and reranking models. A model summary reports:

- `status`: `ready`, `not_downloaded`, `downloading`, `validating`, `unhealthy`, or `error`;
- `health`: `unchecked`, `checking`, `healthy`, or `unhealthy`;
- `runtimeState`: `unloaded`, `loading`, `loaded`, or `error`;
- progress, message, last check time, load time, and latency.

The model files live under `<DSH_HOME>/cache/dsh-knowledge/local-models/<model-id>/` unless `localModelCacheDir` is set. Cache migration requires `settings`. Enter the new path and choose **Migrate models here** before saving. **Save** switches directories without moving files. Use `~` for your home directory. Managed OCR uses its own installation directory. Use a dedicated directory, stop downloads and indexing, and leave room for a complete second copy. Leave the destination field blank to return to this profile's default cache under `DSH_HOME`. A move into an unrelated existing model directory is refused. A move interrupted by a process exit can be retried with the same source and destination. The plugin checks its private migration journal, the source files, and any models already copied before switching the profile. It preserves the timestamps used by the model self-tests and flushes the copied files. If the filesystem cannot flush its directory entries, the plugin keeps the originals and logs a warning. Unrelated files remain in the old directory.

If the connection drops during a deletion, source edit or model move, keep the panel open.
It checks the original request without sending it again. If it cannot confirm
the outcome, check the current base, document list or cache location before trying again.

Opening an indexed PDF has its own memory allowance. You can still read and
scroll it while a large import is paused. Folder rescans pause between
individual document changes. If a missing folder reappears during a pause,
the rescan leaves its remaining documents in place and reports the change.

If a local model changes or disappears, the base still shows its document
counts and keyword search remains available. The panel displays a model
status message. Reinstall or verify the intended model before rebuilding
vectors. A dimensions check for a custom local model requires that model to
be installed in the selected cache.

For Ollama, choose the server before selecting an installed model. Switching servers clears any pending delete confirmation. A pull has its own operation ID and may keep running while you view a different server. If cancellation fails, the card stays visible so you can retry.

If an embedding model repeatedly fails to load, wait for the download to
stop. Choose **Remove** on its card to delete the cached model files, then
download the model again. Your indexed documents stay in the library.

Each model has its own validation record. A failed reranker self-test clears the previous success, even after a restart. Choose **Revalidate** to repeat the check. Allow up to five minutes for the worker. You can also remove an inactive custom reranker after a failed or canceled download.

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

- `state`: `idle`, `downloading`, `verifying`, `installing`, `finalizing`, `ready`, or `error`;
- `managed` means the ready installation belongs to this plugin.
- `removable` indicates that the plugin verified ownership of the managed directory. A partial installation can be removable while `managed` is false.
- `legacyDetected` is true when the previous plugin has an executable interpreter, readable CLI, installation marker and nonempty weights.
- `root`: the effective managed root;
- `receivedBytes` and `totalBytes`.

Cancel is available until **Finalizing installation**. At that point the service finishes publishing the installation receipt. Wait for Ready or an error.

If you cancel or the install fails, downloaded files may remain for a retry.
Choose **Install OCR pipeline** to try again if available. To reclaim the space, choose
**Remove incomplete OCR installation**. Check the displayed path before
clicking again to confirm. Removal deletes the managed directory and its
models. A detected legacy installation remains available.

Default managed root:

```text
<DSH_HOME>/storages/knowledge-ocr3/ocr3
```

Legacy root:

```text
<DSH_HOME>/storages/knowledge-markdown-v1/ocr/ocr3
```

The installer never overwrites or removes a legacy install. When a legacy install is detected, the panel shows Detected and no install button. If any required file is missing or empty, you can install a separate managed copy. Detection checks files. Confirm the environment works by importing a scanned page.

The pinned download is about 1.7 GB. The installed footprint is larger because it includes a private Python environment and unpacked model files. The installer refuses unsafe roots: the filesystem root, a path too close to it, DSH home, the `storages` root, or any path overlapping the legacy install. Those failures use the code `invalid_root`.

If removal returns `install_locked`, let active scans and installer tasks finish in all profiles sharing that installation, then retry. If the error persists, check the service account’s write access to the parent directory. Keep the adjacent `.ocr3.ocr3-lock.sqlite` file in place for the default managed root. SQLite releases the lock when the process exits.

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
token budget. The estimate rounds `3.5 * chunkSize` to the nearest whole
character, rounding halves up. For example, a 513-token chunk gives a budget
of 1,796 characters. The incoming charge includes raw bytes and estimated
extracted text. The estimator uses the byte count as a proxy for characters. The estimate also adds the 512-byte document row. A path
pre-scan estimates storage for new or changed files and adds 512 bytes per
new folder plus a chunk allowance for each file. It can skip an already
indexed path with matching size and modification time for this estimate.
Import still checks the source digest. Even an edit that preserves both
metadata fields can trigger reindexing and a quota check.

Actual quota enforcement runs before each document commit: the job's running
total starts from `usageOverview(importedBy)` and is increased by the document's
real raw bytes + source chars + `chunks * (1024 * 4 + 256)` + 512-byte row. A
preflight or synchronous rejection returns HTTP 413 `storage_quota_exceeded`.
For a queued upload, acceptance means the file is waiting for processing.
A compressed DOCX or PDF can exceed the limit once text and vectors are added.
In that case the service removes the staged copy, chunks and placeholder and
sends the uploader a private in-app notice. Open **Notifications** in the library header for the file
name, then free space or request a higher limit before trying again. The storage figure is still not an exact
SQLite file size; FTS indexes, WAL, raw files, and artifacts are separate.

Storage is attributed first to the recorded payer (`quotaUserId`), then to
the importer (`importedBy`), then to the current base owner. If none is
available, the charge goes to `public`. Ordinary uploads can record a payer
even without a storage limit. Making the base public later keeps that charge
with the original account. Directory and path imports record the importer.
An exempt administrator upload without either marker follows the current
base owner or `public`.

Search metering stores the user id, a token estimate (query length divided by 4), latency, and a timestamp. It does not store the query text. There is no automatic retention job in the current source; the `usage_event` table grows until an operator removes rows or replaces the database.

### 4.7 Notifications

Notifications are stored in the knowledge SQLite database. Background directory imports and reindex jobs send a completion notice to the account that started the job, including after a restart. It counts imported or reindexed items, skips and failures. Automatic jobs without an initiator use the base owner when available. Open the notification inbox in the library header to see your notices. Select one to mark it as read.

Endpoints:

```sh
curl -sS http://127.0.0.1:3095/knowledge/notifications
curl -sS -X POST http://127.0.0.1:3095/knowledge/notifications/<id>/read \
  -H 'x-dsh-knowledge-management: 1'
```

In `authMode: none`, notifications use the `public` owner. In `local` and `ad`, they are scoped to the signed-in user.

### 4.8 User enable and disable

The Usage table has a Disable or Enable button per row. The API requires
`settings`. In the [signed-in client](#91-two-apis-two-auth-layers) use
the target ID from `GET /knowledge/admin/users`. This example disables
that account. Use `False` to enable it again.

```python
user_id = urllib.parse.quote(input("Target user ID: ").strip(), safe="")
call("/admin/users/" + user_id, {"disabled": True}, method="PATCH")
```

Disabling an ordinary account revokes its active sessions immediately.
Local and Active Directory sign-in check the disabled flag before issuing
a session. A disabled account receives HTTP 403 `account_disabled`.
Re-enabling the account allows a fresh sign-in. It does not restore the
previous sessions.

You cannot disable your own account or the built-in `local-admin` and
`public` identities. In `authMode: none`, access relies on the trusted local
environment.

The endpoint requires `settings`. Every change is logged as `knowledge: user controls changed for <id> by <actor> disabled=... limit=...`.

### 4.9 Storage limits

To set a one GiB ceiling, use the [signed-in client](#91-two-apis-two-auth-layers)
with `settings` permission. To clear it in Python, use `None`.

```python
user_id = urllib.parse.quote(input("Target user ID: ").strip(), safe="")
call("/admin/users/" + user_id, {"storageLimitBytes": 1073741824}, method="PATCH")
```

Use `null` to clear the limit. The supported range is 0 to 9,007,199,254,740,991
bytes inclusive. Fractions round down. Older oversized values appear as the
maximum and can be changed or cleared through the same endpoint.

The following rules apply.

- Uploads through `POST /knowledge/bases/<id>/files-batch` count against the owner's limit when the owner lacks `settings`. The single-file handler at `POST /knowledge/bases/<id>/documents` uses the same ownership and role check, but the HTTP route itself requires `settings`. Readers should use the batch route even for a single file.
- New files and directories from a server-side path import charge the importing account, including accounts with `settings`. A refresh of a tracked file keeps its original payer. If another operator starts the sync, the estimate excludes both the cost and the credit for that file. Actual storage is still checked against the payer’s account. A sync operator without `settings` also has to pass a source estimate before the job starts. An administrator skips that estimate and can still reach the limit during the import.
- the incoming estimate is decoded upload bytes plus extracted text, a per-chunk vector/row term `chunks * (1024 * 4 + 256)` with the chunk count estimated from characters (`ceil(bytes / round(3.5 * chunkSize))`), and the 512-byte document row per file; a path pre-scan charges only new/changed files, adds 512 bytes per new directory, and sums a per-file chunk ceiling;
- the used value is the same storage estimate shown in the usage dashboard;
- Uploads reserve the raw file and 512-byte row before parsing. A failed upload keeps its source for reindexing and counts against the same limit. Extracted text is charged when it is saved. Publication charges the additional chunk storage. A quota rejection removes the candidate and returns the bytes released.
- each successful actual-bytes charge records its exact account and amount on the document (`quotaUserId`/`quotaChargedBytes`);
- Deleting documents or a base returns the amount actually charged. An older document counted when the account ledger was opened returns its recorded starting balance. Uncounted documents do not increase headroom.
- a same-name replacement reserves only the additional charge against the old row's marker. A rejected upload leaves the old file, chunks and charge intact. Successful replacement issues a new document ID. Conflict detection without content consumes no quota.
- the batch pre-check runs before anything is added; a queued upload's actual-bytes rejection happens in the background and removes the placeholder and notifies the uploader.

URL imports, administrator file uploads, standalone administrator file rebuilds and SharePoint sync are exempt from the ceiling. Their stored bytes still contribute to usage. Reparsing one larger live file as an administrator can put its payer over the limit. Changing the bound source path, importing the path again or rescanning a live directory enforces the limit, including during a full base rebuild. The check covers changed files and unchanged files that the rescan rebuilds. Recovery preserves the original quota decision. Path imports into an unowned base are covered because their documents are attributed to the importer. The panel shows the limit and the current estimate but has no input to set the limit; use the API.

### 4.10 Private and shared bases

The rules depend on `authMode`:

| Mode | Base visibility |
| --- | --- |
| `none` | Every base is visible to the trusted local administrator |
| `local` | The password signs you in as `local-admin`. Newly created bases are unowned. Existing private bases still follow the visibility rules below. |
| `ad` | A user without Settings permission becomes the owner of each base they create. A user with Settings permission creates unowned bases. |

Private base behavior:

- `visibleBaseIds` includes a base only when it is shared, unowned, or owned by the caller.
- The owner can add files to the private base.
- A settings administrator cannot read the private content merely by being an administrator.
- A settings administrator can rename, reconfigure, publish or delete a private base for maintenance. This is an explicit administrative capability, not a read path: content, raw files and document lists still enforce ownership and ACL rules.
- An administrator can mark another user's private base as shared. That is a deliberate publication action; after it, readers can see current, bound documents. A detached, mismatched or reconciling Graph publication is still withheld.
- Ownership is assigned at creation. `PATCH /knowledge/bases/<id>` rejects a payload that tries to change `ownerId`.

Shared base behavior:

- `config.shared: true` makes the base visible to every signed-in reader.
- It bypasses the per-file SMB probe.
- It bypasses the Graph permission snapshot.
- Only a user with `settings` can set or clear it.

In AD mode, an SMB base must also pass a live folder probe before it appears. A Graph base can appear in the list even if the reader has no matching documents. For a non-shared base the Graph ACL filters individual documents. Without `settings`, the status API reports only whether the connection is configured and the number of files the reader can see.

### 4.11 Audit expectations

The durable store records admitted sign-in attempts in SQLite on a best-effort basis. Requests rejected before authentication, including throttled requests, are outside this history. Success records use the account ID. Failure records use the attempted account name and a short outcome code, including `account_disabled` or `auth_unavailable`. Administrators with the `settings` permission can read recent attempts with `GET /knowledge/admin/auth-events`. By default it returns the latest 100 events. Each event records the user identifier, time, outcome and a diagnostic description. The in-memory test store keeps these events only until shutdown.

For operational troubleshooting, the DSH logger emits `knowledge:` messages and records user-control changes. The plugin tracks search usage, token counts and latency without logging the query text. It also emits notifications when imports and reindexes finish.

Base creation, deletion, sharing, document uploads, and downloads are not written to a durable plugin audit trail. If you need an audit record, pair the plugin with DSH host logs and the file server or Microsoft 365 audit source. For AD, the SMB server's own access logs are the authoritative record of file reads.

### Managing large local imports

The plugin reads local files in blocks and hashes unchanged sources while scanning. Its default budget is 512 MiB shared across local source reads and Graph downloads. A Graph file reserves its reported size or, if unknown, up to the 50 MiB per-file limit. Its reservation ends after extraction. An oversized or changed response cannot exceed the reserved space. To import a larger single file, set `DSH_KNOWLEDGE_SOURCE_BUFFER_MIB` in the host environment before starting the isolated profile. The supported range is 1–4096 MiB. Leave additional memory for the parser, workers and database.

When a running directory import reaches its storage quota, the service stops assigning new files and keeps its recovery record. Flat imports report how many files never started. Tree imports report a lower bound covering only folders already reached. After a rescan stops at the quota, administrators can also see this lower bound in the last sync result. A rejection before a job is created leaves no recovery record. Raise the limit or free space before retrying. If a newly extracted file
was too large to store, the plugin records its digest and measured space
requirement. For a tracked file that grew, it checks only the extra bytes
against the original storage account, even when another operator started
the import. At startup it defers that job while the file is unchanged
and space is insufficient. This avoids another paid extraction without
consuming a recovery attempt. A manual retry starts a new attempt.

For a quota stop, the `import-path` and `import-directory-tree` responses
include the retained `jobId` beside `sourceId`. The Path warning shows this
job ID. Use `POST /knowledge/import-directory/:jobId/cancel` with that
specific ID to discard its saved remainder. Keep the ID from the response
when several imports target the same base. A successful manual retry of
the same directory by the same account with the same permissions retires
its earlier quota stop. Retry the same kind of import (flat or tree).
This also works after restarting with automatic recovery off. A second
quota stop replaces the earlier one with a new job ID. Older profiles may
contain interrupted jobs without a recorded stop reason. Inspect those
jobs individually and cancel any obsolete IDs before enabling recovery.

For local OpenVINO embeddings, `scripts/setup-local-embeddings.sh` validates the model weights and tokenizer before installing them. Automatic scheduling can use a qualified NVIDIA GPU alongside the Intel GPU, NPU and CPU. Set `localEmbeddingMainGpu` to `false` to exclude the discrete GPU from embedding. The standby control can also park a running main lane.

Standalone CPU embeddings include the ONNX model and tokenizer fingerprints. An older untagged index or an index built with different model bytes needs a rebuild. Moving a complete, byte-identical CPU model to a new cache location preserves its vector identity.

### 4.12 Pause all processing

Use **Pause all** in the pipeline header to free the machine. Administrators
can control processing even when base progress is slow. If a status request
fails, use **Retry status** for the global state or **Retry progress** for the base. The amber **Paused**
badge applies across every base. **Stopping…** means workers or writes
are still finishing. If you see **Stop failed**, choose **Retry stop** and wait
for **Paused** before assuming the hardware is free.
Running imports, OCR, embedding and reindex
jobs keep their progress. Inference workers shut down. An in-progress database
write can finish. Existing documents and lexical search remain available.
The service rejects new processing requests with HTTP 409 and
`processing_paused`. If two service mounts overlap during a reload, pausing one leaves the other mount’s jobs running.

Choose **Resume all** to continue the same jobs. Local batches can restart.
Resume checks the saved local model inventory, including CPU models used by unfinished batches. Restoring identical file contents is enough. If this check fails, restore
the original model and tokenizer files and try **Resume all** again.
Workers load on demand. A successful resume can happen before the first
hardware request. Check worker qualification and completed texts once work
restarts. If a device fails to start, check the configured interpreter,
drivers and device access on the host. Jobs already on CPU stay there
through this pause.
Remote calls already submitted may finish on the provider. Pausing preserves
accepted requests and stops new submissions and polls. Restart cancelled
model pulls and installation jobs separately. An explicitly cancelled job stays cancelled. The
pause lasts until resume or process shutdown. Normal durable import recovery
applies after a restart.

If MinerU loses the reply to a submission, first check the provider for a
job that may already have run. Automatic rescans avoid submitting the same
PDF twice. To authorize a new submission, choose **Reparse source** on the
failed document. For a first import from an AD share, an administrator
with both `settings` and `sync` can do this under their own identity.
The service reads the live file and logs the administrator, original
importer and document ID under `explicit submission recovery`.

The status route and both controls require `settings`. These examples use an
isolated trusted-local instance. The panel supplies the management header.

```bash
curl -s http://127.0.0.1:3098/knowledge/processing
curl -s -X POST -H 'x-dsh-knowledge-management: 1' http://127.0.0.1:3098/knowledge/processing/pause
curl -s -X POST -H 'x-dsh-knowledge-management: 1' http://127.0.0.1:3098/knowledge/processing/resume
```

### 4.13 Check accelerator use

**GPU.1 CUDA** names the native CUDA worker. The same label appears on
supported NVIDIA cards from different generations, including Blackwell.
To confirm which card is active, check the worker process and device name
in `nvidia-smi` on the host. In a benchmark profile, the CUDA worker also
reports `runtime.versions.device` and `runtime.versions.capability`.

Check that the worker is qualified and its completed text count rises over
several polls during an import. A single utilization sample can fall between
batches. A parked worker reports its reason. Administrators can inspect
qualification, calibration, throughput and available memory at
`GET /knowledge/embeddings/status`.
See [local embedding setup](local-embeddings.md) for the trusted process
settings, worker counts, CPU reserve and fallback policy.

### 4.14 Check file integrity in the background

Set `integrityScanMinutes` in the knowledge plugin configuration on the
indexing server. The default is `0` (off). For example, `integrityScanMinutes: 720`
waits 12 hours before the first pass and 12 hours after each completed pass.
Use a whole number from 1 through 10,080. Apply the change at the next
indexer start. There is one background scan at a time. **Pause all** parks
the scan. A restart schedules a new pass from the beginning.

The worker reads files one at a time, including files whose size and
modification time look unchanged. Allow for disk and network traffic.
It compares SHA-256 digests and checks passage counts and missing vectors.
A changed local file goes through the normal import process. Healthy
files skip parsing, OCR and embedding. A missing or unreadable source
keeps its previous index and needs attention. A damaged upload with no
trusted second copy requires restoring or replacing the original.
Canceled or interrupted uploads wait for an explicit reindex. The worker
defers files under a folder while a move is unresolved. Repairs reuse
completed remote OCR when the saved file, settings and artifact match.
Other failures can retry on the next pass. Repairs can use configured
external processing services and incur their usual costs.

- With authentication enabled, the worker reads live local paths only
  under a top-level directory with a current administrator-approved schedule.
  For other paths, run a rescan under the appropriate account. Keep
  directory schedules for discovering additions and reconciling deletions.
- Graph libraries use the configured application and Microsoft Graph delta
  feed for SharePoint and OneDrive. Unchanged external originals are not
  downloaded on each pass. A missing local copy or damaged drive index
  can trigger a full listing. Check drive sync status for pending pages,
  item failures and permissions. A partial pass can continue on a later tick.
- URL snapshots use their own refresh interval. Text notes and folder
  containers are outside the file check.

With `settings` permission, inspect `integrity` in `GET /knowledge/processing`.
It is absent when disabled. `running`, `startedAt` and `finishedAt` describe
the current or latest pass, with times in Unix milliseconds and zero for
a time that has not occurred. Counts reset each pass.

| Counter | What to do |
|---|---|
| `verified`, `repaired` | Local checks succeeded or the file was rebuilt. |
| `deferred` | Retry after other work finishes or review source permissions and the directory schedule. |
| `attention` | Look for the base and file IDs in the indexer’s file integrity warnings. Restore the source or correct the processing failure. |
| `driveTracked`, `driveRepair` | External drive items rely on Graph. Repair counts indicate local damage found before sync. Verify the next pass clears it. |
| `drivesCompleted`, `drivesPending` | Check pending drives for quota limits, missing configuration or a partial listing. |

These are in-memory operational counters. They do not replace a backup,
a database integrity check or a retrieval quality test.

## 5. Active Directory

### 5.1 Prerequisites

**Upgrading an existing domain** requires a one-time review of historical
account keys. Map each verified object SID to its old UPN in
[`legacyAccountIds`](authentication.md#existing-domain-accounts) before
enabling sign-in. Without that explicit binding a user receives a separate
account. This also affects private bases, storage limits and disabled users.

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

The Knowledge panel needs `read`. Permissions are independent. For example,
give a panel operator both `KB-Readers` and `KB-Operators` in this mapping.
An account with only `sync` can sign in and use authorized sync APIs but
cannot open the base list. Assign `read` only where that access is intended.

| Permission | Grants |
| --- | --- |
| `read` | Retrieval, document lists, document details, chunk/evidence reads, raw citation downloads |
| `settings` | Base and content administration, config, usage, user controls, directory schedules, OCR install, managed MinerU, cache relocation, SharePoint connection settings |
| `sync` | Directory imports and rescans, SharePoint sync |
| `models` | Model discovery, model downloads, model tests and processor checks |
| `policy` | Read-only group policy snapshot |

Managed MinerU accepts system CPython or the exact interpreter set by the host in `DSH_KNOWLEDGE_MINERU_PYTHON`. Use a locally installed interpreter under directories owned by the service account or root with no group or other write access on Unix. Windows accepts system Python under Program Files or an explicitly provisioned executable. Probes and preparation use the resolved executable. Set `ovPython` in the host profile. The web API cannot select arbitrary executables for the OpenVINO worker.

At sign-in the worker checks the authenticated user SID and intersects the Kerberos PAC groups with current AD `tokenGroups` over sealed LDAP. It matches these effective groups, including nested membership, against the configured names or SIDs. A user with no matching group gets 403 `no_permissions` with `Your account is not in a Knowledge group`.

An empty policy denies every AD sign-in. An unreadable policy file also fails initialization. The worker lowercases group names for matching, so group names are case-insensitive.

### 5.4 SMB base coordinates

When a delegated import under your domain account resumes after Pause all, Knowledge verifies that you can still read the same file contents. If the file changed or your access was removed, it stops before sending more content to a processor or publishing it. Administrators importing host files can resume with the copy already read before the pause. Scan again to pick up later edits.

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

Configure SMB with the [signed-in client](#91-two-apis-two-auth-layers).
An AD administrator with `read` and `settings` can update SMB settings
using a known base ID, including for a private base. Listing or reading
the documents still requires access to that base. This PATCH replaces
the entire `smb` object. Substitute the actual share and host mount.

```python
base_id = urllib.parse.quote(input("Base ID: ").strip(), safe="")
smb = {
    "server": "files01.corp.example", "share": "Data", "prefix": "Engineering",
    "localRoot": "/mnt/data/Engineering", "verifyFiles": False,
}
call("/bases/" + base_id, {"config": {"smb": smb}}, method="PATCH")
```

### 5.5 What `verifyFiles` changes

The default is a folder probe. The worker opens the containing directory for the document's parent path with `SEC_DIR_LIST` and checks every ancestor. Share and folder ACLs still apply.

With `verifyFiles: true`, the worker opens the file, reads it in 64 KiB chunks, hashes it, and compares the SHA-256 against the document's stored `sourceHash` or `processing.sourceHash`. This enforces per-file ACLs and catches changed bytes. It is much slower and requires a valid 64-character lowercase hex digest. A missing or malformed digest denies the document.

If a file's own ACL denies a user but its containing folder allows the user, the default folder probe can still return allowed. Use `verifyFiles: true` when per-file ACLs matter more than probe latency.

### 5.6 Session lifetime and fail-closed behavior

- `sessionMinutes` sets both the session TTL and the Kerberos ticket lifetime, clamped to 1 through 60. The default is 10.
- Restarting ends all AD sessions. Normal sign-out or session disposal removes the Kerberos cache. A crash can leave temporary `kb-ad-*` directories behind. Exclude them from backups and check that no active session uses them before removing stale directories.
- Logout disposes the session's ticket cache.
- Local admin sessions last 8 hours and are also process-local; the password hash is durable.

Fail-closed outcomes:

- AD initialization failure: service stays up, all AD sign-ins return 503 `auth_unavailable`.
- Group lookup failure after a successful `kinit`: 503 `auth_unavailable` with `AD group membership could not be resolved`.
- No matching policy group: 403 `no_permissions`.
- Disabled account: 403 `account_disabled`.
- Missing ticket, SMB error, unmappable path, or digest mismatch: the document or base is hidden.
- Empty or absent Graph permission snapshot on a non-shared graph base: denied for every reader.
- Ticketless model tools can see unowned internal bases and explicitly shared
  bases, including shared SMB and Graph bases. In AD mode the document
  inventory omits source paths even for shared bases.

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

Use the [manual worker check](GUIDE.md#710-troubleshooting-ad) to verify group membership and folder access with a single test sign-in. Each item in the access request has a corresponding Boolean result in `allowed`, in the same order.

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

The secret is returned only to an administrator (`settings`) in `GET /knowledge/config`. The reader response omits all five connection fields. The same values can be set at runtime from the panel's Graph credentials dialog.

### 6.3 Create and sync a base

Panel path:

1. New base.
2. Source type: SharePoint / OneDrive.
3. Paste a site URL, OneDrive UPN, personal-site URL, or drive id.
4. Create. Graph resolves the site and default drive before the row is written.
5. Press Sync in the base header.

For the API, use the [signed-in client](#91-two-apis-two-auth-layers).
Creating a Graph base requires `read` and `settings`. Substitute the actual
site URL. Create it once and record the returned ID.

```python
base = call("/bases", {"name": "HR policies", "sharepoint": {
    "target": "https://contoso.sharepoint.com/sites/HR",
}})
print(base["id"])
```

For an existing base, the caller needs base access and `sync` plus either
ownership or `settings` to start synchronization. Reading status requires
`read` and base access. To check status alone, omit the sync call.

```python
base_id = urllib.parse.quote(input("Base ID: ").strip(), safe="")
path = "/bases/" + base_id + "/sharepoint"
call(path + "/sync", {})
print(call(path + "/status"))
```

Without `settings`, the status response contains only `configured` and a count of documents the caller can read (`documentCount`). An administrator sees `configured`, `documentCount`, the stored `source` (`target`, `siteId`, `driveId`, `oneDrive`; the delta cursor is not returned), and `lastSync`. The last run carries `created`, `updated`, `unchanged`, `deleted`, `failed`, `status`, and an error string when the run failed.

### 6.4 Sync behavior and limits

- Delta pages are followed until a delta link is returned.
- The delta cursor advances only after a full pass without item failures.
  A partial pass records a separate continuation. The next sync checks
  subsequent changes, including revocations, before retrying a failed pass.
- The ceiling is 100 pages or 2,000 delta items per run. If changes remain at either limit, the run returns `partial` with `truncated: true` and keeps the previous cursor. A complete final page can commit at the limit.
- Files over 50 MiB are skipped and any previous copy is withdrawn. Oversize alone does not block the cursor.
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

Sync maps recognized, non-expiring user and group roles returned by
Graph for the item. These may include inherited roles. The plugin does
not reconstruct the permission hierarchy or distinguish inherited roles
from direct assignments. Sharing links, invitations and temporary grants
are excluded. For Samba AD, the sync resolves Entra IDs
with the Graph [user](https://learn.microsoft.com/en-us/graph/api/resources/user?view=graph-rest-1.0)
and [group](https://learn.microsoft.com/en-us/graph/api/resources/group?view=graph-rest-1.0)
endpoints. The app needs permission to read the selected directory property
`onPremisesSecurityIdentifier` for both object types in addition to drive
access. Confirm consent in the target tenant. Only a verified AD user or
group SID can match the corresponding grant. Cloud-only identities without
a synchronized SID receive no implicit grant. Group display names are ignored.

Run a full drive sync when migrating old permission snapshots. The first
SID-aware pass ignores the old delta cursor. A failed item refresh clears
the stale grant and leaves the sync eligible for retry. A missing or empty
snapshot denies access on a restricted base. Sharing admits readers to items on the current, reconciled drive. Detached, mismatched, or reconciling drives stay withheld.
Graph permissions are snapshots as of sync. Group changes require a fresh
sign-in. Keep a restricted base private and verify allow and deny cases before
making it available to readers.

### 6.6 Known gaps

- No live Microsoft tenant is available in this environment. The integration test uses a local HTTP fixture for token, site/drive resolution, delta paging, download, permissions, deletion, and ACL filtering.
- If Microsoft Graph returns HTTP 429 on a read or download, the indexer tries once more within the request deadline. It waits one second when there is no `Retry-After` header. A valid header can specify a wait of up to 15 seconds. Longer or invalid delays skip the retry. Token requests have no automatic retry. An unresolved delta page stops the run. An unresolved item leaves the sync partial. Both keep the last successful cursor.
- Sharing links, sensitivity labels, conditional-access policies, site-level permission inheritance edge cases, and tenant-level restrictions are not evaluated.
- Only item role assignments from `/permissions` are used.
- The plugin saves the complete, validated Graph delta link, including `$deltatoken` or other opaque cursor forms. Older token-only records use `?token=` until the next successful sync. If a later page fails, the receipt retains completed changes and reports the error. Retry the sync to finish the remaining work.
- Certificate-based app authentication is not implemented.

## 7. Operations

### 7.1 Start and stop

Export `DSH_HOME` and `KB_PROFILE` for the intended installation before
running these commands. Section 1.1 uses a staging home.

```sh
dsh --profile "$KB_PROFILE" --no-open --port 3095
```

Stop with `Ctrl+C` or SIGTERM and wait for the process to exit. The plugin closes the store, cancels in-flight processing, and checkpoints the WAL on shutdown. A hard kill leaves the WAL and any interrupted import markers; the next startup performs recovery.

There is no `dsh stop` command in this profile. If the server runs under a service manager, use that manager's stop action and allow the same graceful shutdown window. Run one server process per `DSH_HOME`; two writers against the same SQLite database contend and can return `busy` errors.

### 7.2 Logs

The plugin logs through the DSH logger with the `knowledge:` prefix. There is no separate plugin log file. Capture the process stdout and stderr:

```sh
dsh --profile "$KB_PROFILE" --no-open --port 3095 2>&1 | tee /var/log/dsh-knowledge.log
```

Log messages to look for

```text
knowledge: AD authentication is unavailable: <reason>
knowledge: <n> interrupted documents exceed autoRepairMaxDocuments=...
knowledge: marked <n> interrupted import(s) failed (auto-resume disabled)
knowledge: resuming <n> interrupted import(s)
knowledge: user controls changed for <id> by <actor> ...
```

DSH itself prints the `dsh web: http://.../?token=...` line at startup and may print model-listing and client warnings.

### 7.3 Find a base id

Base ids are UUID strings and are not shown in the panel header. Use the API:

```sh
curl -sS http://127.0.0.1:3095/knowledge/bases \
  | jq -r '.value[] | "\(.id)\t\(.name)"'
```

The model-facing `knowledge_list_bases` tool returns the same ids. With `injectUsagePrompt` on, the system prompt lists eligible libraries as `Name (id)` outside AD mode. In AD mode it includes only IDs. Call `knowledge_list_bases` to see their names. Use the ID in API fields.

### 7.4 Import resume after restart

If the pipeline panel says **Waiting for sign-in**, sign back in with the original AD account. The panel counts jobs and documents separately across all bases. A document can also be part of a waiting job. Administrators should check that the account still has access to the base, settings permission for a reindex and sync permission for live files. Check that the source is reachable. Pause is a separate control. **Resume all** cannot restore a missing sign-in or permission.

If a saved job reports a job storage failure, check available space and
read/write access to the profile’s `storages/knowledge-resume` directory.
After restoring access, sign in again if prompted or restart to retry.
Cancel the saved job if you no longer need it.

Imports are resumable when the document carries an `incomplete` marker and a raw text or raw file source. On startup:

1. `openStore` and the SQLite recovery pass look for documents left mid-import.
2. For each base, the service checks its effective `resumeInterruptedOnStartup` value (default `true`). The directory job journal uses the same preference.
3. Each base’s `autoRepairMaxDocuments` ceiling applies to its unfinished rows. The profile ceiling then applies to all remaining eligible rows combined. The default is 2,000. A value of 0 removes that ceiling.
4. Eligible rows resume in the background at that base’s `importConcurrency`. A single recovery pass covers interrupted work and older chunkless rows with surviving sources. Healthy documents stay indexed.
5. If `resumeInterruptedOnStartup` is `false`, local documents are marked interrupted and need a manual **Reindex**. An import tied to an AD account stays incomplete and retains its original importer. For that case, enable recovery, restart the profile and sign back in as the original importer. Follow the [AD recovery steps](#77-recovery-from-an-interrupted-import).
6. If the ceiling is exceeded, the startup log identifies the skipped work.

A stored-text rechunk, including an embedding backfill, keeps that mode across a restart. It uses saved text and available layout evidence even if you changed the parser. It fails if the stored evidence is insufficient. For work that allows parsing, recovery reuses the parse artifact when the source hash and processor fingerprint match. Otherwise it re-parses the stored raw source or re-reads the live path. Embedding reuse means only missing batches are re-embedded. If the retained raw copy is unavailable, recovery can rebuild a path import from bytes matching its original digest. Otherwise an interrupted file with a recorded raw path is retained for repair. See [index durability](durability.md) for the separate startup cleanup of placeholders that never had a recoverable source.

If a directory is replaced or unmounted during an import, including during
a pause, file reads stop when the identity check fails. Restore the original
mount before restarting to recover the saved job. To use a different source,
cancel the saved job and explicitly update the source binding first.

Directory imports (the flat `POST /bases/:id/import-directory` job and the tree/path import used by the panel's Path/folder action) also persist one intent record per job under `$DSH_HOME/storages/knowledge-resume/<jobId>.json`. New flat jobs record the root directory identity. An empty mountpoint or a replacement folder at the same path leaves the job pending for retry. Older flat jobs acquire an identity when they first resume. After document recovery settles, the next boot validates the canonical source path, checks the base's `resumeInterruptedOnStartup`, and re-enters the flat scan or the tree sync. This startup setting does not interrupt a running import that pauses for AD sign-in. In the same service session, the original importer can sign back in to continue even when startup recovery is off. The chunkless-repair ceiling `autoRepairMaxDocuments` does not bound directory resume; a large interrupted import must still be able to finish. A skip keeps the record and logs why. It stops retrying after three attempts. A failed source check while you are signed in records a recovery failure. Check the mount and permissions before the next startup. When the retries are exhausted, cancel the retained job and start a new import after restoring access. Single-file path imports and uploads do not use this record; they rely on the document recovery above.

Check progress:

```sh
curl -sS http://127.0.0.1:3095/knowledge/imports
curl -sS 'http://127.0.0.1:3095/knowledge/pipeline?baseId=<base-id>'
```

Completed job history is process-local. The durable store saves unfinished
whole-base reindex plans, including damaged-only repairs and in-place vector
backfills. A restart resumes pending roots under the same job ID when the
base permits startup recovery. Explicit cancellation removes the plan.
A hard stop may replay work since the last checkpoint. A normal shutdown
drains active writers and saves the pending roots. A single-document rebuild
that has saved its source and progress marker also resumes from that checkpoint
when startup recovery is on. A paused server starts
unpaused after a restart.

If the ceiling blocked recovery, raise the relevant base or profile ceiling and restart. You can also reindex local files manually from a saved copy. An AD path import still needs the original account and access to the source. See [Recovery from an interrupted import](#77-recovery-from-an-interrupted-import).

### Reranking and chat omissions

**Rerank candidate limit** in the search settings controls how many search
candidates reach the configured reranker. The default of 0 keeps all candidates.
A positive number still allows at least as many as the requested result count.
Smaller limits can reduce processing time and omit useful evidence.

A chat can omit up to 4,096 distinct visible passages. Unknown IDs are ignored.
A request above the limit leaves earlier choices unchanged. Start a new chat
to clear those choices.

### 7.5 Disk usage and capacity

Measured in this environment, not a general promise:

| Item | Observed size |
| --- | --- |
| Qwen3-Embedding-0.6B local model | about 600 MB |
| bge-reranker-base local model | about 280 MB |
| Legacy OvisOCR3 install | about 8.8 GB on disk; the managed download payload is about 1.7 GB before the private Python environment is added |
| Earlier sample database with 5,695 documents and 22,849 chunks | about 2.4 GB |

The chunk database stores document rows, chunk text, FTS5 indexes, and float32 vectors. Its size depends on chunk count, vector dimensions, and stale rows; deleting documents does not shrink the file until SQLite is vacuumed. Use `du` on the actual files:

```sh
du -sh \
  "$DSH_HOME/storages/knowledge-chunks.sqlite" \
  "$DSH_HOME/storages/knowledge-raw" \
  "$DSH_HOME/storages/knowledge-artifacts" \
  "$DSH_HOME/cache/dsh-knowledge/local-models" \
  "$DSH_HOME/storages/knowledge-ocr3" 2>/dev/null
```

See [Performance measurements](performance.md) for timed imports,
verified coverage, vector comparisons, scanned pages and peak memory.
Documents per minute depend on document length and content. Compare
chunks per minute and count incomplete or failed rows before extrapolating.

`importConcurrency` (durable 1 through 64, runtime clamp 1 through 8; default 2) controls how many documents one directory import parses, chunks, and embeds at once. A stored value above 8 is accepted so a legacy store opens and is clamped to 8. It overlaps independent documents; it does not make a single embedding provider faster. The global value also limits concurrent parsers across all bases. Saving a larger value opens parser slots immediately. When you lower it, active parsers finish before the queue admits more work. Each directory job takes its own worker count from the base override or global value when it starts. Each document still commits atomically.

### 7.6 Backup and restore

#### Export one base

1. In **Knowledge**, open the **…** menu beside the base name. Select
   **Export base**. You need **settings**, **read** and access to every item.
2. Check the size estimate and the external-original count. Enter an absolute
   path to an existing private folder on the indexing server, for example
   `/srv/kb-exports`. Choose a folder outside your watched directories. The
   indexer needs permission to create files and hard links there. Allow extra
   space for OCR assets, metadata and files that compress poorly.
3. Click **Export base**. The indexer pauses all bases and releases workers,
   then writes the selected base. Leave the dialog open to see progress or
   cancel. A canceled or failed write removes its temporary file. An export
   started while paused leaves processing paused. If automatic resume fails,
   check worker status and use **Resume**.
4. Copy the resulting path from the dialog. The file is an **unencrypted**
   `knowledge-<uuid>.tar.7z`. Protect it like the original documents. It can
   include file paths, user identifiers and access lists. Open it with 7-Zip,
   then open `knowledge.tar` to inspect the contents.

The archive contains the saved document tree, original bytes retained by the
indexer, extracted text, OCR blocks and boxes, assets, passages, vectors and
redacted base settings. External-only originals stay as references, even
when a temporary copy exists for recovery. A missing
or mismatched retained original stops the export. Unfinished items, including queued uploads, carry an `incomplete` flag. Work queues, staged changes, credentials, models and other bases
are excluded. Processing that had already reached an external service may
finish remotely. The indexer holds publication while it takes the snapshot.
On startup the durable indexer checks `knowledge-export-journal` in its
storage directory. It removes a partial archive only when it can verify that
the original local writer has stopped and the temporary file still matches.
It leaves completed archives alone. If the destination is offline, reconnect
it before the next startup. An in-memory test store has no recovery journal.

The size display estimates uncompressed data. It cannot predict compression or
the size of extra OCR assets.

**API.** Use the normal authenticated management headers. With
`/knowledge/bases/<baseId>/export` as the path, POST to `/estimate` underneath
it with `{}`, then POST to the export path with a JSON body like the following.
Choose fresh unique IDs of 16–80 letters, digits, underscores or hyphens.

```json
{"directory":"/srv/kb-exports","operationId":"example-operation-001","exportId":"example-export-001"}
```

Use `GET /knowledge/processing` for progress and
`GET /knowledge/operations/<operationId>` for a recent receipt after a lost
response. To cancel, POST `{"exportId":"example-export-001"}` to
`/knowledge/bases/<baseId>/export/cancel`. Cancellation closes immediately
before publication. Check `exporting.cancellable` in the progress response.
A `cancelled: false` response means the request did not stop that export.
A successful cancellation returns HTTP 409 with code `export_cancelled`
on the original request and records a `cancelled` receipt.
The completion result includes
`path`, `bytes`, `tarBytes`, `tarSha256`, counts, `resumeFailed` and
`cleanupPending`. If cleanup is pending, the archive is saved. Check for a
temporary file after restarting the indexer. If the connection drops, choose
**Check export status** to retrieve the same receipt without repeating the
export. Save the two IDs shown in the dialog before closing it.
Check the SHA-256 of the extracted tar against `tarSha256`.

Format version 1 stores `base.json` and `manifest.json` at the root.
Numbered document folders contain `document.json` with original names and
parent IDs. Asset numbers follow `parsed.json` order. Each `chunks-N.json`
holds up to 128 passages. Concatenate their vector coordinates in row order
from `vectors-N.f32`, using the row's `dimensions` and little-endian float32.
Rows without dimensions have no vector. A page without vectors has no binary
file. The plugin currently has no archive import action. For disaster recovery
and restartable jobs, use the full backup below.

#### Back up the complete service

Back up all of these together:

| Path | Contents |
| --- | --- |
| `$DSH_HOME/storages/knowledge-chunks.sqlite` | Document rows, chunks, FTS, vectors, usage, notifications, managed-user controls |
| `$DSH_HOME/storages/knowledge.json` | DSH domain unit: bases, groups, config overrides, default base, local admin password hash |
| `knowledge-store-owner.json` beside the SQLite file, plus any `knowledge-stores/` directory | Storage identity and separate material directories for additional databases |
| `$DSH_HOME/storages/knowledge-raw/` | Original bytes for uploaded files and URL snapshots |
| `$DSH_HOME/storages/knowledge-artifacts/` | Parsed artifacts, revisions, and generation staging |
| `$DSH_HOME/cache/dsh-knowledge/local-models/` | Downloaded local models; optional because they can be downloaded again |
| `$DSH_HOME/storages/knowledge-ocr3/` | Managed OCR install; optional because it can be reinstalled |
| `$DSH_HOME/storages/knowledge-resume/` and any legacy `knowledge-resume.json` | Saved import and reindex plans, including legacy work awaiting migration |
| `mineru-management.json` beside the database, when present | Managed MinerU configuration |
| Profile files | `package.json`, `pnpm-workspace.yaml`, `cordis.patch.yml`, and any AD config, group policy, or Graph secret referenced by the deployment |

`knowledge.json` can contain the local admin password hash and the Graph client secret in runtime overrides. Treat the backup as sensitive.

These paths assume the default database location. With `chunkStorePath`,
include its parent directory and all matching ownership records, originals
and artifacts. For a complete backup, stop all writers to the selected stores,
copy the profile and stores as one set and record configured external locations. Include the
`knowledge-resume` directory if unfinished directory jobs should restart.
Restore saved imports only with the intended source paths and permissions
available. SQLite may still have a write-ahead log. Copy the whole stopped
storage directory or use SQLite’s backup API for the database.

To make a separate SQLite snapshot for inspection, give a new output path
to `VACUUM INTO`. This snapshot alone omits raw files, artifacts and settings.

```sh
SRC="$DSH_HOME/storages/knowledge-chunks.sqlite" OUT="/backup/knowledge-chunks.sqlite" \
node -e 'const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync(process.env.SRC, { readOnly: true })
try { db.prepare("VACUUM INTO ?").run(process.env.OUT) } finally { db.close() }'
```

Restore procedure:

1. Stop the service.
2. Restore the database under the same filename together with `knowledge.json`, its ownership receipt, originals, parsed artifacts and any `knowledge-stores` subdirectories. See [storage identity](durability.md#storage-identity-and-incomplete-restores).
3. Restore the profile files and any external AD or group policy files.
4. Start the service and check `GET /knowledge/bases` and `GET /knowledge/setup-status`.
5. Run a small search and open one citation.
6. If chunks are missing but raw files are present, reindex the affected documents.

Unfinished directory imports and reindex jobs resume only if both the
absolute `DSH_HOME` and the absolute chunk database path match the original.
A successful search in a relocated copy verifies committed data only. Check
the startup log for `leaving import resume record`. After relocation, verify
the source bindings and permissions, then start a new rescan or reindex for
each unfinished job. For a partially imported flat folder, run the original
import again against the restored base. Do not edit the saved identity.

A path import or directory source stores an absolute `sourcePath`. Restoring to a different host path requires rebinding that source path; otherwise the stored raw copy is still searchable, but a rescan will fail.

When the viewer says **Saved passages**, the original text and a matching parsed copy could not be recovered. You can read and scroll the passages. Positions and line numbers then describe that view. Restore the original or its verified parsed artifact before rebuilding such a document.

### 7.7 Recovery from an interrupted import

1. Read the startup log for `resuming`, `marked ... failed`, or `exceed autoRepairMaxDocuments`.
2. Open the base and check the pipeline panel for active work and `Index incomplete`.
3. For a local document marked interrupted while automatic recovery was off, choose **Reindex**. Re-enabling recovery alone leaves this settled error in place. For an interrupted path import tied to an AD account, enable `resumeInterruptedOnStartup` for the base, restart the profile, then sign in as the original importer with Sync permission. The live source must still be accessible. An administrator signing in as a different user cannot take over that import. Explicitly cancelled work stays stopped.
4. If the log says the document-recovery ceiling was exceeded, raise `autoRepairMaxDocuments` and restart, then follow the sign-in instructions above for AD imports. For local documents, manual reindex is also available. This ceiling does not apply to directory-import resume.
5. If the document shows **Original bytes unavailable**, the plugin kept the row. For a path import, recovery can use the live file when its hash matches the original. Reconnect the mount and verify the file, or restore the saved original from a matching backup. Choose **Reindex** on the existing document. Check that the expected text and citations are available before considering a new import.
6. If an import fails with `document_generation_target_missing`, the target base or document row disappeared or changed during ingest. Confirm the base still exists, then retry the import. Do not delete a base or document while its import is running.
7. If an import fails with `ocr_incomplete`, check the OCR installation, page
   count and worker report. The plugin requires text for every scan even if
   other pages already contain native text. Split the PDF or switch to MinerU
   if needed, then rebuild.
8. If an import fails with `busy`, a processor or queue is saturated. Reduce `importConcurrency`, wait for the active job, and retry.

### 7.8 Startup guards

These guards refuse destructive or surprising actions instead of repairing them silently:

| Guard | What it refuses | Why |
| --- | --- | --- |
| Store open failure | Does not substitute an in-memory store | An empty in-memory library would look valid while the data is on disk, and later writes would be discarded. The plugin stays alive and returns 503 `storage_unavailable` |
| Incomplete restore or mismatched database | Library startup stops if any indexed base lacks matching metadata, except for a recorded deletion | Restore the matching profile and database together |
| Recovery removal cap | Stops after `max(50, 10% of documents)` removals | A recovery pass must not become the largest deleter in the database |
| Orphan-chunk cleanup with empty document metadata | Refuses to remove chunks | A metadata hiccup would otherwise wipe the index |
| Orphan cleanup cap | Skips the entire pass if more than `max(50, 10% of documents)` raw files or chunk sets qualify in that pass | [Back up, verify and recover or escalate](it-runbook.md#when-orphan-cleanup-stops) |
| Per-base document recovery ceiling | Defers a base if the number of unfinished rows exceeds its effective `autoRepairMaxDocuments` | Use a manual repair to control when that base runs |
| Profile document recovery ceiling | Defers all eligible rows if their combined count exceeds the profile limit | Prevents an unexpected full-library recovery on startup |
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
| 409 `embedding_rebuild` | Changing the encoder on a populated base | Embedding settings | Use **Rebuild base** and check the new copy with **Recall Test** |
| 409 `embedding_busy` | Indexing is still running | Pipeline | Wait for indexing to finish before enabling embeddings |
| 409 `embedding_source_missing` | Text or originals are unavailable for backfill | Documents in the affected base | Restore or reimport missing sources and enable embeddings again |
| 409 `conflict` | Same-name file and a keep/replace strategy was not chosen | Import dialog or job error | Retry with `conflict: "rename"`, `"replace"`, or `"keep"` |
| 404 `not_found` on a document | Deleted, private, or ACL-hidden | Base and account; `GET /knowledge/bases` | Confirm ownership and ACL; a hidden document is intentionally indistinguishable from missing |
| `document_generation_target_missing` in an import error | Base or document row disappeared during ingest | Base still exists? Was it deleted? | Retry the import; do not delete during import |
| `ocr_incomplete` | OCR could not verify every scan or returned an invalid result | Worker status and source page count | Verify the OCR installation or use MinerU, then rebuild |
| `ocr_busy` during import | Local processing queue is full or the OCR installation is changing | Active documents and installation status | Wait for installation or processing to finish and retry the document. Reduce `importConcurrency` if the import queue repeatedly fills. |
| 429 `ocr_busy` opening a citation | The separate page recognition queue is full | Open citation requests | Let those requests finish and retry the page. |
| 409 `ocr_busy` when changing the OCR installation | A request or another installation change is active | OCR worker and installer status | Wait for the active operation to finish before retrying installation or removal. |
| `busy` | Processor queue or MinerU deployment has an operation in flight | `/knowledge/processors/managed/status`, active imports | Wait for the operation, then retry |
| `model_not_downloaded` or local model load error | Model files absent or runtime failed | Local Models status and message | Download the model; if files are present, restart or check the runtime |
| `embedding dimension mismatch` | Base vectors were built with a different model | Base stats and embedding model | Restore the previous width or rebuild using a distinct model ID or endpoint |
| `Import was interrupted by a shutdown` | `resumeInterruptedOnStartup` was off or recovery was skipped | Startup log | Reindex local documents. For delegated AD imports, follow [the recovery steps](#77-recovery-from-an-interrupted-import) |
| `Index incomplete` | The plugin found documents eligible for automatic repair | Pipeline panel and import state | Wait for the import to finish; then Rebuild missing chunks |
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

In `authMode: none`, the knowledge API needs no plugin cookie, but it is a trusted-local surface: every request must arrive from a loopback peer with a loopback `Host` (`localhost`, `127.0.0.1`, or `::1`, optional port), which blocks DNS-rebinding pages. A same-host reverse proxy that keeps its external Host must rewrite it to a loopback name or list the exact `host[:port]` in `DSH_KNOWLEDGE_TRUSTED_HOSTS` (comma-separated). All authentication modes require `x-dsh-knowledge-management: 1` on non-GET requests. The panel sends it automatically. Include the header on direct API calls, including sign-in.

**Signed-in Knowledge client.** For the Python examples in sections 4–6,
start with the [runbook client](it-runbook.md#use-the-api-from-an-integration).
Set `KB_ORIGIN` to your trusted origin. Use the account with the permissions
listed for the operation. Replace the search example inside `try` with the
chosen snippet, indenting it four spaces. Keep the login, cookie jar,
management header and `finally` block. The client signs in through
`POST /knowledge/auth/login` and signs out when finished. A DSH launch
cookie alone does not sign you in to Knowledge.

**DSH Web Remote.** The following cookie is for the DSH session RPC examples.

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
  -H 'x-dsh-knowledge-management: 1' \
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
| `queries` | Up to 16 input strings of at most 2,000 characters each. Search combines the main query and the first three distinct alternatives using reciprocal rank fusion. It skips blanks and duplicates after trimming and comparing case-insensitively. |
| `baseId` | One nonempty base ID. Sending it together with `baseIds` returns HTTP 400. |
| `baseIds` | An empty list matches nothing. Omitting both base fields searches all bases visible to the caller. Chat tools use the enabled selection. |
| `topK` | 1 through 50 |
| `mode` | `auto`, `hybrid`, `vector`, or `lexical` |
| `threshold` | Vector cosine or rerank score threshold |
| `mmr` | Enable or disable MMR when vectors are available. Set `mmrDiversity` above zero to enable it. Lower positive values favor variety and 1 removes the similarity penalty. |
| `filter.docIds`, `filter.excludeDocIds` | Document allow or deny list |
| `filter.titleIncludes`, `filter.titleExcludes` | Title substrings |
| `filter.sourceTypes` | `file`, `text`, `url`, `directory` |
| `filter.updatedAfter`, `filter.updatedBefore` | Inclusive epoch milliseconds. For Graph files these track when different bytes were published locally, so refreshing permissions alone leaves the date unchanged. |

A search across libraries can report `succeeded: true` and an `errorCode` for the same lane. Some libraries returned results while another group failed or lacked an encoder. Check both fields before comparing search settings.

The response carries `query`, `mode`, `scoreKind`, `retrieval` (requested and effective mode, per-lane attempted/succeeded/returned counts), `total`, `reranked`, optional `rerank` diagnostics, optional `acl` diagnostics, `elapsedMs`, and `hits`. A hit has `chunkId`, `docId`, `baseId`, `documentTitle`, `heading`, `index`, `text`, `score`, optional lane scores, `sourceSpans`, and an optional `contextWindow`.

A live lexical query in this environment returned `result.ok: true`, a top hit, and `reranked: true` because a local reranker was configured. That is a useful reminder that the retrieval mode and the reranking stage are separate.

### 9.4 Tool naming and access

Ask in your own words. You can also follow up on an answer with “Can you do some deep research?” When the model calls the research tool, the chat shows “This will use one credit.” Choose **Confirm** to start or **Cancel** to continue with ordinary search without using a credit. Only completed investigations count. No answer within three minutes leaves the request unconfirmed. Once you confirm, research has up to five minutes and 16 model decisions to verify the answer.

Choose your chat model in Harness. For deep research, choose one that supports tool calls. The plugin no longer installs a fallback chat model.

Closing the last page viewing an ordinary web chat stops its active answer after a short reconnection window. In the default indexing server mode, **Deep research** continues when you close the page. In Harness mode, planning pauses after the configured delay. Return to the same chat before the five-minute deadline. See [role setup and source storage](it-runbook.md#separate-the-chat-and-indexing-servers). Expand **Called tools** and **Deep research**, then open a step to read its search and results. Use **Stop** to cancel explicitly. The server must stay running.

The model places citations beside claims. If it writes a quote followed by a filename such as “Commissioning.pdf, note 08”, the plugin looks for those words in the passages returned for this answer. A unique match turns the filename into a link to the right page. If the words are missing or ambiguous, the filename stays plain. This applies to new replies. Saved answers are unchanged.

The plugin builds **Sources** at the bottom from the linked evidence gathered for this answer. Each file appears once. **Cited** means the answer linked to it. **Also retrieved** lists other documents the search returned, which may include older drafts or unrelated matches. Files that were only listed in a folder are excluded. If every file was cited, you see a single list.

Click the **filename** for the highlighted internal copy or **↗ original** for the highlighted PDF. Both open in the sidebar, in separate tabs. If a quote cannot be matched, the page opens without a highlight. You can scroll through the whole document. On scans, the boxes follow recognized words and can be slightly offset. In saved replies, a plain bracketed filename in the source list can reuse a matching link from the same answer. If several passages match a name, use the inline link beside the claim.

Each completed investigation counts once per chat turn. If the usage log is unavailable, the indexer retries twice with the same run ID. If recording still cannot be confirmed, the answer remains available and a warning appears in the research steps. The admin count may be incomplete. A credit is a usage count with no spending limit. Incomplete or stopped investigations do not count. Administrators can open **Usage** to see completed runs, distinct signed-in users, per-user activity and runs without a confirmed user. Anonymous runs never add to the distinct user count.


The combined installation registers the 17 tools in the table below.
The split bridge offers five of them. Browse with `knowledge_list_bases`
and `knowledge_list_documents`. Use `knowledge_search` with `query`, optional
`baseId` or `baseIds` and `topK` from 1 to 8. When no requested base is visible,
the search returns `No visible libraries.` For one passage, pass `documentId`
and a zero-based `index` to `knowledge_read_document`. Use `knowledge_research`
for multi-step investigations. The bridge returns text and omits file paths.

To investigate a question across
documents, ask for **deep research** in Harness chat. Choose a tool-capable
chat model first. The embedding model ranks passages. The chat model decides
what to look up next and writes the response. See the [worked prompt and limitations](search-guide.md#asking-for-a-deeper-search).

| Tool | Purpose |
| --- | --- |
| `knowledge_research` | Plan, follow leads, check quotations and return findings and gaps |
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

The following access rules and error messages apply to the combined installation.

- All tool calls require the Knowledge invocation switch to be on. When it is off, every call fails with `knowledge base invocation is turned off; enable it in the knowledge panel first`.
- A base outside the enabled scope fails with `knowledge base "<id>" is not enabled`.
- In `authMode: ad`, write tools are denied. The call fails with `knowledge changes are disabled for model tools in AD mode; use the signed-in knowledge panel`.
- `knowledge_delete_base` and `knowledge_delete_document` ask for a one-shot user approval. With no approval channel, the tools runtime fails closed.
- An SMB base that is not shared fails in a ticketless tool context with `knowledge base "<id>" requires a signed-in user with file-server access; search it in the Knowledge panel`.

The combined installation uses different tool parameters and HTTP fields. Its `knowledge_search` tool accepts `query` or `userMessage`, `keywords`, `extraQueries`, `baseIds`, `topK`, `mode`, and the filter fields. It returns a rendered text block plus structured citations in the structured-output path. Use the tool schema rather than the HTTP request type when extending an agent.

### 9.5 Custom endpoints and source layout

The knowledge service is exported from `src/knowledge/index.ts` and from the package subpath `dsh-knowledge/knowledge`. The package also exports `dsh-knowledge/tool-knowledge` and `dsh-knowledge/client`.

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

React, React DOM and jsdom are pinned development dependencies. Missing
browser test dependencies fail the suite. Linux skips the Windows path-casing
regression. The real Kerberos test is opt-in and requires its disposable
domain, test users and share. Never supply production credentials to tests.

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

### 9.8 Verify corpus completeness

Use a folder containing only the source files you expect to be searchable
with vectors. The read-only check compares source paths, SHA-256 digests,
declared counts and actual chunk rows. It rejects missing, duplicate,
changed or deleted sources, unfinished or empty indexes and absent vectors.
Both `verify-corpus.mjs` and `verify-index.mjs` fail when a parser explicitly
reports partial coverage (`partialDocuments`), even if every stored passage
has a vector. The corpus report lists up to five affected paths in `partialSample`.
`unknownCoverage` counts files without a definite coverage result, including
built-in parsers that cannot confirm every page. This count alone does not
fail the checks. Inspect a sample against the originals before relying on a
scan or a long document.

Each vector must be finite, normalized within 0.002 and the expected width.
Other bases and paths outside the chosen folder are ignored. Supply the full
expected `embeddingModel` key from the trusted run report, including the
fingerprint. The check rejects untagged vectors and keys from other encoders.

```sh
node scripts/verify-corpus.mjs "/path/to/articles" "$BASE_ID" "$DSH_HOME/storages/knowledge-chunks.sqlite" 1024 "$ENCODER_KEY"
```

With `DSH_KNOWLEDGE_EXPECTED_ENCODER` set instead of the fifth argument, the third and fourth arguments can be omitted when `DSH_HOME` is set and the profile
uses its default database path. Pass the actual database path for a custom
`chunkStorePath`. The default width is 1,024 float32 values. Pass a fourth
argument for other models. Use [the hardware benchmark](performance.md) for timing.
