# Four-guest Knowledge lab

This is an isolated test deployment. Keep credentials, data, access URLs, installation receipts, systemd overrides and host-specific connection settings on the operator's machines. The [deployment guide](../../deploy/README.md) covers the separate production candidate and the [acceptance matrix](ACCEPTANCE.md) lists the remaining gates.

## Services and startup

| Order | Ubuntu container | Persistent work | Delay before next guest |
| --- | --- | --- | --- |
| 1 | Files (103) | Original Wikipedia tree with its manifest, original Aster PDFs | 15 seconds |
| 2 | Inference (100) | Strata, local Qwen4 35B A3B IQ4_XS on the 12 GiB device | 75 seconds |
| 3 | Index (102) | Knowledge, durable import journal, OCR, search, embedding workers and document serving on the 16 GiB A2 | 60 seconds |
| 4 | Harness (101) | DSH web, chat-only plugin, local service connections | Last |

The numbers identify the current Proxmox lab only. Verify the role and devices before administering any guest. The separate KVM performance comparison remains open. All four guests have start-at-boot enabled. A host unit prepares NVIDIA devices before Proxmox starts guests. Guest delays are minimum spacing, not readiness guarantees. Check that device indices, permissions and driver versions still match after any kernel or driver update. Keep reconnecting service connections and verify the application paths, including authenticated chat, after boot. A laptop browser tunnel is independent and must reconnect after disconnection.

The file guest supplies a checked copy to the indexer. The indexer owns raw storage, publication revisions, document permissions and indexing. Chat receives bounded evidence and references. Both sidebar views request data through the same public origin and forward to the index service. The lab uses loopback forwarding and a local account. It does not qualify a shared multi-user deployment, domain login, public exposure, or disaster recovery.

## Chat profiles

Build the package with `node build.mjs`. For the chat-only test profile use `node deploy/pack-chat.mjs 0.3.0-rc.2`. The no-argument command targets 0.2.2-rc.5. Match the version to the installed Harness tools. The two packages have the same plugin ID. Install only one in each profile.

Use the same public origin, user scope, selected libraries, model and generation settings on both deployments. For the signed-in lab set `DSH_KNOWLEDGE_REQUIRE_READER=1` on the index and Harness. Set `DSH_KNOWLEDGE_GROUNDED=1` on the Harness. In a combined profile set those variables in the single process and provide local or directory sign-in. The combined plugin uses an in-process duplex stream to the same index handler. The split bridge uses the configured private channel. Both modes register the same read tools, system prompt, automatic context, evidence keys, research approval and citation renderer. The trusted legacy profile without either flag retains its separate operator tooling.

With grounded mode, set `DSH_KNOWLEDGE_CHAT_TEMPERATURE=0.6` to reproduce this lab's current selection. Without that override, an explicit model temperature is preserved and the fallback is zero. Temperature above zero allows output variation. Strata's qwen4exp profile uses the [Qwen card](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/README.md) defaults for top-p and presence penalty by thinking state. Configure temperature 0.6, top-k 20, min-p 0 and repetition penalty 1. Leave top-p and presence penalty unset in the shared config to keep their mode-dependent values. Verify the effective server properties and the foreground request header separately.

## Functional checks

1. Sign in through the deployment entry page. Confirm the Knowledge panel shows two independent libraries. Check that a new chat gets authorized background excerpts and no library roster in its static prompt.
2. Use all six original Aster files. Confirm four native PDFs and two scanned PDFs are published and searchable. Directory rows count toward the panel total. Wait for OCR and check the scan log for failures.
3. Ask when Aster can first open. Expect May 16, 2026. Compare handover on May 10 plus three days with the effective clearance date. Check the source passages on Handover page 1, Commissioning page 2 and Clearance page 3. Use both inline and footer links. The title should focus the indexed passage. The adjacent original action should highlight just that passage on the PDF.
4. Ask a question outside the indexed material. Require a clear evidence gap instead of unsupported general facts. Repeat against an unavailable test endpoint to distinguish a service failure from a successful empty lookup. Preserve normal conversation on unrelated turns.
5. Verify a separate research turn offers Confirm and Cancel once. Cancel must permit ordinary lookup. Only run a credit-consuming test after confirmation. Check research progress, the final evidence and the recorded count.
6. Compare the same file-backed fixture over both channels with `node_modules/.bin/vitest run tests/tool-contract.spec.ts tests/bridge-prompt.spec.ts tests/chat-citations.spec.ts tests/source-viewer-dom.spec.mjs`. Compare evidence and rendered links separately from model wording.

Grounded chat prompts the model to cite factual answers. The renderer resolves inline references and retains uncited text. A background match alone does not append a bibliography. When the model uses a reference or calls a library tool, the footer groups cited and other retrieved documents. This does not establish that every possible paraphrase follows from its reference. A footer is a retrieval record. Neither the presence of a file nor a matching word proves a claim.

## Pending work

- Time the first OCR engine start separately from warm page throughput. Retain compiler caches. Check the GPU embedding lane resumes after OCR. Compare embedding batches on representative text while measuring query latency and peak VRAM.
- Perform an observed host reboot and external backup restore. Preserve existing detached disks until recovery is verified and removal is approved.
- Resolve stale OneDrive previews between tabs, stale library selection in a second panel, two ineffective delegated settings actions, and the queued edit binding regression. The earlier clean review was followed by new reports. Repeat independent review after repairs.
- Complete the OneDrive and SharePoint exercises with authorized live accounts, the admin usage view and group permissions, and Windows qualification. See the [development checklist](TODO.md).
