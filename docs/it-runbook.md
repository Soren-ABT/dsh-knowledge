# Operating the Knowledge plugin

The [architecture map](architecture.md) identifies the owner and contract of each processing stage. This runbook takes an IT operator from an empty test profile to a verified deployment. It also explains what the plugin can establish during an investigation. Keep the live service on its approved release until the staging checks and your change approval are complete.

## Upgrading from bundled chat

Select and test a chat model in Harness before removing the old `localChat` option from the Knowledge profile. Use a model with tool support for research. The plugin no longer starts a chat server or downloads chat weights. Keep the existing embeddings and OCR configuration. Switching chat models does not require reindexing.

## Protect local data and verify restores

Use one writer per store. Keep the profile and local database on filesystems that support hard links within a directory. The plugin uses them to publish ownership and recovery records.

Use a private service account. Restrict access to the whole profile, backup location, model cache and custom storage paths. New SQLite files, originals and parsed artifacts on POSIX systems are created with owner-only access. The plugin leaves existing permissions and administrator-owned parent directories unchanged. Check older files separately. Use equivalent account permissions on Windows.

If startup reports a missing base or mismatched database, stop that profile and restore the catalog, database, ownership records, jobs and originals from the same snapshot. A partial catalog can have valid entries and still omit an entire library. Keep the original filename and verify document counts and a known citation in an isolated profile before reopening access. Never delete an ownership record to bypass a mismatch.

