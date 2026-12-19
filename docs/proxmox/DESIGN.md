# Implementation design and contracts

Read the [deployment map](README.md) first. This is a target design anchored to 0.9.21. The HTTP contracts, task states and storage additions below are proposals for implementation and testing. The runnable examples are isolated from the plugin. The owning service remains the authority for every decision.

## Decisions to preserve

1. **One corpus owner.** VM 102 owns the index, source bindings, policy, permissions, processing, publication and exports. Use one supported writer. Do not place live SQLite files on a shared volume between hosts. Only the KB service needs source credentials.
2. **One UI implementation.** Mount the existing panel through a DSH adapter or standalone shell. Use one backend. Start with a common origin. Delay cross-origin sessions until both routes are qualified.
3. **Portable boundaries.** A laptop uses separate processes or containers. The Proxmox lab uses three Ubuntu KVM guests. Physical nodes can replace the guests over authenticated interfaces. Use stable service names. A URL alone is never authorization.
4. **Private inference.** Keep user prompts and document evidence on approved infrastructure. Use one private router endpoint. The router chooses a worker for a turn and holds the lease until the stream actually ends. It does not store chat history.
5. **Incremental delivery.** Begin with the [OneDrive demo](ONEDRIVE-DEMO.md) in a single test profile. For infrastructure, prove the current private bridge first. Keep the socket path available when adding an opt-in network transport. Leave combined-profile behavior, public tool names and DSH package exports compatible.
6. **Recovery over convenience.** Preserve old published revisions where current policy permits. Withdraw inaccessible revisions promptly. No cache, citation, resumable job or fallback route may restore access after revocation.

## Where to implement each change

Paths in this table are relative to the repository root. Extract the minimum needed seam. Search again if the implementation revision differs.

| Area | Existing code to read | Next adapter or test |
| --- | --- | --- |
| Split request | `src/bridge.ts` (IndexClient), `src/tool-knowledge/index-channel.ts`, `index-host.ts` | Map the current watch and exchange protocol to an injected transport. Keep a real socket case in `tests/tool-contract.spec.ts` and connection cleanup in `tests/index-channel.spec.ts` |
| Access | `src/knowledge/http.ts`, `acl.ts`, `search.ts`, `src/tool-knowledge/tool-access.ts` | Reuse the authorized search and per-document read checks. Extend `tests/acl.spec.ts` and `tests/auth-http.spec.ts` for delegated calls |
| Processing | `src/knowledge/sharepoint.ts`, `directory-scan.ts`, `document-processing.ts`, `store.ts`, `chunkdb.ts` | Preserve current handling of withdrawn, skipped and failed revisions. Test replay, pause, cursor recovery and permission changes in `tests/sharepoint.spec.ts` |
| File access | `src/knowledge/original-stream.ts`, `citations.ts`, `citation-text.ts`, `src/ui/client/source-viewer.tsx` | Separate the optional disk cache from existing viewer caches. Add revision and stream cases in `tests/raw-citation-http.spec.ts` and `tests/citation-view-resilience.spec.ts` |
| Research | `src/tool-knowledge/research.ts`, `research-tool.ts`, `research-activity.ts`, `chat-citations.ts` | Preserve one model-directed investigation loop. Cover both planner locations and replay in `tests/deep-research.spec.ts` and `tests/chat-citations.spec.ts` |
| Web | `src/ui/client/index.tsx`, `KnowledgeSection.tsx`, `api.ts`, `panel-store.ts` | Move shell plumbing behind a mount boundary. Test real navigation, reader switch and abort with `tests/panel-interaction.spec.mjs` and browser automation |
| Recovery | `src/knowledge/base-export.ts`, `export-recovery.ts`, `integrity-worker.ts` | Preserve the export lock and prior pause state. Test restart and unavailable source in `tests/export-publication.spec.ts` and `tests/integrity-worker.spec.ts` |
| Packaging and compute | Separate deployment tooling and engine adapters | No fleet management in the KB plugin. Define ownership and versioning before introducing another package. Compare the existing provider's queue behavior with direct engine calls |

## Request and file paths

