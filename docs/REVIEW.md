# dsh-knowledge 0.8.x: review, security findings, and known bugs

Review date: 2026-12-07 13:11 PT · Branch: `ovis-integration` · Package
version: `0.8.1` · Snapshot: HEAD `5ec5372`
(`5ec53727ff8a2c006c3b398a12a7e9055c0a7cd2`) plus a dirty working tree (the
parallel code-review loop was landing changes in `src/` and `tests/`; 29 status
entries at freeze). Findings are statements about that snapshot and **may be
fixed by later commits**. Line numbers can move.

This review is based on source inspection, the repository tests, and the
existing documents. A parallel code-review loop was modifying the same working
tree during the review; several findings (for example citation chunk parsing,
query-worker disposal, Ovis/pdf-worker disposal, and Graph pagination origin
checks) were already being fixed at freeze time. They are retained as snapshot
findings rather than silently dropped.

This review does **not** include a real Active Directory domain, a real SMB3
file server, a live SharePoint/OneDrive tenant, or a Windows OvisOCR3
installation. Claims that depend on those environments are marked **untested**
rather than presented as working behaviour.

See [GUIDE.md](./GUIDE.md) for the user/administrator/developer guide and the
full description of the intended behaviour.

---

## 1. Executive summary

The plugin is a substantial, carefully engineered implementation: durable
bases/documents over DSH storage-domain, a separate SQLite chunk index with FTS5
and float32 vectors, crash-safe generation publication, a robust local-model
lifecycle, chunk-aware citations, and both pre- and post-filter ACL strategies.
The code contains many explicit failure-mode fixes and honest diagnostics.

Release readiness is nevertheless **not green**:

1. **The working tree's targeted test run fails 4 tests** (2 citation, 2
   tool-contract); `typecheck` passes. This is a release blocker until the tests
   and the changed prompt/citation contract are reconciled.
2. **Model-facing tools bypass the browser permission model in AD mode.** A
   ticketless tool call can read internal/shared bases and invoke mutating tools
   (create/add/delete/reindex) without `read` or `settings`; DSH's delete
   approval is the only guard.
3. **The default `authMode: none` is a full-admin, no-login surface.** If the
   DSH listener is reachable beyond loopback, anyone can read/write/delete and
   see provider secrets. The session cookie also lacks `Secure`.
4. **The default SMB ACL strategy is folder-level.** Per-file deny ACLs are not
   enforced unless `verifyFiles: true`; that is documented but easy to miss.
   There is no real-DC/SMB integration test.
5. Several configuration promises do not match the runtime: per-base
   `autoRetrieveMode`, `resumeInterruptedOnStartup`, and `acknowledgeFirst` are
   stored but ignored; `rerankCandidates` defaults to 0 (all) while the
   performance docs claim 12; the panel upload client caps 22 MiB while the
   server/docs advertise 128 MiB.

The most user-visible functional successes in this checkout are the ACL
pre/post-filter paths, citation rendering, automatic-retrieval modes, adaptive
passage count, base grouping/default import, and the retrieval test suite (34/38
targeted tests passed; 72/72 in the auth/auto/SharePoint subset).

---

## 2. Scope and method

- Read: `src/knowledge/**`, `src/tool-knowledge/**`, `src/ui/client/**`,
  `src/runtime/ad/check_access.py`, `cordis.patch.yml`, `package.json`,
  `README*`, `docs/*.md`, tests, benchmark baseline.
- Ran:
  - `pnpm run typecheck` → pass.
  - `pnpm exec vitest run tests/tool-contract.spec.ts tests/acl.spec.ts tests/citations.spec.ts`
    → 4 failed, 34 passed (38), 2 files failed.
  - `pnpm exec vitest run tests/auth-http.spec.ts tests/auto-retrieve.spec.ts tests/sharepoint.spec.ts`
    → 72 passed, 3 files passed.
- Did not run: full `pnpm test`, packed-install smoke, real model downloads,
  real OCR, real AD/SMB/Graph, Windows paths, or multi-process contention.
- No source or test files were modified by this review; only docs/README.
  (The parallel loop independently modified source/tests.)

---

## 3. Test status

> These results are a **snapshot**, not a final release verdict. During the
> review a parallel loop edited the failing citation and tool-contract tests
> (and some source files). The tests were not re-run after those edits; run the
> full suite before release.

### 3.1 Snapshot results

| Command | Result |
|---|---|
| `pnpm run typecheck` | pass |
| `tests/acl.spec.ts` | pass (within the first run) |
| `tests/auth-http.spec.ts` | 3/3 pass |
| `tests/auto-retrieve.spec.ts` | 63/63 pass |
| `tests/sharepoint.spec.ts` | 6/6 pass |
| `tests/citations.spec.ts` | **2 failures** |
| `tests/tool-contract.spec.ts` | **2 failures** |

First targeted run: `Test Files 2 failed | 1 passed (3)`, `Tests 4 failed | 34
passed (38)`, duration ~2 s. Second run: `Test Files 3 passed (3)`, `Tests 72
passed (72)`, ~1.1 s. At freeze, the parallel loop had already changed
`tests/citations.spec.ts` and `tests/tool-contract.spec.ts` to the new
contract; those updated tests were not re-run here.

### 3.2 Failures in detail

1. **`tests/citations.spec.ts` — `originalCitationFor` href now includes
   `&chunk=chunk-1`.**

   Expected:
   `.../raw?inline=1#page=3`
   Actual:
   `.../raw?inline=1&chunk=chunk-1#page=3`

   The current implementation passes `hit.chunkId` to `originalSourceUrl`
   (`src/knowledge/citations.ts`), while the test expects the older URL shape.
   This is a contract drift: either the test is stale or the change was
   unintended. It also intersects with the `parseOriginalSourceUrl` limitation
   in §5.7.

2. **`tests/citations.spec.ts` — rendered `source:` line includes the chunk
   parameter.**

   The renderer is behaving consistently with the new URL, but the test's exact
   string expectation fails. No runtime error; a test/contract update is
   required.

