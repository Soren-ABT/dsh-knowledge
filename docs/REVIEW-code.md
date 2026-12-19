# Code review + full-suite verification (review round 2)

Review date: 2026-12-07 PT · Branch: `ovis-integration`
**Commit reviewed:** `9a941cd` (`9a941cd02619d61a2ae68794c930ed4487227b57`,
"feat: admin setup status, acknowledge toggle, dual citation links; fix review
findings (Ovis readiness, Graph off-origin paging, worker teardown,
validation)").

This pass was deliberately narrow: run the full suite, typecheck and build,
review the `9a941cd` diff for bugs introduced by the interrupted review run,
fix only regressions in the changed files, and record what is left. It did not
re-review the whole plugin and did not rewrite the project.

> Note on the branch snapshot: while this pass was running, a concurrent commit
> `250c401` ("fix(import): raise directory scan cap for bulk Wikipedia import")
> was created by another workstream and swept the working-tree fixes to
> `src/knowledge/ovis.ts` and `tests/ocr.spec.ts` into that commit. The Ovis/OCR
> fixes listed below are therefore in `250c401`; the remaining citation/UI fixes
> and this document are in the follow-up review commit. Nothing from `250c401`
> was reverted.

Environment: Node `v24.22.3`, pnpm `11.25.0`, Linux. Tests use Vitest
`4.1.10` with the pinned `forks` pool from `vitest.config.ts`.

---

## 1. Full-suite result

Command:

```text
./node_modules/.bin/vitest run          # same config as `pnpm test` / `pnpm exec vitest run`
```

Result on the verification snapshot (HEAD `250c401` + the fixes in this pass):

```text
Test Files  3 failed | 64 passed (67)
Tests       3 failed | 798 passed | 1 skipped (802)
Duration    34.92s
exit code   1
```

The first run, against `9a941cd` untouched, was **5 failed / 796 passed / 1
skipped**, with the two OCR timeouts described in §3. All five test failures
from that run were classified; two were repaired here, the remaining three (plus
the `tests/panel-interaction.spec.mjs` file-level load failure) fail for
pre-existing/environmental reasons (§4). The previously reported 131 targeted
tests are covered by this full run, and every changed-area spec is green.

## 2. Typecheck and build

```text
pnpm run typecheck     # tsc --noEmit        exit 0, no diagnostics
node build.mjs         # host bundles + client bundle + .d.ts   exit 0
```

`build.mjs` rebuilt all host entries (`lib/index.js`, `lib/knowledge/index.js`,
worker processes), `lib/client.js` and the `lib/types` declarations without
warnings or errors.

## 3. Issues fixed in this pass

1. **OvisOCR3 request could hang for 15 minutes after the child died**
   (`src/knowledge/ovis.ts`). `recognize()` checked the `failed` flag before
   queueing, but the queued `request()` could start after the exit/EPIPE event
   had already fired against an empty pending map, then register the request and
   write to the dead stdin. The write error was only caught synchronously, so the
   promise stayed pending until the 15-minute timer. `request()` now re-checks
   `failed` before and after the temporary-file awaits, and the
   `child.stdin.write` callback rejects the pending request on
   `EPIPE`/`ERR_STREAM_DESTROYED`. This fixes the real failure mode (a stuck
   import after an Ovis crash) and the `tests/ocr.spec.ts` timeout.

2. **Two OCR fallback tests used the host's real Ovis install**
   (`tests/ocr.spec.ts`). After the earlier test reset the discovery cache on a
   machine with a managed pipeline in `~/.dsh/…/ocr/ocr3`, the "scanned PDF
   without OCR models" and "pdf-parse leak" tests ran real model inference and
   exceeded the 5 s per-test budget. Both now pin `DSH_HOME` to an empty temp
   directory, reset the Ovis discovery cache, and clear that cache/remove the
   directory in `finally` (`vitest.config.ts` restores the stubbed env per test).
   `tests/ocr.spec.ts` is now 18/18.

3. **Duplicate "↗ original" links in the chat renderer**
   (`src/ui/client/source-viewer.tsx`). `citationOf()` now emits both the
   chunk-highlight link and a chunkless original link, but the DOM helper only
   recognised its own link by CSS class. When the model copied both supplied
   links, the helper appended a third. It now also matches the adjacent sibling
   by resolved href before injecting anything; the href is computed once.

4. **`acknowledgeFirst` was editable per base but only read globally**
   (`src/ui/client/rag-config.tsx`). The system-prompt section that consumes the
   switch calls `knowledge.getConfig()`, i.e. the global/override row, so a
   base-scope toggle persisted a value nothing reads. The checkbox is now shown
   in global scope only (same treatment as `autoRetrieveCitation`). The field
   remains accepted in the base schema so previously stored rows still parse.

5. **Citation parser accepted duplicate `inline` parameters**
   (`src/knowledge/citations.ts`). The doc comment promises the parser and
   `originalSourcePath()` are exact inverses; `?inline=1&inline=2` was accepted
   because `get()` returns the first value. The parser now requires exactly one
   `inline=1` in addition to the existing duplicate-`chunk` and unknown-key
   rejection.

Targeted verification after the fixes:

```text
./node_modules/.bin/vitest run tests/ocr.spec.ts   18 passed
./node_modules/.bin/vitest run tests/citations.spec.ts tests/config.spec.ts \
  tests/service.spec.ts tests/tool-contract.spec.ts   passed (also green in the full run)
```

## 4. Remaining failures and causes

These three test failures plus one file-level failure remain. Each was
reproduced on the previous commit `9c6df9c` (via a temporary worktree with the
same `node_modules`) or is an environment dependency, so none is a regression
from `9a941cd`.

| Failure | Cause | Class |
| --- | --- | --- |
| `tests/panel-interaction.spec.mjs` (0 tests, file fails to load) | `Cannot find module 'jsdom'`: the test does `createRequire('../../dsh/package.json')('jsdom')`, and the sibling DSH checkout has no `jsdom` installed. | Environmental; unrelated to this branch. |
| `tests/parse.spec.ts > rejects a corrupt PDF with a clear error` | Expected `/PDF parsing failed/`, got `PDF contains no extractable text and OCR failed: Failed to open file '…/document.pdf' as type pdf.` This machine has a complete managed OvisOCR3 install at `~/.dsh/storages/knowledge-markdown-v1/ocr/ocr3`, so `isOcrReady()` is true; `parsePdf()` therefore attempts OCR on the corrupt PDF and wraps mupdf's open error. The test never stubs `DSH_HOME`. Fails identically on `9c6df9c`. | Environmental (test not isolated from host OCR install); pre-existing. |
| `tests/surrogate-safety.spec.ts > auto-retrieve never injects a lone surrogate across cropped layouts` | `injected` is 0 because the test's stub service omits `omittedFor()` (added in `2269cb8` with the omit-results tool). `buildAutoRetrieveMessage()` calls it before rendering and throws a `TypeError` that its best-effort `catch` swallows, returning `undefined`. Fails identically on `9c6df9c`; the test predates `2269cb8`. | Pre-existing test staleness; not in the `9a941cd` changed files. |
| `tests/surrogate-safety.spec.ts > auto-retrieve repairs a hit that is already poisoned` | Same missing `omittedFor()` stub → empty rendered message. | Same as above. |

The plugin's behaviour in the parse case is defensible (with an OCR engine
installed, a corrupt/scanned PDF is handed to OCR), but the test should either
stub an empty `DSH_HOME` or accept the OCR-wrapped message. That was left
untouched to keep this pass scoped to `9a941cd` regressions.

