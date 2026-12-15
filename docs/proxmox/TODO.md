# Deployment development checklist

[Handoff and diagrams](README.md) · [Architecture guide](architecture.pdf)

All items below are future work or deployment validation. Record the responsible component, tested revision, configuration, result and evidence for each completed item. Keep simulated tests separate from lab hardware and real tenant results. Use synthetic or approved test documents. Publish only sanitized evidence.

## P0. Prove the existing split before changing it

- [ ] **Platform** — Reproduce two isolated DSH profiles on the laptop, then on Ubuntu KVM guests 101 and 102. Add inference guest 103. Document virtual bridges, private DNS or fixed addresses, gateway access, service accounts and persistent mounts. Keep administration off the employee network.
- [ ] **Web** — Configure the common HTTPS origin, chat streaming and the direct KB route. Connect the two private sockets through an authenticated encrypted tunnel. Confirm the private network does not depend on the employee-facing network for internal traffic.
- [ ] **Knowledge** — Upload a harmless PDF through the panel. Trace upload, index, search, indexed text, original bytes and quote boxes. Confirm the Harness application receives authorized evidence only. Document how ordinary attachments differ.
- [ ] **Operations** — Stop and restore the tunnel, indexer and inference worker separately. Verify useful errors, successful reconnection, preserved job state and no duplicate research charge.
- [ ] **Performance** — Compare the same engine and workload on bare metal, in VM 103 and in its container. Log GPU mapping, CPU allocation, RAM, VRAM, cold and warm time to first token, prefill and decode rates, p95 wait and failures under simultaneous chat and OCR.

**Exit evidence** — A repeatable three-guest test, a routing trace and a measured baseline. Flag any missing hardware or tenant checks explicitly.

## P1. Package the services and connect them

- [ ] **Packaging** — Define versioned images and per-role Compose files for web, KB and inference. Test the same images on the laptop and in the lab. Document driver, CPU architecture, GPU model and runtime compatibility. Keep a native engine option if measurement warrants it.
- [ ] **Installer** — Offer role selection, host prerequisites, disk sizing, persistent paths, readiness checks, clean restart and upgrade, rollback and uninstall that preserves data by default. Keep weights, user data and credentials out of images.
- [ ] **Distribution** — Provide a registry install and a checksummed offline archive with installation scripts, image archives and configuration examples. Test installation without external downloads. Specify how operators provide approved weights and OCR dependencies.
- [ ] **Licensing** — Preserve the KB’s AGPL obligations and the goal of commercial use without a separate fee. Inventory engine, model, driver, worker and asset terms, record redistribution limits and document an open-source path for required features before packaging.
- [ ] **Transport** — Define a versioned authenticated service API for catalog, search, passage reads, research, progress, cancellation, reconnect and usage. Reuse existing evidence limits and visibility checks. Maintain compatibility with the Unix socket bridge.
- [ ] **Administration** — Add Infrastructure settings for KB and router hostnames or IPs, trust and service identities, connectivity and compatibility checks, worker health, queue state and fallback policy. Support deployment file defaults. Test invalid settings, rollback and service restart.
- [ ] **Storage** — Validate backups of the KB database, catalog, originals, jobs, configuration and ownership records as one consistent set. Run an isolated restore, reopen a citation and verify source bindings before restarting scheduled work.

**Exit evidence** — A clean online and offline install, tested rollback and restore, and a successful change of KB address without editing employee clients.

## P2. Share the panel and enforce reader permissions

- [ ] **Web UI** — Mount the same Knowledge panel in a standalone page and the Harness. Reuse its API, document tree, administration, pipeline progress and viewer. Keep one KB writer. Validate a dedicated hostname, sign-in, logout, links and roles on both surfaces.
- [ ] **Identity** — Distinguish the crawler identity, the service account and the signed-in reader. Map verified users and groups into KB authorization. Enforce reader identity on injected context, tools, jobs, source lists, page images, downloads and original-file requests.
- [ ] **Directory and source** — Test two users with different access and an administrator. Verify nested group changes, item grants, revocation during research, expired permission state and previously saved citations. Withhold restricted data when the reader cannot be verified.
- [ ] **Connectors** — Validate a real approved SharePoint Online test site, selected grants, OneDrive if used, pagination, throttling, expired cursors, moves, edits and deletes. Test AD-backed SMB separately. Record any on-premises SharePoint work as a separate connector decision.
- [ ] **Cache** — Add a configurable per-KB byte cap and oldest-inserted-first eviction for re-fetchable originals. Test hit, miss, active stream, concurrent fetch, offline source, changed revision, revoked access and storage pressure. Preserve the only copy of an upload.
- [ ] **Documents** — Verify both citation actions on scans, native PDFs and web documents. Keep quote-only highlighting, readable Markdown, tables and charts where supported, and isolated original HTML viewing. Preserve inline citations and the interface-generated source list.
- [ ] **Research** — Test ordinary chat, cancellation, indexer-led and Harness-led research. Preserve one confirmation, expandable progress, final synthesis in chat and counts of completed runs and distinct users. Verify disconnect behavior, configurable Harness suspension and durable indexer job recovery.
- [ ] **Maintenance** — Recheck optional hash reconciliation, pause/resume, interrupted OCR, per-base archive export and recovery. Keep source access refresh independent of file hashes.

**Exit evidence** — A reader-by-document results matrix for both entry points and chat, with live directory and tenant evidence distinguished from fixtures.

## P3. Add a private inference pool

- [ ] **Worker manager** — Install once per inference machine. Discover supported GPUs, assign devices explicitly, supervise Basalt or Strata processes, track readiness and restart failures with bounded retries. Confirm independent workers can generate concurrently.
- [ ] **Model management** — Register model and revision, verified file identity, context and KV limits, capabilities and measured slots. Support approved downloads, updates and rollback from central administration. Keep caches isolated across users and model versions.
- [ ] **GPU allocation** — Start with one worker per GPU. Test grouped local GPUs only for supported configurations. Prevent double assignment. Measure shared host RAM, bandwidth and OCR contention before increasing concurrency.
- [ ] **Router** — Maintain an authenticated worker registry, health checks, load and queue metrics. Reserve capacity atomically. Route by capability, token budget and expected wait. Prefer same-model replicas, bound queues per user and limit background jobs.
- [ ] **Busy periods** — Enable configurable fallback for flexible requests. Show model choice and a wait option. Preserve pinned models, context, vision, tools and research quality. Never silently send internal content to an external provider.
- [ ] **Fleet operations** — Bring a second rig online, warm and test it, route a share of traffic, drain it and take it offline. Simulate a worker loss mid-stream. Confirm no duplicate tool side effects or billing, and recover without relying on a saved GPU cache.
- [ ] **Capacity report** — Compare 1, 2 and several workers at fixed prompt mixes. Report active generations, queue p95, time to first token, output throughput, fallback rate and errors. Separate aggregate gains from single-request latency. Record remaining web, router and KB failure domains.

**Exit evidence** — Add and remove a real second worker without moving the KB or changing the employee-facing URL. Demonstrate pinned requests waiting while eligible work uses a faster model.

## Later decisions

- [ ] Revisit orchestration and independent redundancy for web, router and KB after measuring operational limits. Keep a single supported writer until storage replication is designed and tested.
- [ ] Keep native Windows Server support deferred. Assess it separately after the Ubuntu deployment path is repeatable.
- [ ] Review all outstanding project verification and release gates against the implementation revision. This checklist does not authorize a release or deployment.