3. **`tests/tool-contract.spec.ts` — the `knowledge:usage` prompt is no longer
   the short "Available knowledge bases: primary, foreign." string.**

   Actual text begins "Before searching or answering, briefly tell the user…"
   and includes base ids and long behavioural instructions. The test asserts
   the older exact string. The working-tree change in
   `src/tool-knowledge/tool-access.ts` is the source of the mismatch.

4. **`tests/tool-contract.spec.ts` — per-base prompt preference test fails for
   the same reason.**

**Impact at snapshot:** the working tree was not release-ready with a red
targeted suite. The failures were contract mismatches, not crashes; the parallel
loop was updating the tests. For a release, run the full suite after the loop
lands and either keep the new prompt/citation contract with updated tests or
revert it.

### 3.3 What the passing tests establish

- ACL folder/file probes, `localRoot` derivation, traversal/digest denial,
  shared bypass, no-ticket fail-closed, cache expiry, and base visibility
  (`tests/acl.spec.ts`).
- AD HTTP filtering of bases, documents, search hits, raw citations, shared
  flip, prefilter, config redaction (`tests/auth-http.spec.ts`).
- Auto-retrieval modes, adaptive count, gates, identifiers, throttling,
  citation toggle, budgets (`tests/auto-retrieve.spec.ts`).
- Graph delta sync, ACL snapshots, drive resolution, token cache
  (`tests/sharepoint.spec.ts`).
- Type-level consistency across the plugin.

The tests use the mock AD backend and a local Graph fixture. They do **not**
prove real Samba/AD or live Graph behaviour.

---

## 4. Findings and risks

Severity: **High** = security boundary, data loss, or release blocker; **Medium**
= incorrect behaviour/performance/information leak requiring some access;
**Low** = UX/docs/hardening.

### 4.1 Top 10

| # | ID | Severity | Finding | Impact | Suggestion |
|---|---|---|---|---|---|
| 1 | KB-01 | **High** | Ticketless model tools bypass per-user permissions in AD and can mutate internal/shared bases. | A chat user can read internal/shared content and create/delete/reindex/add documents without `read`/`settings`; only delete has DSH approval. | Bind tool execution to the agent/user session, enforce `authMode`/permissions in `tools/pre-execute`, and make mutating tools `settings`-only (or disable them in AD mode). |
| 2 | KB-02 | **High** | Default `authMode: none` grants full admin to every HTTP caller; no `Secure` cookie; login sends passwords over whatever transport is configured. | A network-reachable DSH exposes keys, raw documents, and destructive APIs; AD/local credentials/cookies can travel in cleartext. | Bind loopback or require `local`/`ad`; add `Secure` when TLS; document TLS as a hard prerequisite. |
| 3 | KB-03 | **High** | Profiles sharing `DSH_HOME` share the domain, chunk DB, raw/artifacts, and auth mode; a `none` profile bypasses an `ad` profile's ACLs; domain writes are last-writer-wins across processes. | Cross-profile data exposure and metadata loss/corruption; duplicate scheduled work. | One security domain per `DSH_HOME`, or a single profile; add a lock/lease or cross-process version check if sharing is required. |
| 4 | KB-04 | **High** | At the test-run snapshot, targeted tests failed 4/38; typecheck passed. The parallel loop updated those tests at freeze. | The snapshot was not release-ready; contracts need a final green run. | Re-run the full `pnpm test` after the loop lands; require green before release. |
| 5 | KB-05 | **High** | Default SMB ACL check probes the containing folder, not the file; per-file deny ACLs only with `smb.verifyFiles: true`; `smb` coordinates are API-editable by `settings`. | Per-file deny ACLs can be bypassed in the default configuration; a knowledge admin can redirect probes to another SMB endpoint. | Make the default explicit in the UI, encourage `verifyFiles` for sensitive shares, restrict SMB coordinates to deployment-managed config, and add a real DC/SMB integration test. |
| 6 | KB-06 | **Medium** | AD base counts/stats/source info/default-base/groups leak hidden documents, paths, and group names; base stats are not document-filtered. | Readers can infer hidden document/chunk counts, absolute source paths, and group structure. | Compute counts after ACL filtering or omit them for non-settings users; filter `sourceInfo`, default-base, and groups. |
| 7 | KB-07 | **Medium** | Panel client caps uploads at 22 MiB; server body limit is 128 MiB and docs advertise ~96 MiB PDFs; multi-file batches can exceed the server body limit. | Large PDFs cannot be uploaded through the panel despite release notes; large batches fail late. | Raise/align the client cap with the server, pre-check total batch size, or stream uploads. |
| 8 | KB-08 | **Medium** | SharePoint delta cursor is never committed if any item fails or a ceiling is hit; no retry/backoff/throttling; an oversized/poison item is retried on every sync. | A single bad item can make every sync re-read the same window and never advance; 429s are not handled. | Add per-item retry/backoff, a dead-letter/partial-cursor policy, and Graph throttling; test a live tenant. |
| 9 | KB-09 | **Medium** | `rerankCandidates` schema/patch default is 0 (all), docs claim 12; it is not runtime-settable from the panel. | Default rerank passes more candidates than the measured 12-candidate budget; latency may exceed 0.4–0.7 s and users cannot tune it in the UI. | Set 12 in schema/patch (or document the real default), expose it in Settings, and measure the default path. |
| 10 | KB-10 | **Medium** | Per-base `autoRetrieveMode`, `resumeInterruptedOnStartup`, and new `acknowledgeFirst` are stored/configured but runtime reads the global value. | UI/base settings silently do nothing; users cannot make one base first-only or disable resume for one base. | Read `getConfigFor(baseId)` where appropriate, or remove the per-base fields/controls. |

### 4.2 Additional findings (ranked)

