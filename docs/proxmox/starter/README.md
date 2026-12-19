# Runnable reference scaffold

This directory contains small executable examples and ports for later implementation. The plugin does not import these files. There is no production listener, login provider, database, fleet daemon, real installer or runnable container image here. No dependency installation is needed for the starter tests on Node 24.9 or newer. The HTTP fixture opens temporary loopback ports and closes them at test teardown.

From the repository root on Linux, run:

```sh
node --test docs/proxmox/starter/tests/*.check.ts
node docs/proxmox/starter/src/qualification.ts
```

In this directory alone, run `npm test`. With the repository development dependencies already installed, run the two checks below from the repository root. The Compose command only validates the template. Do not start or pull it.

```sh
node_modules/.bin/tsc -p docs/proxmox/starter/tsconfig.json
docker compose --profile '*' -f docs/proxmox/starter/lab/compose.yaml config --quiet
```

For actual plugin work, follow [the source setup](../../../CONTRIBUTING.md#development-setup) for the pinned Harness SDK. Keep the existing forked Vitest pool. Use the following focused baseline from the plugin root, with an isolated test profile and no live provider. Then run the full required checks for your change.

```sh
node_modules/.bin/vitest run --maxWorkers=2 \
  tests/index-channel.spec.ts tests/tool-contract.spec.ts tests/chat-citations.spec.ts \
  tests/deep-research.spec.ts tests/sharepoint.spec.ts tests/integrity-worker.spec.ts \
  tests/processing-pause.spec.ts tests/export-publication.spec.ts \
  tests/raw-citation-http.spec.ts tests/acl.spec.ts
```

## What to reuse

| File | Demonstrates | Still required in the real adapter |
| --- | --- | --- |
| [ports.ts](src/ports.ts) | Contracts for caller identity, KB requests, viewer, sync, engine, admin and installation | Bind to existing DSH types and runtime validators. No trust may be inferred from an interface |
| [boundaries.ts](src/boundaries.ts) | Canonical route separation, approved origins, permission freshness, public field selection and eviction planning | Real proxy normalization, production identity and access checks, byte caps, file locks and atomic eviction |
| [workflow.ts](src/workflow.ts) | Change page ordering, cancellation and revocation during streaming | Reuse existing retry journal, source verification and policy enforcement. The example does not persist anything |
| [research.ts](src/research.ts) | Confirmation, cancellation, grace expiry and terminal transition examples | Durable idempotency, receipts, active clock accounting and browser reconnect with a verified owner |
| [panel.ts](src/panel.ts) | Shared mount and disposal contract | Actual React panel adapters, session validation, viewer integration and browser checks |
| [operations.ts](src/operations.ts) | Probe before settings commit, install preflight and graceful drain | Authentication, versioned storage, artifact verification, rollback and worker supervision |
| [routing.ts](src/routing.ts) | Static worker eligibility, device exclusion, lease ownership and approved fallback | Worker authentication, heartbeat renewal, fair queue, memory accounting, worker epochs and cross-process admission |
| [queue.ts](src/queue.ts) | Bounded waiting, per-reader FIFO, round robin, cancellation and expiry | Durable admission transaction, deadline notifications and separate budgets for background work |
| [qualification.ts](src/qualification.ts) | Task-to-case consistency and optional receipt completeness | Independent observation and a human release decision |
| [lab](lab) | Two DSH role fragments and a Compose shape per guest | Real pinned images, non-root UIDs, private socket directories, encrypted tunnel, state mounts, proxy, TLS, service identities, DNS and network policy |

The role fragments are examples, not complete profiles. Check effective entries after installing the package, especially any automatically added combined entries. The two private socket paths are distinct. A bind mount on one guest does not connect it to another. Read the repository IT runbook before testing the split.

## OneDrive demo first

Start with [D00](../ONEDRIVE-DEMO.md). The Graph fixture suite in the repository root runs with `node_modules/.bin/vitest run tests/sharepoint.spec.ts`. Add delegated and folder-bound coverage there. The current fixture suite cannot attest to live Microsoft account access.

## Evidence check

For D00 use `node docs/proxmox/starter/src/qualification.ts --demo <full-commit-sha> <demo-receipts.json>`. Use a separate array with ID `D00` and environment `onedrive`. Keep live evidence private. An empty file, a lab fixture or a SharePoint receipt cannot satisfy the demo gate. The deployment gate below excludes the personal demo.

From the repository root, run `node docs/proxmox/starter/src/qualification.ts <full-commit-sha> <receipts.json>` with the [receipt format](../REVIEW.md). A missing or non-passing current receipt returns a nonzero exit. D28 is deferred. A successful result only checks metadata on D01–D27, D29 and D30. It does not certify a deployment. No real receipt is included.

These examples are intentionally outside the plugin build and its default Vitest file pattern. Port the *behavior* to tests against the production entry point. Never make the plugin depend on a file under docs.
