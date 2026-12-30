# Private inference pool

Run one router on the application network and one manager per inference host with Node 24 or later. Harness and the KB planner use the same router origin. The employee browser keeps its usual chat URL and never receives an inference credential. Each manager runs one process per assigned NVIDIA GPU by default. The router holds request state only for the lifetime of the queue or response. Chat and research records stay with their owning services.

## Configure and start

- Copy `router.example.json` and `manager.example.json` to service-owned configuration paths. Replace the example DNS names, certificate and secret paths, and populate the weight identity and engine settings for the approved local model. The examples illustrate one Basalt profile. They require operator-supplied engine components, files and measurements.
- On Linux, set the same `deviceLockDir` for managers sharing the physical host and bind-mount that directory into inference containers. On Windows, use absolute drive paths with JSON escapes, a common host-local lock directory, and the approved Windows Python and engine executables. Run `nvidia-smi --query-gpu=uuid --format=csv,noheader` to select device UUIDs. Give the worker account read access to its runtime and weights, and exclusive write access to its state and lock directories. The sample Basalt profile uses the local device ordinal `0` after `CUDA_VISIBLE_DEVICES` exposes the assigned GPU. A local multi-GPU group requires explicit `groupedDevices: true`, matching engine settings and separate hardware qualification.
- Create distinct random 32-byte or longer credentials for router administration, each calling service, each manager enrollment, each router-to-manager control channel, and each optional engine listener. Store each credential in a private file referenced by `{ "file": "/absolute/path" }` or a deployment-injected environment variable referenced by `{ "env": "NAME" }`. The corresponding manager and router must use identical credentials for their shared channel. Declare multiple service principals in `callers` when Harness and the KB planner use separate credentials.
- Issue private TLS certificates for the configured router and worker hostnames. Set `NODE_EXTRA_CA_CERTS` to the private CA bundle when starting Node. HTTP is available only for literal loopback addresses. The peer origin and identity are fixed in router configuration. Route traffic on the private deployment network and keep the admin and worker endpoints off the employee-facing proxy. The native engine endpoint must bind on `127.0.0.1` inside its host or container network namespace.
- Launch `node deploy/inference/router.mjs /path/to/router.json` and `node deploy/inference/manager.mjs /path/to/manager.json`. `INFERENCE_CONFIG` supplies the path if no CLI argument is given. Defaults are router `127.0.0.1:8790` and manager `127.0.0.1:8791`. Both expose `GET /healthz` for liveness and a `readyWorkers` count. `GET /v1/pool` accepts the router admin credential or the optional distinct read-only `statusSecret` and lists model revisions, verified weight digests, device assignments, worker health, active and queued work, and aggregate generation metrics.

The manager can start an installed executable directly using static arguments or generate a private `engineConfig` JSON file for a configured engine server. Arguments and JSON values can reference `{port}`, `{model}`, `{modelPath}`, `{devices}`, `{cacheDir}`, `{engineConfig}` and `{engineKeyFile}`. There is no shell invocation. `engineSecret` configures authorization for the internal OpenAI-compatible engine endpoint. With Basalt, pass `{engineKeyFile}` to the serving process. For a Strata installation, configure the approved executable or adapter that serves the same local OpenAI endpoint. Qualify the exact runtime, flags, firmware, GPU, dependencies and cache behavior before assigning work. Keep auxiliary artifacts such as projectors, draft models and engine binaries installed and verified through the deployment's artifact inventory. The manager verifies the primary weight file itself.

Expected engine behavior is one local `POST /v1/chat/completions` endpoint providing a nonstreaming warm-up completion and OpenAI SSE with `[DONE]` for streaming. Profile limits are operator-validated values for the chosen weights and engine configuration. `slots` is measured simultaneous generations, `contextTokens` is the per-request maximum, and `kvTokens` is the combined reservation budget across slots. Vision profiles must declare a conservative `imageTokens` value per image. Set `promptCacheDisabled` only after disabling reusable prompt caches in the tested runtime. The manager isolates each process's temporary/cache directory and streams no prompts to logs or cloud providers.