```mermaid
sequenceDiagram
    participant U as Employee browser
    participant P as HTTPS proxy
    participant H as Harness
    participant K as KB service
    participant R as Model router
    participant G as GPU worker
    U->>P: Signed-in chat question
    P->>H: Chat stream
    H->>K: Search with caller and reader authorization
    K->>K: Resolve scope, filter, rank, recheck
    K-->>H: Bounded excerpts and citation handles
    H->>R: Request with model and capabilities
    R->>G: Reserve capacity and generate
    G-->>R: Tokens or tool actions
    R-->>H: Stream on the same lease
    H-->>P: Answer and source links
    P-->>U: Render reply
    U->>P: Open original
    P->>K: Authorized KB route
    K->>K: Verify access and exact revision
    K-->>P: File stream or unavailable
    P-->>U: Sidebar view
```

The diagram shows one retrieval cycle. The chat model may ask for more searches. No full file, crawler credential, raw path or authorization token belongs in the model prompt. The browser must never need the router password or a direct GPU address. Ordinary chat attachments have a different upload path. Clearly label it and decide whether to disable it on managed installations before promising an all-KB document policy.

### Existing transport constraints

The socket carries one conversation per stream and a bounded message queue. Read the schema in `index-host.ts` for current limits, including search top-K 1–8, query length up to 2,000, catalog pages up to 100 and 3–16 research steps. Preserve the exact schema at the boundary. The watch grants a server-generated run identifier. The model must never invent an identity, run token or approval. Do not expose the socket protocol on an unauthenticated port.

### Proposed service contract v1

Use a separate private service origin. The table specifies behavior for an adapter and is not a list of existing endpoints. Reuse existing public `/knowledge/*` browser APIs and existing validation where applicable. Never alias a private path into the browser proxy.

| Proposed request | Required inputs | Response or effect |
| --- | --- | --- |
| GET /v1/capabilities | Verified service and compatible major version | Supported operations, limits, protocol versions and readiness without secrets |
| POST /v1/query | Reader, session and validated discriminated catalog, context, search or read input | Scoped page or bounded evidence with revision and opaque references |
| POST /v1/research | Verified approval, question, authorized base scope, idempotency key | One job ID. Same identity, key and payload return the same job. Conflicting reuse returns conflict |
| GET /v1/research/{id}/events | Reader, owner scope, last consumed sequence | Ordered public progress stream and terminal status. Resume strictly after the cursor. Return explicit resync if history expired |
| POST /v1/research/{id}/cancel | Owner, job ID and request key | Stable terminal outcome. Repeated stops do not create new work |
| GET /v1/usage | Authorized admin and bounded reporting window | Completed runs and distinct readers. No question text |
| POST /v1/settings/probe and PUT /v1/settings | Settings admin, allowed origins, server-side trust references, expected revision on write | Validate both peers, then save atomically or retain prior settings |
| POST /v1/generate | Authenticated caller, capability constraints, sanitized messages, cancellation and deadline | Admitted model and streamed output, or bounded queue/unavailable response |
| POST /v1/workers/register, /heartbeat, /drain | Enrolled worker identity or authorized operator, instance epoch, devices and observed capabilities | Renewable registration, bounded lifetime and drain state. Reject stale epochs |

Require TLS with authenticated service peers. For reader actions validate a short-lived assertion from the trusted identity layer, including audience, issuer, tenant, subject, session, expiry and intended operation. Use the host's supported identity mechanism where possible. Do not mint a substitute identity from browser headers. Handle service-only actions explicitly. A denied delegated request cannot retry in service mode.

Validate wire data at runtime, including version, payload size, bounded arrays and enums. Distinguish invalid input, missing identity, forbidden operation, hidden resource, stale state, overload, unavailable peer and deadline. Use safe summaries and trace IDs. Unknown protocol versions stop before side effects. Retry only safe reads or idempotent operations within one deadline. Backoff and request queues must have finite bounds. Ordinary disconnect should release the connection without implicitly cancelling a durable remote job.

## State ownership and recovery