Saved directory imports and reindex jobs require the original absolute
`DSH_HOME` and chunk database path. A relocated restore leaves those jobs
pending in the original profile. Check the startup log and [restart work
after relocation](USAGE.md#76-backup-and-restore) after verifying bindings.

### When orphan cleanup stops

A warning about excess orphaned files or chunk sets means the plugin left
that whole set alone. For example, with one document and 51 unreferenced
files it keeps all 51. Repeated restarts will keep reaching the same limit.
There is no supported force-delete switch.

1. Save the warning, counts, plugin version and time of the last known good
   import. Stop writes and shut down the affected profile during maintenance.
   Take a [complete backup](USAGE.md#76-backup-and-restore), including external
   paths. Keep one untouched copy.
2. Inspect a second offline copy. From the plugin directory run
   `node scripts/verify-index.mjs "/path/to/copied/knowledge-chunks.sqlite"`.
   Compare document counts with the inventory before the incident. The
   `orphanChunks` field counts individual rows, while the warning counts
   document IDs. The script also reports missing vectors, expected on
   keyword-only bases. It cannot verify raw files, pending snapshots, Graph
   publication or the host catalog.
3. If metadata is missing or counts changed unexpectedly, restore a complete
   known-good snapshot into an isolated profile. Check source bindings, sample
   documents, searches, citation originals, access restrictions and pending
   jobs before scheduling a production restore. Check for changes since the
   snapshot so that a rollback does not silently lose newer work.
4. If the inventory agrees but the warning remains, or there is no good
   snapshot, preserve the backup and escalate to the plugin maintainer with
   the counts and redacted diagnostics. Leave the originals and database
   rows intact. A staged import may still require those files.

## Install into a separate profile

Allow extra time on first open of an existing library. SQLite builds partial
indexes for malformed vector data in published passages and checkpoints.
An empty value, a non-binary value or a byte count incompatible with float32
is treated as missing. Text is preserved. Reindex affected documents and
check vector counts again before enabling vector-only search.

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

1. Select a distinct `DSH_HOME`, profile name, loopback port, and storage locations for staging. Record the target plugin commit and package version. A version string by itself can identify more than one development build.
2. From the reviewed checkout, install the locked dependencies, build, and verify the packed artifact. The [installation reference](USAGE.md#1-install-and-first-boot) lists the host requirements and exact pnpm build permissions. The installer preserves the profile’s existing build decisions and rejects conflicts.
3. Install the reviewed archive into the chosen profile. Set authentication in its `cordis.patch.yml` before admitting users. The example uses environment variables so you choose the profile and port explicitly. Use a fresh archive name. The verifier refuses to overwrite a file, prints the SHA-256 of the verified package and passes that digest through the shell to the installer. Record the printed digest with the commit.

```sh
set -eu
: "${DSH_HOME:?set an isolated staging home}"
: "${KB_PROFILE:?set the staging profile}"
: "${KB_PORT:?set a free staging port}"
export DSH_HOME KB_PROFILE KB_PORT
pnpm install --frozen-lockfile
npx tsc --noEmit
node build.mjs
KB_ARCHIVE="$PWD/dsh-knowledge-$(git rev-parse --short HEAD).tgz"
KB_ARCHIVE_SHA256=$(node scripts/verify-package.mjs --output "$KB_ARCHIVE")
export KB_ARCHIVE_SHA256
printf '%s  %s\n' "$KB_ARCHIVE_SHA256" "$KB_ARCHIVE"
sh scripts/install-plugin.sh "$KB_PROFILE" "$KB_ARCHIVE"
dsh --profile "$KB_PROFILE" --port "$KB_PORT" --no-open
```

4. The installer checks the profile dependency, installed package name, resolvable `dsh-knowledge/knowledge` entry and every file in the selected archive before enabling the bundles. If a check fails, inspect the staging profile and CLI output before starting it. Open the Harness URL from the staging host log. Open **Knowledge**, check setup status, import a harmless known document, and open one citation. Select a sample with a page image as well if OCR is required. Verify vector searches separately from word searches.
5. If text can leave the host only under certain conditions, review embedding, reranking, OCR, remote source, and notification endpoints before importing sensitive files. A remote embedding service can receive the input passage. A remote reranker can receive the query and shortlisted evidence. A remote document processor can receive the source file.

A model operator can supply a public HTTP endpoint. The plugin connects directly to a validated address for that operation. A deployment that requires a forward proxy should have a settings administrator configure the approved model service. A cross-origin processor upload or result also needs direct connectivity to its approved storage host.

## Sign-in and AD administration

Restarting ends all AD sessions. Normal sign-out or session disposal removes the Kerberos cache. A crash can leave temporary `kb-ad-*` directories behind. Exclude them from backups and check that no active session uses them before removing stale directories.

**Trusted local** (`authMode: none`) gives the trusted loopback user full control. **Local administrator** (`local`) uses a scrypt-protected password. Bootstrap from loopback with the one-time setup token from the service log. Rotating the password revokes existing local-admin sessions. **Active Directory** (`ad`) uses Kerberos to authenticate and the Samba backend to read current group membership. The Harness URL token and the plugin session cookie have separate purposes. A host token alone does not grant a reader’s SMB access.

For AD, start with the [configuration and policy examples](authentication.md). Use a service account for running the host, protect configuration and storage at the OS level, configure DNS and time synchronization, and verify that Kerberos, LDAP and encrypted SMB work against your own domain. The reader authenticates with their own ticket. Configure TLS and a trusted proxy for users connecting over the network. Keep local runtime management bound to loopback.

| Permission | What it is for |
| --- | --- |
| `read` | Required to open the Knowledge panel, including for operators. Open permitted bases, run searches and read citations. A reader can create their own private base and upload to it. |
| `sync` | Run authorized source imports and rescans. A delegated operator needs a mapped SMB source and access to its files. AD administrators also need `sync` to reindex live paths. A `settings` administrator with document access can use `mode: "rechunk"` to rebuild from saved text without rereading the source. |
| `settings` | Manage service and base settings, sharing, limits, usage, and processing controls. Private-base ownership and source rules still apply. |
| `models` | Use permitted model and processor operations. Some installation and infrastructure actions also require administrative or loopback access. |
| `policy` | Inspect the configured role policy. IT changes mappings in the protected policy file. |

**Local Models panel.** Model inventory and Ollama controls require `models`.
Cache, managed OCR and MinerU controls need `read` and `settings` in this
panel. Enter a permitted public Ollama endpoint if you have only model
management access. Explicit loopback and private endpoints also require
`settings`. The panel refreshes permissions after sign-in changes. Without
`models` the retrieval settings panel skips model discovery and the optional
dimension probe. Check the configured embedding dimensions before importing.

Grant the permissions each group needs. A new sign-in looks up directory membership. Editing the plugin's group-to-role mapping file requires a plugin reload or planned profile restart to read the new policy. For urgent removal, disable the account in Knowledge to revoke its sessions before waiting for normal expiry. Review authenticating accounts, group mappings, and example allow/deny cases after changes. For a migration from account names to stable AD SIDs, follow the [legacy identity mapping procedure](authentication.md#existing-domain-accounts) before opening private bases.

**File access.** Set the SMB server, share, prefix and canonical local mount to the same source. Folder mode checks the containing directory. Enable `verifyFiles` for per-file access and verification of the indexed content digest. Successful checks can be cached briefly. Missing credentials, a denied path, an unavailable verifier, or an unverified source must not be treated as permission. A delegated import interrupted by logout or restart waits for the original account and verifies the source again. After Pause all, delegated file imports and reindexes recheck the named file and its digest before sending retained content to a processor or embedding provider. A check is valid for up to one minute within a processing session. If access is denied or cannot be verified, processing stops. An already submitted provider request may finish. Administrator host imports and reindexes can resume from the snapshot captured before the pause. Run a fresh scan to pick up edits made during the pause.

**Sharing.** Marking a base available to everyone publishes it to authenticated readers. For valid bound sources, this can bypass per-file SMB or Graph checks. A missing, mismatched, or reconciling Graph drive remains withheld. The chat tools use a separate service identity and do not inherit the panel user's Kerberos ticket. Avoid publishing restricted material simply to make it appear in chat. For Graph tenant consent, drive identity, and permission synchronization, use the [SharePoint guide](sharepoint.md).

## Plan first-run downloads

Check the [setup banner](USAGE.md#16-expected-setup-banner-and-readiness)
on first launch. The packaged bundle downloads configured local search
models and starts managed OCR installation on a supported new library.
Use `autoInstallOcr: false` to opt out of first-run OCR. A manually assembled
service entry defaults to false. To suppress all startup downloads, set
`DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS=1` in the service environment.
Explicit setup and indexing may still fetch missing components. Pre-stage
models and enforce network policy for offline systems.

## Separate the chat and indexing servers

A single profile can run all three standard entries. For separate roles, install the same package version in two DSH profiles. Check the effective profile after applying patches. If the installer added the standard entries to both, remove those entries from the chat profile first. Place the following entries under `- insert:` in the respective profile patch. Preserve the other provider and host settings.

**Indexing profile**

```yaml
- insert:
    - id: knowledge
      name: dsh-knowledge/knowledge
      config:
        externalOriginals: true
        researchPlacement: indexer
        researchDisconnectSeconds: 15
    - id: tool-knowledge
      name: dsh-knowledge/tool-knowledge
```

Set the indexing account, authentication, storage, directory bindings, embedding provider, OCR and optional reranker here. The example shows only the role settings. Finish access configuration before making it available to users. Restrict the indexer's own DSH interface to its operators.

**Harness profile**

```yaml
- insert:
    - id: knowledge-bridge
      name: dsh-knowledge/bridge
    - id: ui-knowledge
      name: dsh-knowledge
```

Use these service environment variables. The socket transport requires Unix. Windows users can run a combined profile.

| Service | Variable | Example |
| --- | --- | --- |
| Both | `DSH_KNOWLEDGE_PUBLIC_ORIGIN` | `https://research.example.org` without a trailing slash. Both sides must agree. |
| Indexer | `DSH_KNOWLEDGE_SHARED_HARDWARE` | Set to `1` only when the two profiles share a CPU and GPU. Leave unset on separate machines. |
| Indexer | `DSH_KNOWLEDGE_INDEX_SOCKET` | `/run/kb-index/index.sock` |
| Harness | `DSH_KNOWLEDGE_BRIDGE_SOCKET` | `/run/kb-chat/index.sock` |
| Indexer | `DSH_KNOWLEDGE_RESEARCH_PROVIDER` | Provider ID registered in the indexing profile |
| Indexer | `DSH_KNOWLEDGE_RESEARCH_MODEL` | Tool-capable model ID registered with that provider |

1. Give each socket a private parent directory owned by its service account with mode `0700`. Use an absolute path of at most 103 bytes. Create the directories before startup. On one host with one service account, use the same path. On separate hosts arrange an authenticated, encrypted tunnel forwarding the Harness socket to the indexing socket. The plugin provides neither a network listener for this link nor the tunnel.
2. Route `/knowledge/` and its descendants directly from the public origin to the indexing profile. Route the rest, including the chat WebSocket, to Harness. Preserve the configured origin and browser request headers. Support streaming and disconnects. Set timeouts to cover approval and a five-minute investigation. Enforce sign-in at both destinations. Never publish a trusted local profile as a shared service.
3. Open **Knowledge** at the public Harness address and import documents there. The browser sends the upload through the `/knowledge/` route directly to the indexer. Ordinary Harness attachments follow the host's own upload path. Configure the host separately if those must be disallowed. Harness receives the question, metadata, selected passages, model output and step history. Its transcripts can contain sensitive material. Chat tools operate as the service identity. Browser sign-in does not delegate AD credentials to the model.
4. Verify an allowed and a withheld document in both the browser and chat. Check the two citation links in the browser network panel and verify only the indexing service handled document requests. Stop the staging tunnel and verify explicit searches report unavailability. Restore it and start a new turn. Inspect the profile logs if the socket directory, origin or model route fails validation.

When the profiles share hardware and you enable the setting above, a local model request in a connected chat turn parks the bulk CPU and discrete GPU embedding lanes. Check the worker panel during a local turn. They should resume after the last local turn goes idle or disconnects. Remote model calls leave indexing alone. For other clients, use `POST /knowledge/embeddings/interactive` and pair each active period with a release.

The bridge fetches current usage guidance with each prompt assembly. Disabling knowledge or turning off usage guidance for every selected base removes that guidance. A disabled or empty selection cannot request confirmation for research. If the indexer exits abruptly, it can reclaim its own inactive socket on restart. A live listener or another kind of file at the same path blocks startup of the connection. Check the indexer log before testing chat.

### Keep originals at their source

Enable `externalOriginals` in the indexing service config for new tracked file imports and supported SharePoint or OneDrive items. The indexer stages bytes for processing and recovery, then retains the reference, digest, extracted text, vectors and available geometry. Uploads and existing managed copies can still occupy local space. This option does not migrate the archive or remove backups.

External downloads share the viewer’s byte budget. Its size follows `DSH_KNOWLEDGE_SOURCE_BUFFER_MIB` (512 MiB by default). Lowering that setting after import can prevent opening larger originals. Allow memory for concurrent indexing as well.

Opening an external original requires the source to be online. The indexer checks the retrieved bytes against the indexed digest. A changed or unavailable file can leave the original viewer unavailable while authorized indexed text remains searchable. Check the source binding, run a fresh scan or sync, and cite the new revision. Schedule permission synchronization separately. A matching digest does not establish current directory membership.

## Enable model-directed research

Install the `tool-knowledge` entry alongside the service. In Harness, choose
a chat model that can call tools. Enable Knowledge and select the intended
bases. The model used to embed a question is independent of the chat model.
Test with a harmless file and the [deep research prompt](search-guide.md#asking-for-a-deeper-search).
Ask for a quotation, open it, and compare the answer with the source.
Repeat with a restricted file and confirm the chat cannot read it.

The chat model provider receives the question, checklist, search terms,
titles and passage excerpts. Configured embedding and reranking providers
also participate in search. Use providers approved for the collection.
After confirmation allow up to 16 decisions, 12 distinct searches and five minutes. Each decision can generate up to 8,192 tokens. In the global **Deep research** setting, choose the indexing server for background planning or Harness for the current chat model. The foreground assistant writes the answer in either case. A combined profile uses the active model if both indexer model variables are absent. A separate indexer needs its own model for background planning.

Configure the provider and inference engine to agree on their supported context windows. The staging profiles use 65,536 tokens for indexing decisions and 1,048,576 for chat. A declared window does not increase an engine's actual capacity. Harness planning suspends model calls after the last viewer leaves for `researchDisconnectSeconds` (0–300, default 15). Reopening the chat retries the interrupted decision while the deadline still runs. Background planning continues with the page closed. Both services and the private connection must remain available. Explicit Stop cancels the investigation. Only complete investigations count in **Usage**. There is no credit balance.

 Provider billing and retention policies apply. The workflow has
no separate login or browser ticket. AD visibility is the same as for the
other read-only chat tools. Enabling a base for chat can expose its content
to every user of that profile who is allowed to use those tools.

Inspect the `knowledge_research` result in the tool transcript for the plan,
queries, quoted passages, IDs and unresolved questions. Treat the transcript
as sensitive. The plugin keeps the working evidence in memory for that call.
The host may retain messages and tool results. This is a chat workflow.
`POST /knowledge/search` runs ordinary retrieval and does not start a model
investigation. If tool calls fail, check model support, availability, selected
bases and permissions. Try separate ordinary searches. In a combined profile
you can also request fixed multi-round search with `depth: "deep"`.
Cancel a stalled chat turn before retrying.

## Remove a managed OCR installation

Use **Local Models** to check the full install directory. Confirm removal
only for the installation you intend to delete. This removes the managed
directory, including its models. Legacy installations remain in place.

API clients with settings permission first call `GET /knowledge/ocr/install-status`.
A cancelled install can leave a partial model cache. When `removable` is
true, the plugin recognizes its directory even if `managed` is false. The
latter means there is no ready managed release. Use **Remove incomplete OCR
installation** to clean up those files in the panel. For API removal,
check the directory and copy `root` and `revision` from that response into
the JSON body of `DELETE /knowledge/ocr/remove`. Include the management
header. If the status has no revision, removal is unavailable. On HTTP 409
stop and review the current status. A different path or a replacement
release needs its own confirmation.

## Recover a changed directory mount

If a scan reports a replacement or unmounted directory, stop scheduled imports
and verify the volume, canonical path and expected files on the server.
Reconnect the original volume and retry first. Reparse checks the saved
mount even when you select only one child file. A directory-wide reparse
also checks the storage limit of each file’s payer. A matching path alone cannot
prove a drive is online. For older bindings and intentional replacements,
back up the base and confirm the directory source again, even when the path
has stayed the same. In AD, use an account with both `settings` and `sync`. Send
`POST /knowledge/bases/{baseId}/source-path` with the headers and session
below and a JSON body such as `{"sourceId":"directory-id","path":"/srv/manuals"}`.
Use the bound directory's document ID. **Confirmation can remove indexed
items missing from the new tree immediately**, including files below nested
mounts. Inspect the sync result before scheduling another scan. After a
partial move, verify all child mounts before confirming again.

## Track changes and verify completion

### Operation receipts

To track a document rename, deletion, import, drive sync, export, bulk reindex or restore, include a new `operationId` in the JSON body
of any of these requests.

- `POST /knowledge/import`
- `POST /knowledge/bases/{baseId}/files-batch`
- `POST /knowledge/bases/{baseId}/import-path`
- `POST /knowledge/bases/{baseId}/documents`
- `POST /knowledge/bases/{baseId}/directories`
- `POST /knowledge/bases/{baseId}/sharepoint/sync`
- `PATCH /knowledge/documents/{documentId}` with a `title`
- `DELETE /knowledge/bases/{baseId}`
- `DELETE /knowledge/documents/{documentId}`
- `DELETE /knowledge/documents` with the selected `ids`
- `POST /knowledge/documents/reindex`
- `POST /knowledge/bases/{baseId}/restore`
- `POST /knowledge/bases/{baseId}/export` with `directory` and a fresh `exportId`

For deletions, preserve the JSON request body through the reverse proxy. The
receipt records the result, including the removed document and root counts for
bulk deletion. Existing recursive confirmation and revision checks still apply.
If confirmation is lost, check the receipt and current inventory before retrying.

For an [export](USAGE.md#export-one-base), keep both IDs. The job can continue
during a browser outage. Check the original receipt before starting another job.
Use `POST /knowledge/bases/{baseId}/export/cancel` with the matching `exportId`
while `exporting.cancellable` is true. A stopped job records `cancelled` with
code `export_cancelled` and HTTP status 409. A completed receipt includes
the archive path and checksum even if `cleanupPending` is true. Check the
export journal on the next indexer startup if cleanup was deferred.

Use the same ID format as for moves below. If the response is lost, keep the same account
and grants and query `GET /knowledge/operations/{operationId}`. The status
and retention rules below apply. A single document receipt includes only
its ID, title, chunk count and any skip flag. A path receipt includes
the outcome and counts, up to one diagnostic and one failed item.
An administrator's drive receipt includes the totals with an empty `items`
array. The original response carries the full listing. An owner without
`settings` receives only the completion flag. A completed upload can still
have background indexing pending. Allow a running operation to finish after resume.

For a tracked bulk reindex or restore, losing the connection does not
cancel the operation. The panel follows a running receipt even through a
long pause. Keep the initiating session active. A restore rechecks access
before publishing the new base. Its receipt returns the new `id` and `name`.
A bulk receipt includes totals and at most one failed item. If a restart
clears the receipt, inspect the base list and document status before retrying.

If the server is already paused, it can return HTTP 409 before reading
the body of `/import` or a base's `documents`, `files-batch`, `import-path` or
`source-path` request. The server never saw the operation ID, so a lookup
returns `unknown`. If tracking started before the pause rejection, the failed
receipt includes `status` 409 and `code` `processing_paused`. The browser keeps
the current folder item for continuation after resume. If a response was lost
and the result is unknown, inspect the document list or last drive sync before retrying.

### Verify Graph publication

Run this check for each SharePoint or OneDrive base before release. Use an
administrator account with `sync` and `settings`. Run
`POST /knowledge/bases/{baseId}/sharepoint/sync`. Continue a truncated pass
with a new operation ID for each new request. Inspect partial results and
resolve any failures. Require `deltaCommitted: true` and `failed: 0` on the
final response. Check a known file with an authorized reader account.
The SQLite row check (`scripts/verify-index.mjs`) cannot confirm publication.
A nonzero `partialDocuments` count fails verification. `unknownCoverage`
reports documents whose extraction coverage is unconfirmed. See
[the corpus checks](USAGE.md#98-verify-corpus-completeness) for details.
A full scan can withhold the mirror across several runs even when all stored
rows have vectors. An owner’s completion flag alone cannot confirm this step.

### Confirm folder deletion

Preview a folder with `GET /knowledge/documents/{id}/delete-impact`. For
multiple selections, use `POST /knowledge/documents/delete-impact` with
`{"ids":["folder","leaf"]}`. The batch preview counts selected descendants
only once. Review the totals before proceeding. A recursive DELETE requires
`recursive: true` and a `revisions` object in its JSON body. Map each
previewed root ID to its returned `revision`. For a bulk DELETE include
the original `ids` as well. A change to a subtree invalidates its confirmation.
After HTTP 409, obtain a new preview and confirm it again. Use one base
per request to keep the confirmation and deletion under one write lock.

### Move receipts

For `POST /knowledge/bases/{baseId}/source-path` and `POST /knowledge/local-models/migrate`,
you can include a fresh `operationId` in the JSON body. Use a random UUID
or 16 to 80 ASCII letters, digits, underscores or hyphens. The POST still waits
for completion. If its response is lost, sign in as the same administrator
with `settings` and call `GET /knowledge/maintenance/{operationId}`. Check
`value.state`. Wait on `running`, read `value.result` on `completed` and inspect
`value.message` on `failed`. A partial directory move can save the root even
when some files fail.

The server remembers up to 128 completed results for up to 15 minutes, subject
to a size limit. It rejects a reused ID while it holds the entry. A restart,
expired entry, different account or request rejected before tracking can return
`unknown`. Inspect the current source and scan result or the configured cache
before retrying. The ID grants no permissions.

## Use the API from an integration

The plugin is served under `/knowledge` on the Harness origin. A normal JSON response has `ok` and either `value` or `error`. Check the HTTP status as well. Raw downloads and page images return bytes. All non-GET requests, including login and search, need `x-dsh-knowledge-management: 1`. Browsers must send them from the same origin. An authenticated client must retain its own session cookie. Keep credentials and cookies out of command-line arguments and logs.

This read-only library example signs in, lists visible bases, searches one base and signs out. Set `KB_ORIGIN` to your own trusted HTTPS origin, or to an isolated loopback HTTP listener. It keeps the password prompt and cookies in memory.

```python
import getpass, http.cookiejar, json, os, urllib.parse, urllib.request

origin = os.environ["KB_ORIGIN"].rstrip("/")
url = urllib.parse.urlsplit(origin)
if url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1", "localhost"}):
    raise ValueError("Use HTTPS for a remote installation")
client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def call(path, body=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(origin + "/knowledge" + path, data=data, method=method,
        headers={"Content-Type": "application/json", "x-dsh-knowledge-management": "1"})
    with client.open(request, timeout=60) as response:
        result = json.load(response)
    if not result["ok"]:
        raise RuntimeError(result["error"]["code"])
    return result.get("value")

mode = call("/auth/status")["mode"]
if mode != "none":
    call("/auth/login", {"username": input("Account: "), "password": getpass.getpass()})
try:
    bases = call("/bases")
    if bases:
        base = bases[0]
        answer = call("/search", {"baseId": base["id"], "query": "receipt", "mode": "auto", "topK": 3})
        print(base["name"], answer["retrieval"]["effectiveMode"])
        for hit in answer["hits"]:
            print(hit["documentTitle"], hit["docId"], hit["chunkId"])
finally:
    if mode != "none":
        call("/auth/logout", {})
```

A `401` generally calls for sign-in. A `403` can indicate missing permissions or a missing request header. A protected resource may return `404` to avoid disclosing its existence. A throttled login returns `429`. Inspect the structured error code and the effective search method before retrying. The [HTTP reference](FEATURES.md) lists route-specific permissions, inputs, limits and errors. The [developer integration guide](USAGE.md#9-developer-integration) distinguishes this API from Harness session and tool RPC.

## Evaluate retrieval in a test profile

The packaged evaluators support trusted-local mode (`authMode: none`) on an
isolated loopback profile. They do not sign in to local accounts or AD.
Keep production authentication enabled. For an authenticated installation,
use the signed-in API example above to exercise search under a test account.

Set `DSH_URL` to the test service origin. Copy `scripts/eval-questions.example.json`
or `scripts/eval-rag.example.json` outside the package. Each question needs
a nonblank `query` and an `expect` array with at least one nonblank title
string. Matching uses case-sensitive substrings. Use distinctive titles
to avoid giving credit to another file with a similar name. Both tools
validate every row before sending a search. Run `node scripts/eval-retrieval.mjs --file /path/to/questions.json`
or `node scripts/eval-rag.mjs --file /path/to/rag.json`. Use `--base` to select
one library for the entire run. Without it, each row uses its own `baseId`
or searches all available libraries if the field is absent. Both tools reject
blank library IDs. Both accept `--topK` from 1 to 50. It overrides the numeric
`topK` in the file, which defaults to 5. Both report the actual search mode
for each question. To compare modes, run the retrieval script with
`--mode lexical`, `--mode vector` or `--mode hybrid`. It stops without
comparison scores if a requested lane fails, skips an encoder group or lacks
execution details. A provider can fail even when another provider returns hits. Use `--mode auto`
to allow the service to choose. The RAG script also checks each reference
sentence against each passage and its neighboring text. A line wrap counts
as a space. A blank line starts a separate passage. Case, signs and decimals
matter. A reference must end at a sentence or clause boundary. A paraphrase may receive no credit. Neither script evaluates a generated answer.

## Observe, audit and recover

When `cancelCleanupPending` is true, cancellation is unconfirmed even if
`done` and `cancelled` are true. Work has been asked to stop, but the saved
plan could run again on restart. Check profile storage and repeat the same
`POST /knowledge/import-directory/:jobId/cancel` or
`POST /knowledge/reindex/:jobId/cancel` request. Confirm the flag clears in
`GET /knowledge/imports` before restarting.

If a job reports that processing finished but its checkpoint remains, check
free space and write access to the profile. Cancel the saved job to remove
that checkpoint. Published documents stay in place. Verify the job has
cleared before restarting, especially if a repeated OCR call could incur
charges. If the job still has unfinished work, cancellation abandons it.

| Operator question | Where to look and what it establishes |
| --- | --- |
| Which stage is progressing? | `GET /knowledge/pipeline?baseId=…` and `GET /knowledge/processing` show job state, published chunks, vectors, pending work and worker completions. Compare counts over an interval. Allocated GPU memory alone does not prove the device is processing passages. |
| Who signed in? | The administration view and `GET /knowledge/admin/auth-events` expose recorded login outcomes and timestamps to settings administrators. Protect these records as account data. |
| What did an account consume? | `GET /knowledge/usage` and `GET /knowledge/usage/timeseries` expose metered usage. Counts and estimated tokens do not reconstruct search text or document contents. |
| Can I prove who downloaded, uploaded, deleted or shared a file? | The plugin does not maintain a complete immutable event log for those actions. For that requirement, configure your host, access proxy, file-server and Microsoft 365 auditing, log retention, clocks and access controls. Review sensitive URL and credential redaction before retaining logs. |
| Is OCR stuck? | **Idle** means no visible extraction is active or queued. **Waiting** means a document is queued. An animated bar means extraction is active without an estimated percentage. The API omits `active[].progress` when a stage has no percentage. Check the current file, job errors and pause state. |
| Can I temporarily free the accelerators? | Use the panel’s pause-all control or `POST /knowledge/processing/pause`. Wait for `phase` to reach `released` on `GET /knowledge/processing`. While `draining` or `stop_failed`, `paused` blocks new work but workers can still be active. Repeat the pause on `stop_failed`. `POST /knowledge/processing/resume` continues retained work. Some workers load on demand. |
| What do I back up? | During a planned stop, back up the host profile, domain settings, SQLite store, raw originals, parsed artifacts, resume records and any external configured paths as one consistent set. Include the storage ownership receipt and any `knowledge-stores` directories alongside the database. Protect provider secrets and AD mappings. Test restore with an isolated profile before relying on the backup. See [backup and restore](USAGE.md#76-backup-and-restore). |

Before rollout, check a permitted and a denied file using separate test accounts, open a citation from each permitted source type, and confirm private data is absent from another user's results. Exercise a restart, a pause/resume, and an isolated restore. For accelerated deployments, verify the model identity and per-worker completion counters while importing a representative sample. The [performance report](performance.md) gives the tested configuration, rates and limitations. The [verification record](verification.md) identifies which checks used real hardware, Samba, or Graph fixtures. Production tenant consent, local group policy, mounted share permissions, backup locations, and change approval remain site-specific.

An administrator or model operator can read detailed setup and local-model diagnostics. Readers see progress and a general failure status. The API tells shared HTTP caches to leave account responses out of storage.
