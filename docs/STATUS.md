# Historical status — 2026-12-09 (0.9.20 pre-release)

For the current integration checks, see [Usage](USAGE.md) and the
[measured Wikipedia and OCR results](performance.md).

## Shipped and verified

- **Storage**: document metadata in SQLite with a one-time migration; 5,000
  document writes in about 350 ms, `knowledge.json` holds configuration only.
- **Durability**: chunks, the recovery journal and the document row commit in
  one SQLite transaction. Startup recovery refuses destructive cleanup when
  base or document metadata is transiently empty, and caps removals at
  `max(50, 10%)`. Chunk counts survived SIGTERM, SIGKILL and restart with no
  change; a failed `PRAGMA quick_check` stops writable startup before migration or cleanup.
- **Vector scale**: exact float cache below 400k chunks, 1-bit coarse lane with
  exact rescoring above it; identical top-3 results on the ten-query A/B test
  at 947 MB RSS versus 3.9 GB. Caches may be served for up to 30 s while an
  import writes.
- **OCR**: managed OvisOCR3 installer with pinned hashes, private venv,
  progress, cancel/remove and legacy protection. OCR pauses when free discrete
  GPU memory is below the reserve (`DSH_KNOWLEDGE_OCR_MIN_FREE_MIB` overrides).
  Scanned raster PDFs produce searchable text and a vectorized chunk.
- **Embeddings**: multi-lane OpenVINO pool; accelerator lanes are calibrated
  against the CPU reference (cosine 0.99) and the discrete GPU is gated on free
  memory (`localEmbeddingMainGpuMinFreeMiB`, default 2 GiB). `auto` runs iGPU
  (`GPU.0`), NPU,
  discrete `GPU.1` (enabled by default because the operator asked for
  concurrent GPU use; set `localEmbeddingMainGpu: false` to reserve the card
  for interactive models), and CPU workers from a single queue. CPU lanes size themselves to
  `cores - localEmbeddingCpuReserve`, use four threads each, and get disjoint
  `taskset` ranges. Single-text queries prefer the NPU; bulk indexing lets
  every lane compete. Search requests park the CPU lanes so the reranker gets
  the reserved cores, and OCR parks the discrete lane. A failed lane is
  disabled and its in-flight texts are requeued once. `POST /knowledge/embeddings/main-gpu` pauses the discrete
  lane for interactive GPU work. Status, per-lane counters, and throughput are
  exposed at `GET /knowledge/embeddings/status`. Measured during a rebuild:
  1,166 chunks/min across seven lanes versus 1,065 with four lanes and 786 on
  the int8 iGPU alone.
- **Citations**: per-fact chunk link with sidebar Source scroll and persistent
  amber highlight, plus an Original tab that renders the cited PDF page and
  draws the passage highlight from view-time mupdf geometry; blue original link,
  Markdown document rendering, hover line badges. 250/250 API validation turns
  carried knowledge-document links.
- **Retrieval policy**: auto modes every/first/manual, adaptive 1–6 passages,
  DB-first prompt, skills routing for document tasks. Reranking stays on CPU;
  the measured NPU path was 272 ms/pair versus 57–100 ms/pair on CPU.
- **Access control**: real Samba AD validated end-to-end (Kerberos login, SMB
  ACL allow/deny, fail-closed hidden documents, private owner-only bases,
  shared catalogue bases). Live Microsoft tenant remains unavailable; the
  Graph connector is fixture-tested.
- **Admin/UI**: usage table, pie, bars, sparkline, notifications, per-user
  enable/disable and storage ceilings, pipeline progress with import and
  reindex ETA, setup banner, theme-aware panel.
- **Notifications**: in-app store plus an optional `notificationWebhookUrl`
  sink. Delivery is best-effort, 10 s timeout, and never blocks indexing.
- **Install**: fresh profile installs without interactive build approval using
  only the documented `allowBuilds` entries; packaged install → boot → base →
  import → search verified. Uninstall round-trip passes.
- **Tests**: 896 pass, 7 skipped. The panel interaction suite and one
  platform-specific case are skipped when their harnesses are unavailable.

## Open work

1. **Rebuild / import**: the damaged-only rebuild is running at about 11
   documents/min. Remaining counts are shown live in the Knowledge panel; the
   full 50,255-file Wikipedia import is still incomplete. Both are data-load
   work, not a code blocker.
2. **Final validation**: after the rebuild reaches zero chunkless documents,
   re-run the 25×10 citation matrix and the click-through checks for PDF and
   OCR sources.
3. **Page-level OCR/PDF progress** is document-level only; true page counters
   need a streaming page protocol in the Ovis worker.
4. **Host-owned metrics**: first-token latency, model tokens-per-second and
   chat queueing belong to the DSH LLM layer. The plugin reports search count
   and tokens, compute time, storage, per-user usage, and import/reindex queue
   position and ETA; it does not observe the two chat metrics.
5. **OCR device fallback**: OvisOCR3 runs on CUDA only. When the discrete GPU
   is busy or below the free-memory reserve, OCR waits instead of switching to
   the iGPU or CPU. Recognition there would need a different engine.
6. **Publishing**: `v0.9.20` is published as a pre-release; final promotion is
   gated on the remaining corpus and validation work. Older releases are intact.
