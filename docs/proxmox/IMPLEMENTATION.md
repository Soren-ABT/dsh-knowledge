# Deployment implementation record

[Four-guest lab handoff and citation checks](LAB-HANDOFF.md)

This branch is a candidate for isolated testing. Each row lists runnable work and separate evidence still required by the [acceptance matrix](ACCEPTANCE.md). The [operator guide](../../deploy/README.md) covers installation. The earlier [baseline](BASELINE.md) records a different revision.

| Cases | Implemented, with local evidence | Still open |
| --- | --- | --- |
| D00 | OneDrive sign-in, one confirmed folder, incremental rescan and restricted access. Mock Graph tests | Owner consent and real OCR, citation, move and removal demo |
| D01–04 | Native service, gateway, TLS bridge and portal. Two simulated directory readers, separate HTTP chat fixtures, direct KB upload, retrieval, restart and transport recovery | Three Ubuntu guests, live Harness admission, upstream web authentication and failure drills |
| D05 | Capacity fixture and measurement plan | Bare metal vs VM vs container on the target GPU |
| D06–09 | Versioned runtime lock, build paths, Compose roles, digest-pinned and offline installer, rollback and licensing inventory template | Docker daemon, real registry and disconnected hosts, hardware dependencies and redistribution review |
| D10–11 | Existing Unix channel plus TLS protocol v1, validated profile selection and rollback, signed-in admin dashboard | Site certificates and address change across physical hosts |
| D12 | Offline single-writer snapshot, integrity verification and fresh restore with PDF and search check | Actual production volumes, mounts and directory jobs |
| D13–15 | Shared panel and reader delegation with server-side visibility checks, employee routing, sign-out and revocation fixtures | Real directory and independent browser sessions, nested memberships and live source permissions |
| D16–18 | Graph and SMB paths, versioned recoverable Graph byte cache, viewer and citation tests | Tenant and SMB change matrix, live scanned originals, cache pressure and browser checks |
| D19–20 | Credited indexer planning, progress and approval, research journal and recovery. Existing hash, maintenance and archive workflows | Actual models, restart recovery from a live Harness, interrupted OCR and exported library restore in the lab |
| D21–27 | Manager, asset verification, worker control, shared router, foreground adapter and synthetic multi-worker fixtures | Physical GPU and engine configurations, second machine, tenant workloads and capacity results |
| D28 | Defer replication and orchestration until measured. Keep one writer and restore from a verified snapshot | Agree recovery objectives after measurements |
| D29 | Native Node processes and Windows/Linux CI definition. Linux local tests | Native Windows run, OCR and Windows domain integration. Linux guest is required for the documented Samba configuration |
| D30 | Independent functional review and evidence collection tracked separately from live deployment | Two clean rounds on the same code revision and field qualification |

## Reproduce

Run the tests from a clean source checkout with the pinned SDK. Use a disposable DSH_HOME. Never use an employee profile or a tenant to run these fixtures.

```sh
npm run typecheck
npm test
npm run build:server
npm run test:server
node --test docs/proxmox/starter/tests/*.check.ts
node scripts/verify-package.mjs
node scripts/smoke-worker-protocol.mjs
node deploy/inference/test/capacity.mjs
docker compose -f deploy/compose.yaml --profile '*' config --quiet
```

The local portal test uses a DOM fixture. The installer tests use a substitute Docker CLI. The inference tests use real sockets and simulated engines. The standalone gateway test generates disposable certificates with OpenSSL. See [research recovery](../../deploy/RESEARCH.md) for recovery limits. No count of clean review passes replaces the external acceptance evidence.

## Local review log

An additional Chromium trial logged two synthetic employees in and out in the same browser. The shared gateway routed both to their assigned fixture backends. This covers the browser and routing path. It leaves the signed-in Harness and directory checks open.

| Starting candidate | Independent functional findings | Repairs in the following candidate |
| --- | ---: | --- |
| `61eb3bc` | 10 | Renew chat delegation after transient errors, pass the public Harness authority, apply acknowledged drains immediately, budget inline images, clean up deleted libraries, cancel paused OneDrive removal, repair missing originals, store declined jobs atomically, validate restore inventory and allow slow worker startup |
| `bc03f96` | 3 | Revalidate the approved selection before inference and credit, expose indexer-only placement to admins, and suppress unsupported OneDrive commands |
| `fd3aa8c` | 2 | Present interactive first-run setup and navigate through the gateway on account changes. Tie workspace expiry to the actual KB session |
| `870ebcc` | 1 | Keep delegated embedding repair in the authorized folder sync and avoid scheduling an unsupported unattended rebuild |
| `59897ed` | 2 | Keep draining workers registered until responses finish, and enforce smaller original cache limits at startup and on hits |