| ID | Severity | Area | Finding | Impact | Suggestion |
|---|---|---|---|---|---|
| KB-11 | Medium | Tools | `knowledge_search` base list and manual-mode prompt are computed once at registration (`search-tool.ts`). | Adding/renaming/deleting bases or switching to manual leaves a stale description; in AD it lists SMB and non-shared graph bases the tool cannot search. | Compute the description dynamically or refresh the registered tool after config/base changes. |
| KB-12 | Medium | Storage | `openStore(undefined)` silently returns an in-memory store. | A host without `storageDomain` starts empty and loses all writes on restart; users see no error. | Log/health-fail on missing storage in production, or require the injection. |
| KB-13 | Medium | URL import | URL policy trusts the resolver for named hosts; alternative IPv4 forms/DNS rebinding are not checked after resolution. | Possible SSRF to internal services; the tool makes URL import reachable without `settings`. | Resolve all A/AAAA records and reject private/loopback results; re-check after redirects; add an allowlist. |
| KB-14 | Medium | Local models | At the initial snapshot the dedicated query worker was not disposed by `disposeLocalModelWorker`; the per-base vector cache has no eviction. A parallel fix adds query-worker disposal; the cache remains unbounded. | Two model copies can stay resident; large libraries grow memory with vectors. | Keep the query-worker teardown; add idle release and bound/evict vector caches. |
| KB-15 | Medium | Backup | README/docs say "SQLite chunk database" without requiring `-wal`/`-shm` or a stopped/checkpointed copy; startup reconciliation may delete orphant raw/chunks after a mismatched restore. | A backup copied while WAL is active can lose recent writes; a mixed restore can delete data. | Document `sqlite3 .backup` or stop DSH; require domain + DB set + raw + artifacts together; add a restore test. |
| KB-16 | Medium | SharePoint | AD session `groups` are only the policy groups, but Graph ACL group entries are matched against `user.groups`. | Group-based Graph permissions over-deny unless every Graph group is also in the knowledge policy. | Fetch all user groups for Graph matching (separate from policy groups) or document the restriction. |
| KB-17 | Medium | AD | No real DC/SMB test; `check_access.py` queries `base=""` for `tokenGroups`; LDAP is sealed 389, not LDAPS. | The AD path may fail or need environment-specific fixes in production; group lookup is unverified. | Add a disposable Samba AD lab test; validate the rootDSE/tokenGroups query; document 389/LDAPS requirements. |
| KB-18 | Medium | Auto-retrieval | Candidate search is forced to lexical mode; local rerank is skipped. | Paraphrase recall is weaker than explicit hybrid search; docs do not state this. | Document clearly or use hybrid within the 4 s budget; keep local rerank off for latency if intended. |
| KB-19 | Medium | ACL | Base stats (`/stats`) are not document-filtered; `listBases` counts all docs; `sourceInfo` exposes absolute paths; default-base/groups endpoints are unfiltered. | AD readers can infer hidden content and paths. | Filter or omit for non-settings; add tests for counts/sourceInfo. |
| KB-20 | Low | Citations | At the initial snapshot `parseOriginalSourceUrl` required exactly one `inline` query parameter and rejected chunk-citation URLs. A parallel fix accepts one `chunk`; verify at the release commit. | Was a dead/inconsistent parser; future callers would reject valid links. | Keep the accept-`chunk` fix and the round-trip test. |
| KB-21 | Low | Source reader | Fetches document detail (full `rawText`) and the first 2,000 chunks with `limit=2000`; no paging. | Citations to chunks beyond 2,000 do not highlight; large documents create large payloads. | Fetch the chunk by id or add a targeted `/chunks/:id` endpoint; bound `rawText`. |
| KB-22 | Low | UI/status | Lexical-only documents report `pending`, so the "Lexical only" UI branch is unreachable. | Users see "Pending" forever for a valid lexical-only index. | Add a `lexical_only`/completed-without-vectors state or use the existing label. |
| KB-23 | Low | UI/conflict | UI says "Keep both" for `conflictStrategy: keep`, but the service keeps the existing item and skips the incoming duplicate. | Users expect two documents but get one; `rename` is the actual keep-both path. | Rename the option to "Keep existing / skip duplicate" or implement keep-both. |
| KB-24 | Low | UI/scope | `enabledBaseIds: []` means all; unchecking the last base in the panel produces `[]`, re-enabling all. | A user cannot disable every base via the per-base toggle. | Use a sentinel/separate `enabled: false`, or prevent the empty transition. |
| KB-25 | Low | UI/permissions | Settings gear, base/document actions, and the invocation toggle remain visible to `read` users; `canConfigure` is true for `policy` users too. | Readers get 403 toasts and can misread the UI as broken. | Hide/disable controls without `settings`; separate `policy` from `settings` in `canConfigure`. |
| KB-26 | Low | Sessions | Changing the local admin password does not clear existing sessions; there is no password-change UI. | A stolen 8-hour session survives password rotation; recovery requires the API/domain edit. | Clear sessions on password change; add a change-password form. |
| KB-27 | Low | Cookie | Session cookie lacks `Secure` (and a `__Host-` prefix). | Cookie can be sent over HTTP if the site is reachable there. | Add `Secure` when TLS, use `__Host-dsh_kb_session`, HSTS. |
| KB-28 | Low | Tools | `knowledge_list_documents` returns `sourcePath` for directory rows to the model. | Absolute server paths can leak into chat; `types.ts` says sourcePath is administrative/model-search-excluded. | Omit `sourcePath` from model-facing output or only include it for admins. |
| KB-29 | Low | Tools/docs | `knowledge_list_bases` and `knowledge_stats` descriptions say "every/all" but use the enabled/service-visible scope. | Model may answer "no such base" based on a restricted scope. | Reword to "enabled and visible". |
| KB-30 | Low | Omit | Omitted chunk set is per agent, in memory, unbounded, and not validated against a prior search. | Memory growth; arbitrary future chunk ids can be suppressed; state lost on restart. | Bound/prune the set, validate ids, and document the lifetime. |
| KB-31 | Low | Grep | Regex runs per 2,000-char line but a catastrophic-backtracking pattern can still be expensive; the comment overstates the guarantee. | A model/user-supplied pattern can stall a request thread. | Use a linear-time engine or a worker/timeout. |
| KB-32 | Low | HTTP | `/documents/:id/chunks` accepts an unbounded `limit` and includes embeddings by default; `getDocument` can return full `rawText` up to 5M chars. | Large responses can consume memory; a reader with access can request huge payloads. | Clamp `limit` server-side; require `includeEmbeddings=false` for panel-style reads. |
| KB-33 | Low | HTTP | `POST /documents/:id/rescan` is gated by `sync`, not by document ACL; a sync user can rescan a document id they cannot read. | Minor authorization gap; no content read, but filesystem work/status. | Add `canAccessDocument` for the rescan/sync-settings routes. |
| KB-34 | Low | Config | Reader `GET /config` redacts provider keys but still returns `adConfigPath`, `localModelCacheDir`, and `chunkStorePath`. | Filesystem layout disclosure. | Redact paths for non-settings users. |
| KB-35 | Low | OCR | `findOvisInstall` looks only for `venv/bin/python`; Windows venv (`Scripts/python.exe`) is not found; missing OCR error tells users to download models in Settings, which is no longer possible. | Windows scanned PDFs fail; error misdirects. | Support Windows venv paths; change the message to "install/repair OvisOCR3". |
| KB-36 | Low | Docs/package | README previously claimed 15 tools and install version `0.6.0-beta.1` (both corrected in this docs update); Node 24.9 remains vs engines 22.19+/24+; `dsh.plugin.json` still 0.6.0-beta.1; `files` excludes the new guide/review and some docs. | Users follow stale instructions; npm tarball lacks the guides; relative README links may 404 on npm. | Update manifest/package files in a follow-up (or before publishing). |
| KB-37 | Low | Prompt | At the initial snapshot the system prompt contained an orphan fragment ("…use the matching skill or tool instead. policies, reports, contracts, transcripts or notes."). A parallel change replaces it at freeze. | Wasted prompt tokens; the old test failed. | Keep the fixed sentence and add a prompt snapshot test. |
| KB-38 | Low | Performance docs | `docs/performance.md` reports a tesseract fallback and 12-candidate rerank that do not match the current defaults; `localWorkerIdleTimeoutMs: 0` does not govern the query worker. | Operators tune the wrong knobs; measurements don't describe default installs. | Re-measure with current defaults and update the table; distinguish indexing vs query workers. |