## 5. What was checked in the `9a941cd` diff

- **Citation URL/label building** (`src/knowledge/citations.ts`,
  `src/tool-knowledge/render.ts`):
  - `originalSourcePath()` appends `?inline=1&chunk=<id>#page=N`; ids are UUIDs
    (`crypto.randomUUID()` in `buildChunks`), so the `[A-Za-z0-9_-]{1,160}` gate
    never drops a real chunk id. Parser round-trip is covered by the updated
    `tests/citations.spec.ts`.
  - `citationOf()` sanitises attacker-controlled `documentTitle`/`heading`
    through `safeLabelValue()` (newlines and `[`/`]` neutralised) before building
    the blockquote footer; the label already came from `citationLabel()`.
  - The second link strips `chunk=` with `URLSearchParams` but keeps
    `#page=N`; both links derive from the same validated citation. The
    `new URL()` catch keeps the href unchanged, but that branch is unreachable
    for citations built by `originalCitationFor()`, which requires an absolute
    origin.
- **Graph pagination origin validation** (`src/knowledge/sharepoint.ts`):
  absolute `@odata.nextLink` targets must share `graphRoot()`'s origin and must
  not embed credentials; tests cover a foreign origin and a userinfo-spoofed URL.
  Legit paging is preserved because nextLinks stay on the configured Graph cloud
  origin.
- **Ovis readiness/status** (`src/knowledge/ovis.ts`,
  `src/knowledge/ocr.ts`): `getOcrModelStatus()` now reports `ready` from
  `isOcrReady()` (filesystem discovery, 30 s cache) instead of the retired
  PaddleOCR downloader's idle status; `resetOvisInstallCache()` keeps tests
  hermetic. The worker error-wakeup race is fixed (§3.1).