The standalone page also reuses the existing indexed text and original viewers. A Linux Chromium trial searched a synthetic PDF, opened the matching indexed text, switched to the rendered original and closed back to the search results. The isolated CLI trial installed the bridge package into a disposable 0.2.2-rc.5 web profile and reached the authentication boundary. The local development SDK links point at rc.4. The staged runtime uses a separate rc.5 lock and was exercised outside the checkout. A signed-in, end-to-end employee Harness trial is still required.

## Shared inference and measurement checks

The development run used Node 24.22.3 on Linux. See [the queue and research contract](../../deploy/RESEARCH.md) and [the master checklist](MASTER-CHECKLIST.md) for the live checks. These preliminary reviews identified problems and do not count toward the clean release streak.

| Area | Reproduction or observation | Regression check |
| --- | --- | --- |
| Busy worker | A foreground turn returned HTTP 503 behind an active planner. Extending the queue alone still left a short generation budget. | Use a 150 ms queue, 350 ms hold and a 400 ms response with a 650 ms adapter budget. The answer must stream to completion. |
| Stop | Cancelling one generation returned a worker error to the other reader sharing that process. A queued reader could also time out before a recycle heartbeat. | Stop through the foreground adapter. Let the other stream finish, recycle and warm the engine, then admit the waiting reader. Exercise a 1,000 ms heartbeat and 150 ms queue. |
| Fair turns | Staggered short requests could occupy enough KV capacity to prevent a longer one from ever fitting. A second rig could consume the first rig's turn. | After eight chats, preserve capacity for a 3,500-token request on a 4,096-token worker while a second rig accepts an independent investigation. Preserve normal per-reader limits. |
| User attribution | Shared planner identity could pool distinct users under one queue allowance. | Run 16 signed-in fixture readers through the private bridge with 16 simulated engine slots. Expect 16 completed investigations, 32 metered calls and exactly 16 credits. |
| Reader checks | Rechecking a source after waiting in the queue could inflate inference time. A hung search or quote lookup could keep a job open. | Bound each read. Stop during quotation lookup. Denial adds no model call. Test an eight-minute wait before an unresponsive lookup. |
| Accounting | Output-limit retries lost their time estimate. A withheld replay could display a false completion warning. | Retain timed attempts, keep the actual replay reason and verify the ledger before and after reopening SQLite. |

On the local router revision `61a46e9`, the six targeted mixed-workload regressions passed on three consecutive executions. The fixed capacity fixture ran 20 synthetic requests at concurrency six for each configuration. All 60 completed without errors or fallback.

| Simulated workers | Simulated rigs | Peak simultaneous turns | Queue p95 | Arrival to first token p95 | Admission to first token p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 1 | 612 ms | 614 ms | 2 ms |
| 2 | 2 | 2 | 375 ms | 376 ms | 2 ms |
| 4 | 2 | 4 | 104 ms | 105 ms | 3 ms |

The engines emitted fixed synthetic text. D27 still requires physical workers, realistic prompt lengths and actual generation. Keep the lab running until the owner finishes the demo. Confirm which live services route through the pool and which connect directly to Strata before applying these results to the lab.

## Reader and command-line recheck

The [reader assessment](../../benchmarks/grounding/READER-REVIEW.md) predates the software at `00e0f8f`. Preserve those grades for comparison. A missing quotation, an incorrect calculation on a correct quotation and a misplaced highlight are separate failure modes.

| Observed issue | Repair and local check |
| --- | --- |
| Module-mode input to Node caused a worker to exit. The plugin reported an OCR problem for a PDF with native text. | File-based parser, pattern and lexical workers start with their own arguments. The CLI smoke test imports a two-page PDF, counts both pattern matches and retrieves page two from a file-backed database. The original 103-document fixture also imported successfully in module mode. |
| An excerpt omitted a speaker, question, or the subject of an action. | Restore bounded contiguous text only from already revealed evidence. Recheck the citation and access. Keep the shorter excerpt if verification fails. Test repeated text, hidden gaps, clipped dialogue and page breaks. |
| A caption or omitted row changed how the writer interpreted a grid. | Use printed labels from one visible table. Preserve suppressed cells, reject rows of inconsistent width, and repeat the header after a different grid or a skipped first row. Check the exposed end of a later crop. A bare Source column does not introduce a note. |

The first targeted review reported four issues. A recheck confirmed those fixes and found three related cases. The final targeted recheck confirmed the three repairs. The module-host test and [PDF replay](../../benchmarks/grounding/LOCAL-TRIAL.md#reading-the-returned-material) passed locally. The actual model's response to these changes and the live service still need testing.

For an independent run check out this exact candidate, build from source, run the commands above and continue with the [review agreement](REVIEW.md). Track each finding once by observable effect. A confirmed bug resets the two-round clean count. Treat blocked infrastructure tests as unverified.