---

## 5. Detailed analysis of the highest-risk findings

### 5.1 KB-01: tools bypass the browser permission model in AD mode

**Evidence**

- `tool-access.ts` documents: "Tool calls carry no browser session, so in AD
  mode they cannot present a Kerberos ticket. SMB-backed bases that are not
  shared therefore stay invisible to models."
- `requireBaseEnabled` checks the invocation scope and
  `baseVisibleToService`; it does not check `read`, `settings`, `sync`, or
  `models`.
- `knowledge_create_base` calls `knowledge.createBase` directly
  (`library-tools.ts`); `knowledge_delete_base` calls `deleteBase`;
  `knowledge_delete_document` calls `deleteDocument`; `knowledge_add_document`
  calls `addTextDocument`; `knowledge_import_url`/`knowledge_reindex_*` call the
  service directly. No `requirePermission` call exists in `tool-knowledge/`.
- `knowledge_search` calls `knowledge.search`, whose implementation delegates to
  `searchAuthorized(undefined, …)`; with no user, SMB and non-shared graph docs
  are denied, but internal bases are allowed (`baseVisibleToService` returns
  true when `authMode !== 'ad'`, or when the base has no SMB/Graph coordinates,
  or is shared).
- The only approval hook is for permanent deletes:
  `knowledgeDestructiveApprovalReason` returns a reason only for
  `knowledge_delete_base` and `knowledge_delete_document`; create/add/reindex/
  URL import are not approved.

**Impact**

In an AD deployment, a chat user who can talk to an agent but is not in a
Knowledge group (or is `read`-only) can cause the agent to:

- read internal bases (uploads, text notes, URL snapshots) and shared bases;
- add documents/URLs to internal/shared bases (content injection, publication
  to other users);
- delete internal/shared documents/bases (subject to DSH's user confirmation,
  which a manipulated conversation can solicit);
- trigger expensive reindex/import work (CPU/embedding/remote cost).

The browser session/permission model is effectively bypassed for tools. This is
not mitigated by the panel's sign-in gate because tool calls are not tied to the
browser session.

**Suggestion**

- Pass the agent/session user into tool execution (or a signed service token)
  and enforce `authMode: ad` permissions in `tools/pre-execute`, including
  `read` for search/list/read and `settings` for mutations.
- In AD mode, default to read-only tools; add an explicit `tools.write`
  permission or require a signed-in admin for create/add/delete/reindex.
- Keep the DSH approval for deletes, but treat it as UX, not authorization.
- Add tests: AD-mode agent with a `read` user must not delete/create; a
  no-group user must not read internal bases.

### 5.2 KB-02: trusted-local default, no network authentication, no Secure cookie

**Evidence**

- `cordis.patch.yml` defaults `authMode: none`.
- `AuthService.authenticate` returns the local admin with all permissions when
  the mode is `none`; `requirePermission` short-circuits for `none`.
- `sessionCookie` sets `Path`, `HttpOnly`, `SameSite=Strict`, `Max-Age` — no
  `Secure`.
- `POST /knowledge/auth/login` accepts a JSON password; the plugin does not
  enforce TLS; a reverse proxy is a deployment concern.

**Impact**

- `none` is a full-admin surface: config incl. provider keys, raw documents,
  base/document deletion, local model installation, SharePoint settings. If the
  DSH listener binds beyond loopback and has no external auth, anyone on the
  network is admin.
- AD/local credentials and session cookies can cross the network in cleartext
  if the deployment is HTTP; the cookie is not marked TLS-only.

**Suggestion**

- Make loopback binding the documented default; refuse/warn on non-loopback
  `authMode: none` (or require an explicit `allowRemoteUnauthenticated` flag).
