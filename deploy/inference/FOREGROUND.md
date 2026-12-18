# Foreground chat through the private router

Run [`../foreground.mjs`](../foreground.mjs) beside each pre-provisioned employee Harness profile in the same loopback network namespace. Assign a separate port and local provider credential for every profile sharing a host. Use the same server-assigned opaque workspace key used to provision that employee's isolated profile. The adapter reads the key from its local configuration and supplies it for router fairness. It ignores identity and policy headers supplied by the requester. The employee's browser continues using the authenticated Harness gateway and does not connect to the adapter.

1. Copy [`foreground.example.json`](foreground.example.json). Configure the workspace key, address, local model aliases and revisions, and separate provider and router credential references. Inject the local provider credential into the employee's Harness process via its `DSH_FOREGROUND_API_KEY` environment variable. The adapter can read the same token from a deployment secret file. Keep the router credential in the adapter's process only. Use the router's existing distinct `harness` caller credential and private TLS CA trust through `NODE_EXTRA_CA_CERTS`.
   Set `infrastructureFile` to use the same operator-selected router as the KB. A pinned deployment profile suppresses the fallback aliases. With an optional profile, both the adapter and the router must explicitly approve each alternate.
2. Start `node deploy/foreground.mjs /path/to/employee-foreground.json`. The default listener is `127.0.0.1:8792`. Attach the local provider to the employee's pre-provisioned Harness profile using `api: openai-completions`. This example uses the `@deepseek-ai/dsh-llm-pi-ai` configuration and versioned local API. Merge under the profile's existing provider configuration if the plugin is already mounted.

```yaml
- name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      private-inference:
        displayName: Private inference
        api: openai-completions
        baseURL: http://127.0.0.1:8792/v1
        apiKeyEnv: DSH_FOREGROUND_API_KEY
        retryPolicy:
          mode: normal
          maxRetries: 0
        models:
          - id: local-chat
            name: Local Chat (wait)
            contextWindow: 65536
            maxTokens: 8192
          - id: local-chat-allow-fallback
            name: Local Chat (allow local fallback)
            contextWindow: 65536
            maxTokens: 8192
```

3. Select **Local Chat (wait)** as the workspace's default in Harness. This option pins the primary model and configured revision, using ready matching replicas or waiting within the router queue deadline. Offer **Local Chat (allow local fallback)** only after setting `fallbackModels` in the adapter and the corresponding approved `fallbacks` mapping in the router. An explicit selection makes that turn eligible for an alternate after the threshold. The router intersects both allowlists before routing and checks context, vision and tools. Set the line for the alternate choice in the profile only when enabled. If model discovery is used, authenticated `GET /v1/models` lists exactly the provisioned choices and their names.
4. When a fallback starts, Harness receives a visible Markdown notice at the start of the assistant response naming the selected local model and revision. API clients also receive `x-inference-model`, `x-inference-revision` and `x-inference-fallback`. The notice does not replace generated content or tool calls. The adapter removes its own notice from replayed assistant history before routing the next generation. The user can return to the pinned choice in the same model picker. A queue deadline reports that the selected model is busy or unavailable. The adapter does not retry interrupted generations.

Size `contextWindow` and `maxTokens` for the approved primary model, and configure the engine and router consistently. Flexible turns keep the requested context and capability requirements, so a smaller fallback worker can still be ineligible for a long context or a required tool. Profile users only see the aliases configured by the operator. Govern which other providers are present or configurable in managed profiles using existing Harness deployment controls.

Verify locally with `node --test deploy/tests/foreground.test.mjs deploy/inference/test/*.test.mjs`. The tests exercise real private HTTP connections with simulated workers and DSH-shaped requests. They check model discovery, server-bound workspace identity, pinned waiting, explicit fallback, selected-model disclosure, tool replay, employee-level approved alternatives and read-only router status. Qualify the model picker and rendered notice in the deployed Harness build, with its actual provider and engine profiles, before making the route available to employees.

## Context and deadlines

The adapter supplies the selected alias's `contextWindow` to the router. Keep requests within the alias's configured `maxTokens`. Clients can read `x-inference-max-output-tokens` to see the actual ceiling after the router accounts for input, tools, images and worker capacity. Shorten the input or start a new conversation on `context_length_exceeded`.

`timeoutMs` limits silence (default 360,000 ms). Queue notifications, response headers and arriving bytes renew it. `maxDurationMs` limits the entire upstream call including queueing (default 3,600,000 ms, maximum 86,400,000 ms). A timed-out buffered response returns HTTP 504. An open stream ends without a success marker. The router and engine enforce their own independent generation deadlines.

Size timeouts from sustained slow runs, including prefill and tool calls. Peak decode rate multiplied by seconds remaining gives an optimistic ceiling. It cannot guarantee completion, especially when several readers share a worker.