## Call the router

Send a standard OpenAI-style JSON body to `POST /v1/chat/completions`, or `POST /v1/generate`, with `Authorization: Bearer <caller credential>`. Calls can stream or return one JSON result. The authenticated calling service sets `x-inference-user` to a stable opaque principal derived from its verified identity. Configure `identityScope` to share a fairness budget across caller principals when both use the same reader ID namespace. The router ignores the OpenAI request body's `user` field and does not forward it to the worker.

| Header | Meaning |
| --- | --- |
| `x-inference-policy` | `wait` defaults to the requested model. `pinned` records explicit selection. `fallback` authorizes the configured alternatives after the configured wait threshold. |
| `x-inference-fallback-models` | Optional comma-separated subset of the router's approved alternatives. Valid only with `fallback`. |
| `x-inference-revision` | Restricts admission to one exact revision and disables fallback. |
| `x-inference-capabilities` | Optional comma-separated `research`, `tools`, `vision`. Tool calls and inline images also require their corresponding capabilities automatically. Use `research` for the KB planner. |
| `x-inference-input-tokens` | Optional trusted caller estimate for complete prompt and template tokens. In its absence, the router budgets serialized UTF-8 bytes plus message overhead. Include generation output and additional per-image reservations when sizing the profile. Validate true token limits in the engine. |
| `x-inference-context-window` | Optional per-call ceiling on prompt, images and output together. The worker's context and KV limits always apply. |
| `x-inference-priority` | `interactive` or `background`. Only callers with `background: true` can use the background allowance. |

The router preserves the prompt and tools. It caps the requested output at the remaining capacity of the selected profile and reports the limit in `x-inference-max-output-tokens`. A busy slot can delay admission. It does not reduce the static budget. If a known set of eligible profiles has no room for even one token, the request fails with `context_length_exceeded`. A completion ending in `length` still needs the caller's attention. Never treat a partial tool call as a complete action.

Prefer compatible replicas of the requested model. Set `fallbacks` to the approved private model aliases in preference order, and offer the user `wait` and `fallback` choices. Display the `x-inference-model`, `x-inference-revision`, and `x-inference-fallback` response headers where chat presents the chosen model. The router also pins that model alias in completion payloads across the stream. Unsupported or unavailable models wait up to the queue deadline. A full queue returns 429. A cancelled or interrupted stream can cause the manager to recycle that worker before taking more requests. When a reader stops an active generation, the manager first drains the other streams on that worker, then recycles and warms the engine. Requests can wait through an announced recycle while heartbeats continue. Manual drains, lost workers and unavailable models still respect the queue timeout. A process crash can interrupt every stream on that worker. Treat an error event without `[DONE]` as an interrupted turn. A manual retry should start a new attempt without replaying already executed tool effects or billing. The router runs no tools and never automatically replays a dispatched turn. Tool execution and accounting remain the responsibility of the calling applications.

The default queue holds 16 waiting requests. Running requests use separate worker and per-user allowances. A compatible research generation that occupies a chat slot preserves that chat's queue budget. A user already at their own concurrency limit still has an ordinary deadline. After eight consecutive chat admissions, the router can stop filling one worker so that a larger waiting research prompt can fit its KV capacity. Other workers can still serve chat.

## Foreground Harness provider

Configure the private [per-employee foreground adapter](FOREGROUND.md) to add **Wait** and optional **Allow local fallback** model choices to the existing Harness model picker. The adapter uses the same router as the KB planner and binds each call to the operator-provisioned workspace user.

## Fleet operations

Send the router admin credential with these endpoints and use `Content-Type: application/json` for POST calls.

| Operation | HTTP request |
| --- | --- |
| Observe registration, readiness, capacity and current model | `GET /v1/pool` |
| Stop admission to one worker while existing streams finish | `POST /v1/workers/<manager>/<worker>/drain` with `{}` |
| Resume admission, or restart a worker whose restart limit was reached | `POST /v1/workers/<manager>/<worker>/resume` with `{}` |
| Stage and activate an approved profile | `POST /v1/workers/<manager>/<worker>/profile` with `{ "profile": "profile-id" }` |
| Inspect a change operation directly on its private manager | `GET /v1/workers/<worker>/status` with the manager control credential |