- Add `Secure` to the cookie when the request is TLS (and use a `__Host-`
  prefix); document HTTPS as mandatory for AD/local.
- Add a startup warning/health check when `authMode: none` is bound to a
  non-loopback interface.

### 5.3 KB-03: shared `DSH_HOME` across profiles

**Evidence**

- Default paths are under `DSH_HOME`: `knowledge-chunks.sqlite`,
  `knowledge-raw`, `knowledge-artifacts`, `knowledge.json`, local model cache,
  Ovis install (`chunkdb.ts`, `store.ts`, `ovis.ts`).
- `authMode` is per deployment/profile (`baseConfig`), not per base; a `none`
  profile has no ACL layer.
- The domain is held in memory and written as a unit; the chunk DB uses WAL and
  `data_version` for the vector cache, but the domain metadata has no
  cross-process version check (`store.ts`, `chunkdb.ts`).
- Sessions/tickets are process-local; each process has its own.

**Impact**

- An AD profile's protections can be bypassed by starting another profile with
  `authMode: none` against the same `DSH_HOME`.
- Two profiles can clobber domain updates (base/document/config/invocation
  state) and run duplicate directory/SharePoint syncs.
- Backups/restores become ambiguous across profiles.

**Suggestion**

- Document one `DSH_HOME` per security domain; add a lock/lease and a
  cross-process domain version or a single-writer rule.
- Consider an explicit warning when a second process opens the same chunk DB.
- Add an integration test with two profiles/processes if sharing is a supported
  mode.

### 5.4 KB-04: red targeted tests (initial snapshot)

See §3. At the run snapshot the failures were contract mismatches, not crashes.
They were a release blocker because the repository's own checks were not green,
and the failing prompt test exposed the orphan sentence fragment (KB-37). The
parallel loop updated the citation and tool-contract tests at freeze; those
updated tests were not re-run for this review.

**Suggestion:** run the full `pnpm test` after the loop lands, not only the
targeted files, and keep the tests and prompt/citation contracts in sync.

### 5.5 KB-05: folder-level SMB ACLs and configurable SMB coordinates

**Evidence**

- `probeForDocument` defaults to a directory probe of the containing folder;
  only `smb.verifyFiles === true` builds a file probe with a digest.
- `check_access.py` for a directory probe checks each ancestor and the target
  folder with `SEC_DIR_LIST`; it does not open the file.
- `verifyFiles` requires a 64-hex `sourceHash`/`processing.sourceHash`; missing
  digest → deny.
- `smb` is part of `BaseConfig`; `PATCH /bases/:id` (settings) merges a config
  patch; `domain.ts` accepts `smb` coordinates. The UI does not expose them, but
  the API does.
- Tests use the mock AD backend; no real SMB server.

**Impact**

- A file with a deny ACE but a listable parent folder is readable in the
  default mode. The docs say this explicitly, but operators may assume
  "per-user ACL" means per-file.
- A settings admin can point `smb.server` at another host; the plugin will use
  readers' Kerberos tickets for SMB3 authentication to that host. This is at
  least a credential-relay/SSRF surface and can make arbitrary SMB connections
  under users' identities.
- The real Samba worker behaviour (including the `base=""` tokenGroups query)
  is unverified.

**Suggestion**

- Surface the probe mode prominently in the base settings/UI, and default to
  `verifyFiles` for bases whose folder contains mixed-permission files (or make
  it a deployment policy).
- Move SMB coordinates to deployment-managed config or validate `server/share`
  against an allowlist; don't let a knowledge admin redirect probes.
- Add a real-DC/SMB integration test; validate `tokenGroups` retrieval and
  sealed LDAP; test a per-file deny ACE.

### 5.6 KB-06: AD metadata leaks hidden documents/counts/paths

**Evidence**

- `listBases` counts every document in a visible base (`documentCount`,
  `chunkCount`, `charCount`, `tokenCount`, `storedDocCount`) and builds
  `sourceInfo` from all documents; `listBasesFor` filters only the base list, not
  the counts (`index.ts`).
- `stats(baseId)` aggregates every document in the base; the HTTP route checks
  base visibility but not document ACLs (`http.ts`).
- `GET /knowledge/default-base` returns `service.listBases([baseId])[0]`
  unfiltered.
- `GET /knowledge/groups` returns all group names.
- `GET /knowledge/bases/:id/sharepoint/status` returns a document count.
- `listDocuments` itself is filtered, so titles/rows are protected, but the
  aggregate/source metadata is not.

**Impact**

A reader can infer how many hidden documents/chunks exist, their total size,
absolute server-side source paths, the default base's name/count, and group
names. This is information disclosure, not content disclosure, but it matters in
ACL-sensitive deployments.

**Suggestion**

- Compute per-user counts after `filterDocuments`, or return only "visible"
  counts/omit counts for non-settings users.
- Filter `sourceInfo` to visible documents (or redact paths).
- Gate `default-base` and groups behind settings, or filter them.
- Add an AD test that asserts base stats/sourceInfo do not reveal a denied doc.

### 5.7 KB-07: upload cap contradiction

**Evidence**

- `src/ui/client/dialogs.tsx`: `MAX_UPLOAD_BYTES = 22 * 1024 * 1024`, with a
  comment claiming the API limit is 32 MB.
- `src/knowledge/http.ts`: `MAX_BODY_BYTES = 128 * 1024 * 1024`; the comment says
  ~96 MiB PDFs after base64.
- `docs/performance.md`: body limit 128 MiB (≈96 MiB PDFs).
- `CHANGELOG` 0.7.2 says 128 MiB uploads and a verified 58 MB import.
- The panel also checks each file but not the total batch size; 20 × 22 MiB can
  exceed 128 MiB after base64, so a batch can fail at the server.

**Impact**

Users cannot upload the large PDFs advertised by the 0.7.2 release through the
panel; the server API is more permissive than the UI. A large multi-file batch
fails late with an HTTP body error.

**Suggestion**

- Raise the client cap to match the server (with progress) or document the UI
  cap explicitly; update the stale comment.
