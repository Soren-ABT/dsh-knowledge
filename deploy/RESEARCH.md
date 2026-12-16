# Standalone credited research

The standalone KB owns credited research when the private bridge and a planner route are configured. Configure the planner and Harness chat model to use the approved inference pool. The existing research tool still asks once for confirmation, shows one progress timeline and returns checked findings for the foreground chat to synthesize. The dedicated indexer requires a verified Knowledge reader and a persistent SQLite store. Harness-led research in other deployment modes keeps its existing browser-presence grace period.

## Approval, reconnect and restart

- The indexer records approval and the selected libraries before requesting inference. It identifies the job by the authenticated reader and chat turn. The same question, scope and step limit attach to the existing job. A different request in that turn conflicts rather than starting another credit.
- A broken research connection detaches its subscriber. Harness retries an approved subscription on short transport interruptions and resumes after its last event sequence. A Stop on a connected transport cancels the job separately. If the connection is already unavailable, it cannot deliver Stop and the indexer remains subject to its original deadline and reader-session lifetime.
- The indexer reserves each of the maximum 16 planner steps in SQLite before calling inference. It saves completed step state and progress together. On process restart it restores that checkpoint when the same reader, signed in again, attaches using the original chat turn and request. An interrupted planner call consumes its reserved step. The original five-minute wall time includes downtime. A job stays dormant until an authenticated reader attaches. The browser does not automatically recreate an ended Harness tool call.
- Before restoring or replaying evidence, the indexer checks current visibility, publication and chunk identity. Session revocation or authorization failure withholds saved evidence. SharePoint permission refresh and directory membership still follow the configured sources and authentication backend.
- A completed report and its single attributed credit commit in the same SQLite transaction. Replays do not add credits. No credit is recorded for a cancelled, unavailable or partial outcome.

SQLite holds bounded progress excerpts and reports alongside checkpoints. Keep its profile files and backups subject to the same access controls as the KB. The next research request after 24 hours retires the stored payload of older jobs. The approval key remains so the same turn cannot run again after its report expires. Existing chat history retains any content it already received.

## Local evidence

Run `node_modules/.bin/vitest run tests/tool-contract.spec.ts -t 'durable standalone research'` on a host with Unix socket support. The fixture uses a deterministic planner, the real private socket and a reopened SQLite store. It covers transport interruption, ordered replay, duplicate and conflicting requests, explicit cancellation, fresh-reader recovery, the retained step budget, publication withdrawal, and a single credit across replay. The restart fixture reuses in-memory base catalog metadata while reopening SQLite. It does not qualify browser recovery, crash during a filesystem fault, live source revocation or Windows deployment.
