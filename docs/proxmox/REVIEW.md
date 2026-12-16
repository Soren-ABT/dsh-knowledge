# Engineering and review agreement

## Who owns what

Sol implements one bounded slice at a time and produces a reproducible evidence packet. The senior reviewer independently runs the tests, checks the diff against the actual baseline, cleans up integration issues and returns or accepts the slice. The system owner decides when to expose services, change live data, publish a release or incur external costs.

Work in the owner's fork on a dedicated development branch. Keep the audit candidate, upstream main, the published plugin release and the planning branch separate. Follow repository instructions and CONTRIBUTING.md. Pin the plugin and host revisions. Record other local changes and leave them intact. Do not advance an audit verdict across a changed revision.

## What good code means here

| Quality | Acceptable evidence | Return for correction |
| --- | --- | --- |
| Clear ownership | A short explanation of which service owns the state, who can mutate it and how to recover | A second KB writer, duplicate research loop or storage mutations in the UI |
| Readable changes | One purpose per change, descriptive domain names, explicit inputs and outputs, comments on invariants and non-obvious tradeoffs | Mixed formatting churn, copied implementations, speculative frameworks or explanations of obvious syntax |
| Correctness | Runtime validation at trust boundaries, strict TypeScript, exhaustive state handling and tests for denial, failure and interruption | Unchecked casts, new blanket suppression, disabled tests or assuming incoming JSON has the declared type |
| Concurrency | A documented lock or transaction boundary, finite queue, cancellation, idempotent cleanup and deterministic race tests | Unbounded promises, blocking I/O on the main path, a timeout that leaves a writer running or releasing another request's lease |
| Privacy | Minimal responses, bounded public progress, no private paths, role checks on server and evidence across reader switches | Whole source sent to chat, browser-supplied identity, new GPU or admin listeners open by default, logging secrets or raw document text |
| Operations | Health checks that reflect real readiness, trace IDs, useful errors, measurable budgets and documented rollback | Always-ready probes, invented throughput, destructive migration without a recovery test or silent fallback |
| UI | Existing Harness controls, accessible keyboard and focus behavior, light and dark themes, clear busy, empty, denied and disconnected states | Parallel UI kits, duplicate prompts, fabricated citations, highlights on an unverified location or stale reader data on logout |
| Dependencies | Reuse existing code first. Explain need, maintenance, licensing and offline cost of additions | Silent host version jumps, paid service requirements, unreviewed assets, bundled credentials or unpinned executable downloads |

### Working practices

- Follow neighboring TypeScript conventions. Prefer discriminated unions, plain data and injected clocks, cancellation and external I/O. Extract a helper once it has a clear contract. Avoid abstractions invented solely for future scale.
- Check authorization before work and again where data crosses a boundary. A cache key is not an access decision. Never count, time, rank or display restricted data as a user-visible side effect.
- Handle malformed inputs with specific errors. Preserve original errors internally with sensitive material removed. Never report a clean outcome by swallowing an exception. Log only purpose-limited operational data under the retention policy.
- Keep old interfaces working during migration. Introduce opt-in transport changes with clear rollback. Confirm the previous route remains usable. A downgrade must never widen the visible document set.
- Name tests for observable behavior. Use real temporary files, sockets and transactions for semantics that mocks cannot demonstrate. Use deterministic fixtures for clocks, model output and interruption points. Always clean up owned resources in teardown. No sleep-based correctness assertions.
- For race-sensitive work, test two actors, duplicate delivery, cancellation before and after acquisition, late completion, lost connection and restart. Prove the invariant on the outward result and on disk, not just by inspecting a mock call count.
- Add one regression for each confirmed defect. Demonstrate it fails on the relevant old code when practical. A passing narrow test is insufficient when the change also affects browser state, persisted data or native workers.
- Use focused commits with a clear reason, e.g. `test(bridge): distinguish a lost watch from user cancellation`. Keep generated bundles, environment files, profiles, raw logs, model weights and real documents outside commits.

## Scope boundaries

**In scope** are the assigned IDs in TODO.md and the smallest code, docs and tests that prove them. New deployment tools and engine managers need explicit package boundaries. The plugin may expose stable interfaces without assuming ownership of CUDA, hypervisor configuration or fleet credentials.

**Deferred** are native Windows support, a cluster scheduler, automatic multi-writer storage, unmeasured optimization targets and pool-wide model sharding. Treat on-premises SharePoint as its own compatibility question. Keep the Ubuntu lab and SharePoint Online path first.

**Outside this assignment** are unrequested rewrites, live tenant access or host changes, credential collection, production installation, publishing a release, modifying other maintainers' repositories, cloud prompt forwarding, changing the active model collection and unrelated demo branding. A test package must not alter an employee profile or start a real provider by import.

## Before requesting review

1. Re-read the task and inspect every changed file. List the affected surface and why it needs the change.
2. Run the starter tests and the smallest relevant real plugin tests. Then run the required repository checks for the touched code from CONTRIBUTING.md. Show the exact command, working directory, revision, exit status, passing, failing and skipped counts. Identify any baseline failure separately.
3. Exercise the applicable [acceptance rows](ACCEPTANCE.md) in their named environment. Record unavailable dependencies and failed attempts honestly. Keep real evidence private and reference sanitized artifacts. A blocked lab task can coexist with a complete local prototype.
4. Confirm there is no accidental binary, secret, generated change or unrelated edit. Verify the rollback procedure. Leave a clean explanation of unresolved risks and the next runnable task.

### Receipt template

Copy into the development review record for each slice. Keep receipts out of the published package.

```text
Task IDs and user-visible outcome
Base commit, candidate commit or diff digest, DSH pin
Changed files and owning services
Before / after reproduction
Commands, environment, exit codes, counts and skips
Required acceptance observations and sanitized evidence references
Failures, blockers, unresolved assumptions and decision owner
Resource cleanup and rollback result
Next smallest step and exact rerun command
```

For the optional evidence completeness check, maintain a local JSON array with one current observation per ID. Replace the example with actual data. Use separate history for earlier attempts.

```json
[
  {
    "id": "D01",
    "revision": "<full implementation commit>",
    "environment": "lab",
    "result": "blocked",
    "observed": "No three-guest lab available",
    "reviewer": "<reviewer>",
    "artifact": "<private evidence reference>"
  }
]
```

## Senior review and cleanup procedure

Reproduce independently using a clean environment. Start with the smallest contested case, then inspect trust boundaries, error handling, races, migration and rollback. Look for a simpler change that preserves behavior. Remove obsolete glue, duplicated policies and test-only paths in production. Preserve the contributor's work where it is correct. Record a reason for each decision. After a correction, rerun affected checks and update the candidate revision.

Classify reports as confirmed, already fixed, duplicate, unsupported, needs evidence or accepted limitation. A genuine independently identified defect still counts if another reviewer fixed it first. Track origin and unique cause separately. Reject a bad proposed patch independently of the underlying finding.

Before a production handoff, retain the project's independent review gate. Use the same frozen implementation revision and equal briefs for Qwen4 35B A3B INT8 KV, Flash Next GPTQ, local DeepSeek 96 GiB and an independent senior reviewer. Require two complete clean rounds across all four. Rerun after confirmed fixes. A planning document, model consensus or a skipped environment cannot establish production readiness. These reviews are a later explicit activity. This guide starts none.