- Pre-check the total batch size and/or stream uploads.
- Add an end-to-end test for a >22 MiB file through the client helper (or at
  least the HTTP route).

### 5.8 KB-08: SharePoint cursor/retry behaviour

**Evidence**

- Limits: 100 pages, 2,000 items, 50 MiB per file (`sharepoint.ts`).
- `deltaCommitted: failed === 0 && !truncated && deltaToken !== undefined`.
- A failed item is counted and the run returns `partial`; the cursor is not
  persisted.
- No 429/Retry-After handling or backoff; the Graph client is a plain fetch.
- No live tenant test; `tests/sharepoint.spec.ts` uses a fixture.

**Impact**

- One unsupported/oversized file (or a transient permission/parse failure) can
  prevent the cursor from ever advancing. Every subsequent sync re-reads the
  same delta window, re-downloads/re-parses all changed items, and accumulates
  the same failure. This is a livelock/cost issue.
- A 429 from Graph fails the sync; no backoff.
- Production Graph behaviour (throttling, sharing links, sensitivity labels,
  conditional access) is untested.

**Suggestion**

- Add retry/backoff with `Retry-After`, per-item retry counters, and a policy
  for advancing the cursor with a dead-letter list (or a "skip known-bad item"
  option).
- Separate "item failed" from "run failed"; allow a complete run with item
  failures to commit the cursor plus a retry set.
- Add a live/sandbox tenant test or clearly label SharePoint as preview.

### 5.9 KB-09: rerank default and tuning path

**Evidence**

- `Config` schema: `rerankCandidates: Schema.number().default(0)`.
- `cordis.patch.yml`: `rerankCandidates: 0`.
- `docs/performance.md`: "`rerankCandidates` (default 12)" and 0.4–0.7 s.
- `SearchReranker.apply`: `const cap = config.rerankCandidates ?? 0; const limit
  = cap > 0 ? Math.max(topK, cap) : input.length`; 0 means all candidates.
- `configOverridesSchema`/`ConfigOverrides` do not include
  `rerankCandidates`; `BaseConfig` does, but the UI does not expose it.
- The candidate pool is `min(max(topK*4,20),200)` in the SQLite lane; for a
  default `topK` of 4/6, this is 20 candidates, not 12.

**Impact**

The default install reranks ~20 candidates, not the 12 used for the measured
budget; latency can exceed the documented 0.4–0.7 s. Users cannot change the
global cap from the panel; they must edit deployment config or a base config via
API. The docs' "cap it at 8" advice is not actionable in the UI.

**Suggestion**

- Set the schema/patch default to a measured value (12 or whatever the current
  benchmark supports), and add it to `ConfigOverrides` + the Advanced Settings
  UI.
- Re-measure with the actual default; update `docs/performance.md`.
- Clarify that a per-base cap cannot be lower than `topK` because of
  `Math.max(topK, cap)`.

### 5.10 KB-10: per-base settings ignored by runtime

**Evidence**

- `BaseConfig`/`KnowledgeConfig` include `autoRetrieveMode`,
  `resumeInterruptedOnStartup`, and (working tree) `acknowledgeFirst`; the RAG
  panel exposes the fields in both base and global scope.
- `buildAutoRetrieveMessage` reads `knowledge.getConfig().autoRetrieveMode`
  (global).
- Startup recovery reads `this.getConfig().resumeInterruptedOnStartup`
  (global).
- The system prompt reads `knowledge.getConfig().acknowledgeFirst` (global).
- `resolveConfigFor` does compute per-base values, but these three call sites do
  not use it.

**Impact**

Users set a per-base option and see no effect; a base cannot be "first message
only" or opt out of startup resume independently. This is a configuration
correctness bug, not just docs.

**Suggestion**

- Use `getConfigFor(baseId)` in those call sites where a base is in scope, or
  remove the per-base fields/controls from the UI and schema.
- Add tests that set the per-base value and assert the runtime behaviour.

---

## 6. ACL assessment: prefilter vs postfilter

### 6.1 What is implemented

| Aspect | Implementation |
|---|---|
| Strategy switch | Historical: `aclMode` was removed; retrieval always prefilters. |
| Prefilter | `scopeDocuments(request)` → `access.allowed(user, ids)` for the whole scope → `intersectFilter` → `searchEngine.search` → result with `acl.mode/checked/hidden/elapsedMs`. |
| Postfilter | `searchEngine.search` with `topK = max(topK*4, topK+10)` capped 50 → `access.allowed` on hit docIds → filter/slice topK → if short and window < 50, expand to 50 and repeat → final re-check on the final hits. |
| SMB probe | Folder by default; file + SHA-256 with `verifyFiles`; ancestors must be listable; unsafe path/digest/missing ticket fails closed. |
| Cache | 60 s, per user/doc/probe; denies cached too; base visibility separately. |
| Shared base | Bypasses SMB and Graph checks; every authenticated reader. |
| Graph | Per-document ACL snapshot; empty/absent fails closed; user/group id matching. |
| Tools | Service principal, no ticket: SMB/non-shared graph hidden; shared/internal visible. |
| Stats/lists | Document lists filtered; base stats/counts/source info not fully filtered (KB-06). |

### 6.2 Can it "search only permitted folders"?

No, not as a native SMB predicate. The index does not know folder ACLs, so it
cannot ask SQLite/FTS for "only folders Alice can read". It does one of:

- **prefilter**: asks the file server about every document in the requested
  scope before ranking, then searches only the allowed document ids;
- **postfilter**: ranks candidates, then asks about the ranked documents and
  filters; expands once if too few survive.

The result is equivalent to "search the scope, then show what is permitted",
with prefilter avoiding hidden-seat consumption and postfilter reducing probe
cost. A true "search only permitted folders" would need an ACL-aware index or a
query-time join with folder permissions; that is not implemented.

### 6.3 Performance reading

- `kinit` ~54 ms; SMB folder probe ~0.22 s; decisions cached ~60 s
  (`docs/performance.md`).