A profile operation returns HTTP 202 while it stages and verifies the artifact. Each profile specifies one installed file or a preapproved HTTPS URL, expected bytes and SHA-256. Staging uses a temporary file, requires the expected identity, and redirects are disabled. Activation drains, warms, and then records the validated profile. A failed stage leaves the running worker serving. A failed warm reselects the preceding profile. Roll back by selecting the previous approved profile ID. The managed weight store retains the verified revisions. Profile definitions and source URLs are supplied in the local configuration. The admin endpoint selects a profile ID and cannot submit engine commands or download URLs.

To remove a rig, drain each worker, wait for its active count to reach zero, and stop the manager normally. The manager can close via SIGINT or SIGTERM and unregister. Configure the service shutdown timeout longer than `drainTimeoutMs` plus process cleanup. Ensure the service supervisor also stops engine descendants if the manager is forcibly terminated. On Windows qualify service-wrapper process-tree shutdown separately. A crash can leave the exclusive manager and GPU lock files behind. Verify the previous manager and every engine descendant are stopped before clearing stale lock files. A lost manager expires at the router and any interrupted turn is reported to its caller. The router, the web entry and the KB writer remain separate failure domains. Deploying a second worker does not replicate those services.

## Optional GPU handoff

Keep at least one independent inference replica warm. To let an additional single-device worker yield to OCR, set its `ocrLockPath` and the OCR process's `DSH_KNOWLEDGE_OCR_GPU_LOCK` to the same local SQLite lock file. Both processes need the same writable directory, including the adjacent intent file. For containers use a local bind mount on the same physical host. Network file shares are unsuitable for this coordination.

An OCR request marks intent. The manager stops taking new requests, finishes assigned streams and shuts down its engine before releasing the GPU. The router continues dispatching to compatible workers. After OCR unload, the manager reacquires the device and warms its engine before accepting work. Set `DSH_KNOWLEDGE_OCR_IDLE_MS` to a positive idle interval to enable automatic return. Zero deliberately keeps a resident OCR worker loaded. The default idle interval is 30 seconds.

Set device identity and CPU and memory locality in the deployment, using the observed hardware topology. Check embedding memory separately before placing a second full model. This lock coordinates the OCR engine and the managed inference worker only. It does not move KV state across machines or divide a GPU into independent devices. The local fixture tests the handoff protocol with simulated engines. Physical GPU memory, NUMA affinity, throughput and thermal behavior require a hardware run.

## Local verification

```sh
node --test deploy/inference/test/*.test.mjs
node deploy/inference/test/capacity.mjs
```

The tests allocate loopback ports and temporary data, run the router and manager over real HTTP sockets and start independent engine fixture processes, and use synthetic weights. The capacity command repeats a fixed 20-request mix at concurrency six using one, two, and four simulated device-bound workers. Every fifth turn uses the fixture's longer decode phase. The sample below was collected with Node 24.22.3 on the development host. The engines and throughput are simulated.

| Slots | Peak active | Cold readiness (ms) | Queue p95 (ms) | Arrival TTFT p95 (ms) | Admission TTFT p95 (ms) | Output tokens/s | Fallback | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | 211 | 694 | 696 | 3 | 15.05 | 0/20 | 0/20 |
| 2 | 2 | 192 | 392 | 393 | 3 | 30.36 | 0/20 | 0/20 |
| 4 | 4 | 194 | 147 | 148 | 2 | 48.53 | 0/20 | 0/20 |

The fallback integration case separately saturates the requested profile and exercises explicit opt-in and capability restrictions. D21–D27 still require the physical GPU, real engine, cache-isolation, configured service TLS and multi-rig checks in [the acceptance matrix](../../docs/proxmox/ACCEPTANCE.md). Also collect real cold/warm prefill and decode, peak RAM and VRAM, OCR contention, and tool/accounting integration evidence before rollout.
