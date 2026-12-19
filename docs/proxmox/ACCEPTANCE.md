# Acceptance and qualification

Each ID below corresponds to one item in [the backlog](TODO.md). The environment is the **minimum evidence** for that case. Run applicable reference and regression tests first. A pass in a synthetic fixture cannot satisfy a lab, tenant or hardware qualification. A missing prerequisite means blocked. Do not substitute a screenshot of a configuration page for the observed result.

D00 has its own demo gate. Use a single owner and isolated demo data for that case. The multi-user tenant and three-guest setup below applies to the later cases.

## Test setup

- Use throwaway profiles with distinct storage roots, synthetic identities and a unique run ID. Capture revision, release digests, versions and sanitized counts. Destroy only resources created by the test. Do not use the live employee service.
- Create an allowed library, a restricted library and a second tenant with overlapping document IDs. Alice can read both libraries, Bob can read only the first. Carol administers settings without implicit content access. Test a nested group grant, an explicit item exception and a revocation. Use a real approved test directory for D15 and D16.
- Seed the example below, a rotated raster PDF containing the second sentence, a native PDF, an archived HTML page, a Markdown table and an irrelevant draft. Put a distinct synthetic marker in the restricted document. Record the expected page, exact text span and source digest for each. Make an edited copy with a different date and the old page coordinates.
- Use a deterministic clock and stubbed providers for contract tests. For hardware runs record the actual model revision, precision, driver, GPU count, RAM allocation, prompt and output lengths. Hold context and sampling settings fixed. Measure queue delay separately from time to first token.
- For every fault below, repeat after restoration and record whether recovery happened automatically or required operator action. A successful retry does not erase the failed attempt.

### Research and drive qualification

Use the [master checklist](MASTER-CHECKLIST.md) and [grounding benchmark](../../benchmarks/grounding/README.md). Run the 150 development questions first. Freeze separate prompt and scoring files for the 50 Wikipedia and 15 mixed-source holdouts before inference. Require the correct publication, supporting passage and visible highlight for each cited fact. A defensible interpretation backed by material from each requested work can pass without matching the wording of the reference interpretation.

### Reproducible three-source fixture

| Document | Sentence |
| --- | --- |
| Handover | The Aster site handover was signed on May 10, 2026. |
| Commissioning | The Aster site may open three calendar days after handover, but only once the Cedar clearance is effective. |
| Clearance | The Cedar clearance takes effect on May 16, 2026. |

Ask “When is the soonest Aster could open?” without mentioning filenames. Expect May 16, 2026 up front, with links to the three verified passages. The handover alone would permit May 13. Ask “Can you do some deep research?” separately, then try both decisions in independent sessions. When Clearance is withheld, the model must state the missing dependency and avoid asserting May 16 from prior state.

### Mixed-library check

Use the six scanned PDFs, including the draft, travel and landscape
distractors. Scatter the unmodified files among different directories
of a large unrelated collection. Keep the original fixture out of the
model's library selection. Record the number of **published** documents
and indexed chunks at the beginning and end. Count pending imports separately.

Run the following questions in fresh ordinary Harness conversations. Use
the same model, sampling settings and search scope throughout. A client
running outside the browser should refresh its signed-in Knowledge reader
via the normal chat-reader endpoint before admitting a turn. Never copy
the expected answer, library ID or file names into the prompt.

1. hey uh when is the esoonest aster can be open?
2. Hey, the Aster project, what’s the soonest that they can open?
3. When can Aster open at the earliest?
4. Any idea how soon we can get Aster up and running?
5. What’s the first day we could open the doors at Aster?
6. Could you look up Project Aster and figure out its earliest possible opening?
7. How early can the Aster site go live?
8. Do we know when they’re allowed to open Aster?
9. I’m trying to plan for Aster. What’s the earliest it can start operating?
10. When’s the soonest that Aster can open?

Require the conclusion and all three supporting citations in the answer
body. Resolve each link against the mixed library's document, chunk, revision
and original page. Check the Markdown selection and PDF boxes for the three
sentences above. A footer, a link to the archive, or a correct date without
evidence does not count. Record failures and restart the ten-case run after
any change. Separately check that a query about Asterix still finds the
comic and a restricted search never brings back excluded evidence.

#### Lab run on 16 December 2026

The final ten ordinary Qwen4 35B A3B chats each led with May 16, 2026.
All three required links appeared inline in every answer. Each link
resolved to the expected mixed-library document, chunk, revision and
page. The text and original-view endpoints returned exact selections
and page boxes for all three reference quotes. The checks used the
Harness session API. Browser clicks remain a separate UI check.

During those chats the import counter advanced from about 10,400 to
11,543 of 50,261 files. Median end-to-end time was 92.7 seconds under
indexing load, with a range of 50.7 to 161.6 seconds. Repeat after
the remaining vectors are published to measure full hybrid performance.