- **Worker teardown** (`src/knowledge/embed.ts`,
  `src/knowledge/parse.ts`, `src/knowledge/index.ts`): the dedicated
  interactive-query child (`disposeQueryWorker`) and the lazy pdf-parse Worker
  thread (`disposePdfParseWorker`) are now released with the plugin's effect
  disposers, alongside the existing local/rerank/OCR disposers. The pdf worker's
  `exit` handler guards on identity, so termination after disposal does not
  fail a newer worker.
- **Request-body validation** (`src/knowledge/http.ts`): `/search` rejects an
  absent/blank query, query > 2000 chars, `queries` that is not `string[]`,
  > 16 variants, or a variant > 2000 chars with `400` instead of letting the
  service raise a `500`; `tests/service.spec.ts` exercises the HTTP shape.
  `/setup-status` was added to the read-only GET permission list so any
  authenticated reader can poll onboarding state without `settings`.
- **Config schema** (`src/knowledge/config.ts`, `src/knowledge/domain.ts`,
  `src/knowledge/types.ts`): `acknowledgeFirst` defaults on and resolves through
  global + base overrides; `rerankCandidates` was missing from
  `configOverridesSchema` and was being stripped at the durable boundary even
  though `resolveConfig()`/`SearchReranker` read it — added with
  `int().gte(0)` and covered by `tests/config.spec.ts`.
- **Setup status** (`src/knowledge/index.ts`): returns `ready` with optional OCR
  missing, reports `embedding`/`rerank` download/validation progress, and works
  when the store failed to open (`store === undefined` → `baseConfig`).
  `getOcrStatus()` is synchronous; `listLocalModels()` does not download.
- **Tests changed by the crashed run**: reviewed all hunks under `tests/`.
  `global-config`/`startup-storage-failure` now pin lexical embedding to avoid
  real model downloads; `directory-buttons` mocks the new client module; the
  removed `ocr-completeness` case is discussed in §6. No test was weakened to
  hide a product assertion; `tests/ocr.spec.ts` was the only place that needed a
  correction (host isolation).

## 6. Residual risks (highest first)

1. **Ovis worker has only a wall-clock timeout, no liveness probe.** A worker
   that stays alive but stops answering keeps an import for up to 15 minutes
   (the per-request timer in `ovis.ts`) and the shared process is only reaped on
   timeout, an error, or plugin teardown. There is no idle release; a loaded Ovis model
   stays resident until reload.
2. **Graph paging is origin-locked to `graphBaseUrl`.** A deployment that puts
   Graph behind an HTTP proxy, or whose sovereign cloud returns nextLinks on a
   different host than the configured base URL, will get a hard error on the
   second page. The security tradeoff is intentional, but it is a behavioural
   change with no allowlist/opt-out.
3. **Client-side dual-link repair is heuristic.** The chat helper matches the
   existing original link by exact resolved href. If a model reformats the URL
   (relative path, extra fragment, percent-encoding changes) the helper appends
   a second "↗ original"; if the model drops it, the helper covers it. Cosmetic
   only.
4. **`acknowledgeFirst` is still persisted in base configs.** It is now only
   editable in global scope, but legacy/base-saved values remain inert; a future
   per-base prompt change must either honour or migrate them.
5. **OCR readiness is a 30 s filesystem cache.** Deleting/moving files inside
   the managed install after discovery keeps `isOcrReady()` true until the cache
   expires; the next OCR call then fails with `ocr_failed` rather than
   `ocr_unavailable`.
6. **Onboarding banner polls indefinitely for a failing required step.** It
   stops on `ready`, 401/403, or a thrown fetch, but an `error` step keeps the
   3-second interval alive until the user fixes/reloads. Acceptable, but worth a
   backoff if model validation can stay failed for long.
7. **Coverage loss for partial OCR output.** `ocr-completeness.spec.ts` no
   longer asserts "no partial text is published when a later page crashes the
   OCR child" for the Ovis path (the PaddleOCR mock that case targeted is
   retired; `ocrPdfText()` now throws on any child error). The guarantee is
   still implemented, but only the all-or-nothing error propagation is exercised.

## 7. Commands used

```text
pnpm run typecheck
node build.mjs
./node_modules/.bin/vitest run
./node_modules/.bin/vitest run tests/ocr.spec.ts
./node_modules/.bin/vitest run tests/citations.spec.ts tests/config.spec.ts \
  tests/service.spec.ts tests/tool-contract.spec.ts
git worktree add /tmp/kb-parent-9c6df9c 9c6df9c   # classification of pre-existing failures
```

No servers were started, restarted or killed; nothing was pushed or tagged.