| Object | Identity and transitions | Recovery contract |
| --- | --- | --- |
| Source revision | Tenant, base, provider, stable source ID and revision. Discover → stage → parse/OCR → segment → embed → revalidate → publish | Serialize changes per source. Stage outside long transactions. Revalidate revision, pause and access before publish. Resolve outstanding work or persist a retry before advancing a cursor. Withdraw deletes and lost grants |
| Tracked original | Tenant, base, binding, revision and digest. Miss → verify → insert → pin → release → eligible for eviction | Collapse concurrent fetches for the same version. Recheck each reader independently. Evict only verified recoverable bytes, oldest insertion first. Re-read pins and budget under the per-base lock. If blocked, bypass disk caching |
| Research | Pending approval → active → complete, partial, cancelled or failed. Harness mode may suspend on lost presence and resume with reauthorization | Persist public events with monotonic sequence. One finalization transaction per run with a unique usage record on completion. Reconnect from the last acknowledged event. Keep approval timeout separate from active work |
| Worker | Enrolled → warming → ready → draining → stopped. Missing lease → unavailable | Identify physical devices by stable IDs within a host. A heartbeat may renew only the current epoch. Reject overlap with active devices. A replacement cannot accept old completions |
| Request | Waiting → reserved → streaming → terminal | Reserve and release once per attempt. On failure after output, expose interruption. Never replay tool calls automatically. On cancellation wait for engine acknowledgement or quarantine its capacity |
| Settings | Draft → probe → compare and save, or reject | Operator-controlled trust roots. Check revision and role at commit. Keep last working settings on failure. Restart from persisted version |
| Installation | Inspect → stage → verify → activate → health check → accept or restore | Require matched prior app and data for rollback after migrations. Keep an offline recovery path. Destructive cleanup is a separate operator action |

### Storage changes to consider

Prefer existing stores. Before introducing tables, record the current schema, persisted fields, migration owner, access policy and rollback path. Suggested uniqueness constraints for new state are `(tenant, actor, idempotencyKey)` for research requests, `(tenant, run, seq)` for events and `(tenant, run)` for completed usage. Record a payload fingerprint to detect conflicting replays. Keep worker leases in the router's state, never in the KB catalog. Bind a lease to an epoch, worker and attempt. Do not confuse an in-process mutex with crash-safe exclusion.

### Research and routing constraints

Ordinary search stays in chat. A model asks for deep research via the existing tool, without a magic prefix or launch button. Offer Confirm or Cancel only. Cancel uses ordinary tools and suppresses repeat offers for that turn. Preserve 16 steps across retries. Durable jobs bound individual model calls and keep queue waiting separate from generation. Legacy approvals keep their original deadline. Report elapsed time for all timed investigations. Only successful runs consume a credit. See the [research contract](../../deploy/RESEARCH.md). Record no balance or hard credit limit.

Both split planner placements use the same evidence loop. Indexer planning calls an approved model configured on the KB side. Harness planning sends bounded decisions back to the foreground model through the bridge. The chat model writes the final answer. Stream public steps, tool requests and safe results. Avoid duplicate progress rows on reconnect. Do not expose hidden reasoning, credentials or private metadata.

Route by verified requirements before speed. A pinned turn can wait for an exact replica. Flexible turns can use approved fallback only after the applicable wait threshold. Validate tool use, vision, context plus output reserve, residency, token capacity and per-user fairness. The starter's simple first-fit pool is a teaching example. Implement fair queuing, live leases and cross-process admission before rollout. Reserve a distinct allowance for background work. The runtime must report actual supported limits. Treat 65,536 server-planner and up to 1,048,576 foreground context as requested profile targets, never universal capabilities.

### Decisions requiring evidence

The present baseline uses private Qwen inference. A future OpenAI API deployment would replace the generation adapter used by both chat and the planner. Keep ingestion, document permissions, revision checks, local retrieval, citation resolution and credit transactions on the Knowledge side. Only authorized, necessary excerpts may enter that adapter under an approved deployment policy. Do not forward raw files, folder trees, credentials, reader identifiers or unrelated history. Keep cloud routing off until those decisions are made.

Compare the local and hosted variants on the same frozen workload. Use one trial with fixed evidence to measure synthesis, then a separate trial with normal tool selection to measure retrieval and synthesis together. Report latency distributions for first evidence, final answer and source opening, complete evidence recall, unsupported claims, per-reader queue wait, measured token cost and success under concurrent load. Test capacity in stages, including slow responses, limits, cancellation, retry accounting and document refresh. Thousands of registered readers and thousands of simultaneous generations are different sizing targets.

- Select the identity binding with the deployment owner. Ask for a non-secret description of the trusted sign-in integration if missing. Keep restricted tools unavailable until the binding is verified.
- Choose production cache sizes, per-user queue limits and idle suspension settings from measured workload and operator policy. Avoid hidden assumptions in defaults.
- Benchmark native service and container profiles before selecting the worker default. Do not retune weights, precision or speculative settings during the comparison.
- Separate public-facing portal packaging from the KB runtime extraction. The first delivery may keep a dedicated DSH host on VM 102. Revisit extraction only after testing the standalone shell.