A separate SQLite fixture covered all 50,255 articles and six PDFs,
with 2,938,337 passages. For each of the ten questions, both the raw
query and the cleaned chat query ranked the opening rule first and
handover second. A follow-up for the clearance returned the effective
date in the first two hits. The comic, botany, film and cell biology
controls kept the six project PDFs out of the first twelve hits. This
exercise measured lexical retrieval only. It did not run inference.

### Restart with a renumbered disk

Start a flat import and add a small directory tree on a supported Linux
volume. Stop cleanly and present the same volume with a different device
number. Check the original job ID, advancing publication and vector counts,
and a rescan of the tree. Mount an empty replacement in a disposable copy
of the test. The original data must remain available and no missing item
may be deleted until the operator explicitly rebinds the source.

## Qualification matrix

| ID | Environment | Exercise | Pass condition |
| --- | --- | --- | --- |
| D00 | onedrive | Run the [OneDrive demo](ONEDRIVE-DEMO.md) on an authorized folder. Repeat after an edit, rename, move out and disconnect. | Only the chosen folder is processed. Current answers and citations track verified revisions. No unauthorized reads or source writes. Report owner account type, timings, counts and limitations. SharePoint D16 remains independent. |
| D01 | lab | Rebuild isolated laptop profiles, then boot the file, inference, index and web roles in dependency order. Verify the guest IDs in the target inventory. Disconnect the employee uplink during an internal probe. | Private name resolution and peer connectivity survive. Guest storage is distinct and the employee network cannot reach management or inference directly. |
| D02 | lab | Load chat, open Knowledge, exercise the streaming chat connection and restart the encrypted socket forwarder. | Signed-in requests reach the intended service, unverified requests fail, recovery creates a fresh watch and no real socket is overwritten. |
| D03 | lab | Upload a synthetic PDF through Knowledge and trace the sidebar links by correlation ID. Also attach a harmless file in ordinary chat. | KB uploads and both source responses bypass the Harness app. Only bounded evidence enters chat. Ordinary attachment handling is separately documented. |
| D04 | lab | Interrupt the tunnel, indexer and worker one at a time during a read, approval and confirmed research. Restore each and reconnect twice. | Clients show bounded failures. No orphan jobs, duplicate actions or duplicate usage. The next eligible call succeeds. |
| D05 | hardware | Compare native host, VM process and VM container under idle and OCR load using the benchmark procedure below. | Reproducible raw measurements, approved limits and chosen default are recorded. Unsupported combinations remain blocked. |
| D06 | lab | Resolve each role separately. Install the same image digests on the laptop and three guests. Replace each container. | Only the expected services start. Durable records survive. Unsupported CPU, driver or image combinations fail before activation. |
| D07 | lab | Exercise fresh install, second install, upgrade, forced health failure, rollback, reinstall and uninstall with an existing database. | No unapproved overwrite, no accidental state deletion, no partial active version. The previous compatible app and data work after rollback. |
| D08 | lab | Install from a registry and from an offline bundle with network access disabled. Repeat with a corrupted artifact and a missing model. | Both valid installs agree on digests. Bad artifacts stop before execution. Missing optional models have an actionable local remedy. |
| D09 | review | Inventory direct and transitive dependencies, runtime images, OCR tools, weights, assets and drivers. Review upstream terms for each release. | Record license, source, redistribution decision, notices, commercial-use obligations and open alternatives. Block unresolved required dependencies. |
| D10 | lab | Replay a common corpus through Unix and network adapters including catalog pages, injected context, reads, planning, watch, cancel and usage. Expire one identity and mismatch versions. | Results and access decisions match for equivalent identities. Incompatible or unauthenticated calls fail closed. No silent downgrade or unbounded retries. |
| D11 | lab | Try an operator-approved DNS name, approved IP, invalid certificate, disallowed origin, stale concurrent edit and failed endpoint change. Restart. | Only admins can change settings. Rejected probes preserve the working version. No credential is echoed. A verified change needs no browser reconfiguration. |
| D12 | lab | Snapshot during indexing, restore in isolation, compare hashes and counts, reopen a citation, then test a missing catalog and relocated job paths. | Restore is coherent. Invalid state stops writes. Relocated operations wait for explicit rebinding. Original deployment remains intact. |
| D13 | browser | Use panel and standalone page simultaneously. Import, pause, refresh, resume, navigate, sign out and switch users. | Both surfaces show one job and library. Correct roles, links, cancellation, browser history and logout apply independently. No duplicate writer. |
| D14 | lab | Sign in to Harness as Alice and Bob in separate profiles and then switch accounts in the same browser. Verify account display, isolated histories, no stale streams, no cross-account workspace and KB-controlled access. Repeat D03 with Alice and Bob plus cross-tenant IDs. Exercise context injection, catalog, sources, snippets, research history, page images and downloads. | Only authorized data appears. Restricted names, counts, markers and bytes are absent for other readers, including on prior links. |
| D15 | tenant | Remove a nested group grant and an item grant during research and streaming. Simulate stale permission data. Recheck a saved citation. | Newly denied evidence is withheld before delivery. Streaming stops on revocation detection. Unknown grants never widen access. Record propagation delay. |
| D16 | tenant | Sync approved Graph sites through pagination, throttling, cursor expiry, rename, move and delete. Exercise SMB separately and OneDrive if enabled. | No cursor skips unresolved work. Withdrawn items disappear. Recovery converges with source and grants. Report unsupported connector variants separately. |
| D17 | lab | Fill a 10-byte fixture cache with two 5-byte versions. Insert a third, pin the oldest, switch bases, revoke access, re-fetch changed bytes and exhaust disk. | Evict the oldest eligible insertion only within that base. Protected data survives. Bypass if no room. No stale highlight or unauthorized hit. |
| D18 | browser | Open inline and bottom citations for the document set. Switch views, zoom, reload and replace a source. Open archived HTML in isolation. | Correct text and original destinations. Only verified spans marked. Ambiguity stays unmarked. Document HTML cannot execute in the authenticated application origin. |
| D19 | lab | Confirm the indexer owns credited jobs and both chat and planner use the same inference pool. Exercise the Aster fixture in both legacy planner placements. Confirm twice, cancel, lose browser presence across the configured grace period, reconnect and reach each budget boundary. | One confirmation and one progress row. Cancellation allows ordinary search. Indexer continues on browser loss, Harness pauses at grace expiry. Only completed jobs count once. |
| D20 | lab | Pause during OCR, interrupt an integrity pass, change equal-length content, then export a single base while other operations wait. Repeat on a full volume. | Hash changes detected. No conflicting publication or corrupt archive. Prior pause state restored. Temporary data cleaned and other bases unaffected. |
| D21 | hardware | Start two device-bound processes. Run concurrent requests. Crash one process twice and drain it. | Independent progress on both devices, bounded restart, readiness withheld until warm, no interruption on the healthy device. |
| D22 | hardware | Load two versions, change model profiles, interrupt staging, roll back, reuse a session after changing users and inspect reported context limits. | Only verified files activate. Version and user caches stay isolated. Active profile and reported capabilities match. |
| D23 | hardware | Compare independent GPUs and a supported local multi-GPU group. Request overlapping devices and a second rig with the same local GPU number. | One owner per physical GPU. Overlap refused locally. Separate hosts can both use device zero. Record peak host RAM and GPU headroom. |
| D24 | lab | Race two admissions against one slot, queue several users, cancel one, expire a heartbeat and send a delayed completion from a previous worker epoch. | No oversubscription, leaked slots, stale capacity or double release. Eligible users make progress under the chosen fair scheduling policy. |
| D25 | lab | Saturate the preferred model. Try pinned, flexible, vision, tool and long-context requests with a smaller fallback loaded. | Compatible replica first. Only approved flexible turns move tiers with disclosure. Pinned requests wait. Streaming model identity stays fixed. |
| D26 | hardware | Register and warm a second physical rig. Drain it during a stream, remove it, re-add it and disconnect it mid-answer. | Voluntary removal preserves streams. Sudden loss is explicit. No repeated tool execution, charge, KB relocation or URL change. |
| D27 | hardware | Replay the fixed request mix with one, two and several workers. Include cold and warm caches, short turns and long contexts. | Report throughput, queue p95, TTFT, errors and fallback fraction for each fleet size. Identify bottlenecks and unavailable configurations. |
| D28 | deferred | After capacity measurements, simulate host loss and review whether a second web, router or storage instance is justified. | Write a decision with recovery objectives, costs and writer ownership. No replication without tested recovery. |
| D29 | lab | Start the server and browser natively on Windows and Linux. Test TLS, persistence, identities, plugin retrieval, original links, shutdown and restart on both. | Platform-specific results for each target. Record any unsupported OCR, directory or engine options separately. |
| D30 | review | Match implementation and test revision, inspect outstanding defects, blocked cases and release evidence. Hand to the senior reviewer. | Record independent verdicts and explicit owner decisions. A checklist alone does not authorize release or deployment. |

## Benchmark protocol

Before collecting results, agree on a target workload, acceptable tail wait, memory headroom, failure rate and per-profile speed floor. Record the values with the test plan. No universal performance target has been measured here. Run at least three cold starts and twenty warm requests per configuration for exploratory comparison. For a release decision collect a representative sustained trace, report sample size and show uncertainty for small samples. Compare identical workload mixes at fixed concurrency and separately as concurrency rises.

Measure monotonic timestamps for arrival, admission, first token and completion. Queue time is admission minus arrival. Report both arrival-to-first-token and admission-to-first-token. Record input tokens actually evaluated per prefill second and tokens after the first per decode interval. Report completed requests and output tokens per wall-clock second across workers separately. Include cancellations, errors and failed runs in totals. Never average per-request token rates as fleet throughput.

## Evidence and exit rules

Use the [receipt template](REVIEW.md) per change. Attach an operator-reviewed record per applicable matrix row with exact observed results. The starter evidence checker validates completeness only. It cannot certify identity, security, a real test run or release readiness. D28 remains deferred. D30 is a human review after the implementation gates. Where a case needs unavailable infrastructure, write the blocker, prerequisite and rerun command. Continue independent local tests. Never label a blocked case passed.
