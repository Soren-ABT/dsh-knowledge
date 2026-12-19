# Proxmox deployment handoff

[Current deployment instructions](../../deploy/README.md) · [Lab test procedure](LAB-HANDOFF.md) · [Open qualifications](IMPLEMENTATION.md)

The design below records the original topology. Use the current deployment instructions for the release candidate.

**Planning document • 15 December 2026 • dsh-knowledge 0.9.21 at [7d51a9f](https://github.com/averyjohnkucan-arch/dsh-knowledge/tree/7d51a9f6ba9460c07f896c19e19c39f6c3f4f4b2)**

**First demo priority** · [D00 OneDrive adapter and live demo script](ONEDRIVE-DEMO.md). Start locally with an isolated, owner-approved folder before the Proxmox lab. D16 still requires separate SharePoint Online evidence.

**For the implementation engineer** · [Sol assignment](SOL.md) · [Design and contracts](DESIGN.md) · [Runnable scaffold](starter/README.md) · [Qualification matrix](ACCEPTANCE.md) · [Code and review standards](REVIEW.md) · [Authoring baseline](BASELINE.md)

[Development checklist](TODO.md) · [Eight-page architecture guide](architecture.pdf) · [Full-size overview](overview.png)

The goal is to develop on a laptop, test three independently managed Ubuntu servers on one Proxmox host, then add physical inference machines without moving the knowledge base or reconfiguring every client. The diagrams show the target. The [implementation record](IMPLEMENTATION.md) and [operator guide](../../deploy/README.md) cover the service and installer added after this design.

**Next, test the split deployment with one browser, two DSH profiles and an existing model provider.** Reproduce the current split deployment across two isolated guests. Confirm where a KB upload, a search and a citation actually go. Do this before replacing the bridge or adding GPU scheduling. Record the two-guest result separately from earlier tests on one machine.

![VM 101 runs the web entry and router, VM 102 handles documents, VM 103 serves a model and optional workers add capacity](overview.png)

## 1. Lab layout

Proxmox runs directly on the server. Each guest is a headless Ubuntu Server KVM VM with its own address, persistent disks and service identity. Containers run inside the guests. VM numbers and names are examples.

| Guest | Example private DNS | Responsibilities | Durable state |
| --- | --- | --- | --- |
| 101 | `web.internal.example` | HTTPS reverse proxy, Harness, thin Knowledge plugin and later the inference router | Isolated chats, workspaces, application configuration |
| 102 | `kb.internal.example` | DSH indexing profile initially, KB API, panel, ingestion, OCR, search, research jobs and file viewer | Catalog, permissions, job state, source references, managed originals, text, vectors and page geometry |
| 103 | `gpu01.internal.example` | Basalt or Strata and a private worker endpoint | Approved weights, model profiles and tuning records. Session caches are replaceable |

Use the [Proxmox virtual bridge](https://github.com/proxmox/pve-docs/blob/master/pve-network.adoc) for guest communication. Connect the web proxy to the employee network through `vmbr0`. Connect all three guests through a private `vmbr1`. Keep Proxmox administration separate. A bridge without an uplink has no outside connectivity by itself. Provide a controlled gateway for approved KB dependencies such as Graph, directory services, DNS and time synchronization. Route later physical workers over a private network or VLAN reachable from the router.

Give VM 103 the physical GPU using [PCIe passthrough](https://github.com/proxmox/pve-docs/blob/master/qm-pci-passthrough.adoc) after checking device isolation and reset support. Use a virtual display for the management console. Start with host CPU type, reserved cores and fixed RAM. Leave resources for Proxmox and the other guests. Use CPU OCR or a separate accelerator on 102. All three guests still share a failure domain, disk bandwidth and memory bandwidth.

## 2. How the services communicate

**An administrator wires the services together once.** Prefer stable internal DNS names. Allow static IPs when the certificate and network configuration support them. Employees open one company URL. An address identifies a destination. Each destination must also authenticate and authorize the caller.

| Path | Current integration | Target |
| --- | --- | --- |
| Browser → web | HTTPS origin such as `https://research.example.org` | Route chat and the streaming chat connection to Harness |
| Browser → KB | Same origin, proxy `/knowledge/` and descendants straight to the indexing profile | Keep uploads, rendered pages, downloads and Original on the KB path. Add a dedicated KB homepage |
| Harness → KB tools | Private Unix socket at each end with an operator-managed encrypted, authenticated tunnel | Versioned private service API with verified reader identity. Preserve the socket transport for existing deployments |
| Harness → inference | Configured model provider | One stable router endpoint for private, streaming model requests |
| KB → inference | Configured research provider on the indexer | Permit approved planner jobs through the same router. Keep embedding and reranking choices explicit |
| KB → sources | SharePoint Online via Graph or configured file sources | KB is the only service that crawls the corpus, processes source files and maintains the index |

**What an operator can configure today.** Follow the [split-server runbook](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/7d51a9f6ba9460c07f896c19e19c39f6c3f4f4b2/docs/it-runbook.md#separate-the-chat-and-indexing-servers). Set the same `DSH_KNOWLEDGE_PUBLIC_ORIGIN` on 101 and 102. Set `DSH_KNOWLEDGE_BRIDGE_SOCKET` on 101 and `DSH_KNOWLEDGE_INDEX_SOCKET` on 102 to private local paths. Forward the former to the latter over the tunnel. Neither setting accepts a hostname. Preserve the configured origin, streaming, cancellation and browser headers at the proxy. Enforce sign-in on both services. The plugin does not provision a tunnel or expose the tool socket over TCP.

**What to build.** Add an administrator-only Infrastructure page with KB and router endpoints, trust configuration, connection tests, negotiated versions, active workers and clear failure states. Store secrets outside images and exported settings. Use authenticated TLS for private service calls and a separate, short-lived reader authorization for restricted retrieval. Do not trust a user ID supplied by the browser or model. Keep the production topology configurable from deployment files as well as the UI.

## 3. One KB with two browser entry points

Start with the existing Knowledge panel. The main entry points are `src/ui/client/index.tsx`, `KnowledgeSection.tsx`, `api.ts` and `source-viewer.tsx`. Extract the host-specific integration so a small web shell can mount the same panel. Reuse the client and API. Preserve a single owner of KB writes and a single view of jobs, roles and library state. The plugin currently depends on DSH for its web listener and storage.

The first lab uses one public origin. A dedicated address such as `https://knowledge.example.org` is a later milestone. Validate login, origin handling, generated links and logout on both entry points before enabling the second hostname. Keep chat-only features in Harness. Make the distinction between KB uploads and ordinary chat attachments explicit.

| Person or process | What it should be able to do |
| --- | --- |
| SharePoint Online crawler | Use an Entra application identity with [selected site permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview), admin consent and an explicit read grant on each intended site. Verify additional directory needs in the target tenant |
| Employee | Use the signed-in identity and current group and document permissions for each read. Recheck access before opening an original or resuming a job |
| KB service account | Own files and jobs in VM 102. Configure on-premises AD, Kerberos and SMB separately where required. Joining a domain alone does not grant SharePoint Online access |

**Current limitation.** Chat tools use service visibility. They cannot inherit an employee’s ticket to search restricted Graph or SMB libraries. Keep those bases restricted and use the signed-in panel until reader-aware tools are verified. Never widen library sharing to make the pilot pass.

## 4. Trace a document and a chat

1. **Ingest.** The KB syncs source changes, checks permissions, stages a revision, extracts or OCRs the content, then stores passages, embeddings, hashes and page coordinates. Reconcile changes and permissions independently. Keep the integrity worker, pause/resume and per-base snapshot behavior intact.
2. **Ask.** Normal questions use search and passage reads. Explicit deep research calls the research tool and waits for Confirm or Cancel. Cancellation continues ordinary retrieval. The indexer or Harness can plan the investigation. Stream progress and return bounded, authorized evidence to the foreground model for synthesis. Count one completed run once.
3. **Verify.** The first citation opens highlighted indexed text. Original opens the same verified revision via the KB. Use quote-level geometry for PDFs and a separate safe viewer for archived HTML. Suppress uncertain highlights. The interface also lists gathered sources.
4. **Cache.** Managed uploads and the index are durable. Tracked originals can already be fetched and digest-checked. Add a separate configurable disk cache for recoverable versions, with oldest insertion first, a per-base byte budget and active-stream protection. A cache hit still requires current access. Never substitute changed bytes under an old citation.

## 5. Adding compute

Install one worker manager per inference machine. Start with one isolated engine process per assigned GPU, with separate device visibility, endpoint and cache. The installed DSH Basalt provider selects one device per profile and queues requests. Multiple profiles in one provider do not prove parallel serving. Basalt can also use multiple local cards for supported models through [explicit GPU modes](https://github.com/jesdga95/basalt/blob/main/docs/architecture/multi-gpu.md). Register a grouped model as one worker and reserve every participating GPU. Capacity across rigs comes from routing requests between workers.

The private router tracks the loaded model revision, context and tool limits, vision support, hardware allocation, queue delay and measured concurrency. Admit a worker after registration, warm-up and a functional probe. Prefer another ready replica of the same model. Use an approved faster model only for eligible new requests under the selected policy. Show the choice, respect pinned models and offer a wait option. Bound the queue fairly and never switch mid-stream. Keep sensitive prompts local.

For removal, stop new assignments, let streams finish, unregister and release the hardware. On an abrupt loss, show the interrupted turn and offer a safe retry. Keep authoritative chat and job state outside inference so a cold cache only affects performance. Additional workers increase aggregate capacity. They do not make a single answer faster by default or make the KB and web servers redundant.

## 6. What to deliver next

Start with D00, then take D01–D04 as the first infrastructure assignment. Run the focused checks in the [starter guide](starter/README.md), then extend the real split-profile test with route ownership and failure recovery evidence. The lab and tenant requirements remain open. Return the resulting patch for independent review.

Use the [development checklist](TODO.md) in order. Record demo, lab and tenant evidence separately. Compare native engine operation under systemd against container operation with the same GPU, driver, weights, context and prompts. Choose the default after measuring. Native Windows and Linux are required targets. Cluster orchestration remains deferred. No production rollout follows from this planning change.
