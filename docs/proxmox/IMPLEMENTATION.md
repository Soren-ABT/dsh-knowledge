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

For an independent run check out this exact candidate, build from source, run the commands above and continue with the [review agreement](REVIEW.md). Track each finding once by observable effect. A confirmed bug resets the two-round clean count. Treat blocked infrastructure tests as unverified.