- Prefilter cost scales with the entire scope's distinct documents (batched 64
  probes per worker call), so a large base's first search can take seconds.
- Postfilter cost scales with ranked candidates (typically ~20 for topK 4–6),
  with a second 50-hit window only when the visible count is short.
- `verifyFiles` adds a full file read + SHA-256 per uncached document; it is
  much slower and should be reserved for shares where per-file denies matter.
- A base with many SMB sources makes `listBasesFor` probe each base
  sequentially; first panel load can be slow (one 0.22 s probe per uncached
  base).

### 6.4 Tests and gaps

- `tests/acl.spec.ts` covers mapping, folder/file probes, digest denial,
  traversal, shared bypass, no-ticket deny, cache expiry, base visibility.
- `tests/auth-http.spec.ts` covers AD HTTP filtering, prefilter, shared flip,
  raw 404, config redaction.
- No test uses a real SMB server or DC; `check_access.py` is not exercised by
  the test suite. `tests/sharepoint.spec.ts` uses a local fixture, not a live
  tenant.

---

## 7. Documentation and code contradictions

| # | Document claim | Code reality | Impact |
|---|---|---|---|
| 1 | README (before this docs update): "15 model tools" and a 15-row table. | 16 tools; `knowledge_omit_results` was missing. **Corrected in this docs commit.** | Was a docs/tool-count mismatch; no code impact. |
| 2 | README (before this docs update) installed `dsh-knowledge@0.6.0-beta.1` and the local `./dsh-knowledge-0.6.0-beta.1.tgz`. | `package.json` is `0.8.1`; tarballs up to `0.8.1` exist. **Corrected in this docs commit** (use the published version; 0.8.1 is an example). | Was a stale install example. |
| 3 | README: Node.js 24.9.0 or newer. | `engines`: `^22.19.0 \|\| >=24.0.0`. | Node 22.19 users may think they are unsupported (or vice versa). |
| 4 | `docs/performance.md`: `rerankCandidates` default 12. | Schema/patch default 0 (all); not in runtime overrides. | Default latency may not match the measured 0.4–0.7 s; no UI tuning. |
| 5 | `docs/performance.md`: tesseract fallback 0.6–0.9 s. | `ocrPdfText` returns Ovis; Paddle/Tesseract path is dead code; `downloadOcrModels` throws managed. | Operators chase a path that does not run. |
| 6 | `docs/performance.md`: 128 MiB uploads ⇒ ~96 MiB PDFs. | Server 128 MiB, but the panel client caps 22 MiB (comment says 32 MB). | Large PDFs cannot be uploaded through the UI. |
| 7 | `docs/retrieval-controls.md`: `knowledge_search` lists every configured base; `baseIds` omitted = search all. | It lists bases at registration; omitted searches the enabled scope; the description also says "omit to search all" while README says enabled scope. | Model/user may expect bases that are disabled or newly added. |
| 8 | `docs/retrieval-controls.md`: keywords max 3; same-topic follow-ups at most one delta. | Variants cap is 3 total including `extraQueries`; the one-delta cap applies only inside the 5-minute throttle window. | Docs overstate/understate the rules. |
| 9 | `docs/authentication.md`: SMB-backed bases are hidden from tools. | Non-shared **graph** bases are hidden too (`baseVisibleToService`). | Users expect a graph base in tools and get none. |
| 10 | `docs/sharepoint.md`: AD `groups` are AD names/SIDs; identity limitation notes a mapping layer. | `SambaAdBackend.groups` returns only **policy groups**, so Graph group ACLs for other groups cannot match. | Group-based Graph permissions over-deny; the limitation is broader than documented. |
| 11 | `docs/performance.md`: `localWorkerIdleTimeoutMs: 0` keeps models hot. | The separate query worker is not governed by this timeout and is not disposed by `disposeLocalModelWorker`. | Memory expectations are wrong. |
| 12 | `docs/authentication.md`: `sessionMinutes` bounds the ticket/session. | True, but there is no renewal and restart clears all; local sessions are 8 h, not `sessionMinutes`. | AD vs local lifetime confusion. |
| 13 | `README`/`docs` imply `knowledge_list_bases`/`knowledge_stats` cover every base. | They use the enabled, service-visible scope. | "No bases" answers can be scope artifacts. |
| 14 | `parseOriginalSourceUrl` contract says the URL is exactly what `originalSourcePath` emits. | Actual chunk citations include a `chunk` query param; the parser rejects any query size ≠ 1. | A future consumer of the parser rejects valid links. |
| 15 | `docs/performance.md` says `verifyFiles` is slower; no quantified number. | File probe reads the whole file over SMB + SHA-256; no measurement in docs. | Capacity planning is guesswork. |
| 16 | `dsh.plugin.json` version metadata. | It says 0.6.0-beta.1; package says 0.8.1. | Plugin metadata/detail may show the old version. |
| 17 | `package.json` `files` includes `docs/releases`, MinerU, authentication, SharePoint. | It excludes `docs/performance.md`, `docs/retrieval-controls.md`, and the new `docs/GUIDE.md`/`docs/REVIEW.md`. | npm tarball lacks the guide and some docs; relative README links may not resolve. |
| 18 | `CHANGELOG` 0.7.0: "Paddle/Tesseract paths removed from UI". | The code still has the Paddle/Tesseract modules and dependency; tesseract is unused by `ocrPdfText`. | Dead code/bloat; docs/performance still mentions tesseract. |

These are documentation/implementation mismatches, not all code bugs. Fixing the
docs alone is not sufficient for the behavioural ones (rerank, upload, per-base,
ACL counts).

---

## 8. Lower-severity hardening notes

- **Session cookie:** `HttpOnly` + `SameSite=Strict` is good; add `Secure` and
  consider `__Host-`/HSTS. The token is 32 random bytes; sessions are
  process-local.
- **Password rotation:** `setAdminPassword` does not clear `sessions`; a stolen
  session survives the change. Add `sessions.clear()` after a successful hash
  update and a change-password UI.
