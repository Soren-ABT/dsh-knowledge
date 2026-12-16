# Standalone credited research

The standalone KB owns credited research when the private bridge and a planner route are configured. Configure the planner and Harness chat model to use the approved inference pool. The existing research tool still asks once for confirmation, shows one progress timeline and returns checked findings for the foreground chat to synthesize. The dedicated indexer requires a verified Knowledge reader and a persistent SQLite store. Harness-led research in other deployment modes keeps its existing browser-presence grace period.

## Approval, reconnect and restart

- The indexer records approval and the selected libraries before requesting inference. It identifies the job by the authenticated reader and chat turn. The same question, scope and step limit attach to the existing job. A different request in that turn conflicts rather than starting another credit.
- A broken connection detaches its subscriber. Harness retries an approved subscription from the last received step. A Stop uses a separate route and checks the saved cancellation even if the job has become dormant after a restart. A completely unreachable indexer cannot acknowledge Stop. Do not assume that closing the browser cancels work.
- The indexer reserves each of the maximum 16 planner steps in SQLite before calling inference. An interrupted planner call consumes its reserved step. Timed activity messages are transient. The checkpoint holds the public steps and supporting passages.
- A restarted indexer keeps the job dormant until the same authenticated reader attaches using the original turn. An active Harness call can receive a fresh reader delegation from the signed-in page. If the bridge requests sign-in, reopen the original chat after signing in. This does not recreate a tool call after Harness itself has ended the turn.
- Before restoring or replaying evidence, the indexer checks current visibility, publication and chunk identity. Session revocation or authorization failure withholds saved evidence. SharePoint permission refresh and directory membership still follow the configured sources and authentication backend.
- A completed report and its single attributed credit commit in the same SQLite transaction. Replays do not add credits. No credit is recorded for a cancelled, unavailable or partial outcome.

SQLite holds bounded progress excerpts and reports alongside checkpoints. Keep its profile files and backups subject to the same access controls as the KB. The next research request after 24 hours retires the stored payload of older jobs. The approval key remains so the same turn cannot run again after its report expires. Existing chat history retains any content it already received.

## Queue and timing

The standalone service admits up to 16 investigations. Each waits for one planner call at a time, then releases its slot before the next search. The default is one planner slot. Set `DSH_KNOWLEDGE_PLANNER_SLOTS` between 1 and 16 to match the configured background inference capacity. Increasing it does not add workers. Interactive chat has its own admission path. The router gives queued background work a turn after a burst of eight eligible interactive requests.

New durable jobs have a five-minute watchdog per planner call. The private pool sends HTTP 102 while a healthy worker is busy and at admission. Waiting in the local FIFO consumes no generation budget. The watchdog advances on queue signals. Other providers without this extension still have a five-minute call bound. Earlier saved jobs and the non-durable research path retain their original deadline.

The administrator sees wall time from approval to the terminal result, including queue time and downtime for resumed jobs. Add concurrent jobs' durations separately. Only completed jobs consume credits. A canceled or partial investigation still contributes time. Minutes per credit use timed completed jobs. Minutes per token use the ratio of total elapsed minutes to input plus output tokens for fully metered jobs. Output rate uses generated tokens divided by estimated inference seconds. Partial provider measurements are identified by the metered call count. Older credits without measurements remain in the credit ledger. Estimated inference time includes provider overhead and excludes known queue delays. It is unsuitable for hardware billing.

## Local evidence

Each model turn contributes at most one decision. A single search decision can schedule a primary query and two independent follow-ups, including in the first step. A job has 16 steps and 12 searches. A fragmented or multi-call response cannot execute a partial action. The planner asks for one valid action again and reports bounded error categories. Failed quote checks identify the positions the model needs to correct. After two unsuccessful corrections, verified findings may be returned as partial. A partial report earns no credit.

The answer model sees verified excerpts. When numbers come from an identifiable table already visible to the planner, a short heading travels alongside those rows. Each excerpt has its own reference so that two claims from the same chunk can open different highlights. Planner source IDs stay in the saved trace. Keep provisional plans and unverified search guesses out of the answer input.

The [grounding trial](../benchmarks/grounding/README.md) exercises the planner and the reader using a private test library. An isolated trial has no billing or user session. Its report and UI qualification are tracked separately.

Run `node_modules/.bin/vitest run tests/tool-contract.spec.ts -t 'durable standalone research'` on a host with Unix socket support. The fixture uses a deterministic planner, the real private socket and a reopened SQLite store. It covers transport interruption, ordered replay, duplicate and conflicting requests, explicit cancellation, fresh-reader recovery, the retained step budget, publication withdrawal, and a single credit across replay. The restart fixture reuses in-memory base catalog metadata while reopening SQLite. It does not qualify browser recovery, crash during a filesystem fault, live source revocation or Windows deployment.