- **Login rate limit:** in-memory, per username+peer; resets on restart;
  distributed deployments behind a proxy may see the proxy IP as the peer.
  Consider a durable/shared limiter for multi-instance deployments.
- **Auth bootstrap:** `authMode: local` first-run password is open until set;
  complete setup before network exposure. Add a startup warning if the server
  binds non-loopback and the password is unset.
- **`knowledge_*` tool guard:** only checks `knowledge.isEnabled()`; no
  per-method permission (KB-01). The delete approval hook is not an
  authorization boundary.
- **SMB worker stderr:** the Node `run()` uses `stdio: ['pipe','pipe','ignore']`
  and ignores stderr, so Python tracebacks are invisible. Log a bounded stderr
  tail on failure (with no secrets) to make AD troubleshooting possible.
- **SMB cache:** denies are cached 60 s; a transient outage hides documents and
  looks like data loss. Consider a shorter negative TTL or a status/health
  signal.
- **URL import:** `isBlockedUrlHost` trusts named resolvers; alternative IPv4
  forms/rebinding are not re-checked after DNS resolution. Resolve and validate
  all addresses; consider an allowlist for model-triggered imports.
- **Graph secrets:** `sharepointClientSecret` and provider keys are stored
  plaintext in the domain; reader responses redact them, but filesystem access
  or a backup exposes them. Consider DSH credentials/secret storage.
- **Chunk endpoint limits:** `GET /documents/:id/chunks` accepts an unbounded
  `limit` and includes embeddings by default; clamp it server-side or require
  `includeEmbeddings=false` for large reads.
- **`getDocument` raw text:** callers can request full `rawText` up to 5M
  chars; the source viewer fetches it without a limit. Add a preview cap.
- **`grepDocument`:** line length 2,000 is a good guard, but not a hard
  catastrophic-backtracking guarantee. Use a linear-time engine/worker if the
  tool is exposed to untrusted patterns.
- **`omitChunks`:** unbounded per-agent set, no validation, lost on restart;
  document the lifetime and cap it.
- **`enabledBaseIds` empty:** means all; the UI cannot express "none". Add a
  separate flag.
- **Lexical-only status:** documents with no vectors report `pending`; the
  "Lexical only" UI branch is unreachable. Add a completed-without-vectors
  state.
- **Conflict strategy:** `keep` skips the incoming duplicate while the UI says
  "Keep both"; rename the option or implement true keep-both.
- **Ovis discovery:** Unix-only `venv/bin/python`; Windows is not supported;
  the missing-OCR message should say "install OvisOCR3", not "download models
  in Settings".
- **Local models:** the query worker is not idle-released/disposed; two copies
  of the embedding model can be resident. The vector cache has no eviction.
- **Backups:** document WAL/`-shm` and a stopped/checkpointed SQLite copy;
  startup reconciliation can delete orphan raw/chunks after a mismatched
  restore.
- **Docs/package:** update the README version/tool count, `dsh.plugin.json`,
  and `files`; fix the orphan prompt fragment; update the failing tests.

---

## 9. Recommended release plan

### P0 (before publishing)

1. Reconcile the 4 failing tests: update the citation URL contract and the
   `knowledge:usage` prompt test (or revert the local changes). Run the full
   `pnpm test`, `pnpm run typecheck`, `pnpm run build`, and a packed-install
   smoke.
2. Enforce tool permissions in AD mode (KB-01); at minimum disable mutating
   tools and require a signed-in user for internal-base reads.
3. Decide the `authMode: none` network posture; add a warning/refusal for
   non-loopback, and a `Secure` cookie flag for TLS (KB-02).
4. Fix the upload cap mismatch and the stale comment (KB-07); align the docs and
   client with 128 MiB or document 22 MiB.
5. Correct the rerank default/docs mismatch (KB-09) and re-measure the default
   path.

### P1 (before declaring AD/SharePoint production-ready)

6. Add a real AD/SMB lab test; validate `check_access.py` (including the
   `tokenGroups` query), per-file deny ACLs, and `verifyFiles`.
7. Fix base stats/counts/sourceInfo leaks (KB-06); add an AD test.
8. Add SharePoint retry/backoff and a cursor policy for item failures
   (KB-08); test a live/sandbox tenant.
9. Fix per-base settings (KB-10), stale tool description (KB-11), and the
   settings UI permission gating (KB-25).
10. Document the multi-profile `DSH_HOME` security boundary and add a
    single-writer/lock strategy (KB-03).
11. Fix query-worker disposal/vector-cache memory (KB-14); add memory
    guidance.
12. Update backup docs with WAL/restore consistency (KB-15).

### P2 (polish/hardening)

13. Fix `parseOriginalSourceUrl`, source-viewer chunk lookup, lexical-only
    status, conflict label, enabled-scope "none", cookie `Secure`, password
    rotation, and the docs contradictions.
14. Clean up dead Paddle/Tesseract code, Ovis Windows paths/error text, and
    package metadata.
15. Add end-to-end tests for the panel upload cap, tool permissions, base
    counts, and prompt/citation snapshots.

---

## 10. Verification limitations

- No real AD DC/SMB3 server, live SharePoint tenant, Windows Ovis install, or
  GPU/Mac run.
- No full `pnpm test`; only targeted files. The reported failures/passes are
  scoped to those commands.
- No measured timings in this review; all performance numbers are quoted from
  `docs/performance.md` and the benchmark baseline, not re-measured here.
- The benchmark baseline (`benchmarks/baseline.json`) reports quality metrics
  (Hit@1/3, recall, MRR, context coverage, renderer errors) of 1.0/0 on its 24
  synthetic documents / 40 questions; those are deterministic retrieval-quality
  observations, not production performance or real-corpus accuracy.
- The multi-profile concurrency analysis is based on code and file layout, not a
  two-process test.
- The URL SSRF/DNS-rebinding concern is inferred from the policy code and the
  resolver trust comment; it was not exploited or tested against a live DNS
  resolver.

---

*For user/admin/developer instructions, see [GUIDE.md](./GUIDE.md).*
