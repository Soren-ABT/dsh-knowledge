# Verification log

## Integration verification on 2026-12-11

The test service used disposable profiles bound to loopback port 3098. These
checks concern the integration checkout. Each new installation still needs
the [profile checks](GUIDE.md#34-smoke-test-checklist) and, for AD, the
[site-specific deployment checks](GUIDE.md#79-deployment-checklist).

| Area | Evidence |
|---|---|
| Embedding and OCR | [Import results](performance.md) include repeated matched main-enabled and main-disabled pairs, a separate fused CUDA run, the complete 50,255-file export, a separate metadata test and mixed OCR with real worker counters. |
| Fresh managed OCR installation | On Linux, a disposable profile with empty runtime and model caches downloaded the pinned worker and 1,706,030,528-byte model, verified their identities and passed the installer's readiness check in 1,585 seconds. Using the new installation offline, a real cold scan returned the exact sentence “Beacon 7301 recorded 32 centimeters at noon.” in 185.76 seconds. Removal succeeded. |
| CPU allocation | During the `8c73af1` comparison the five OpenVINO CPU workers had disjoint affinity masks covering cores 4–7, 8–11, 12–15, 16–19 and 20–23. Cores 0–3 were outside those masks. |
| GPU validation | The batch-32 native CUDA check compared 131 vectors against eager attention. The minimum cosine was 0.99999653, including reordered, repeated, multilingual and long inputs. |
| Pause | Pausing during an active scan released all inference children. The job cursor held. Lexical search worked, new indexing returned 409 and the same job finished on resume. A separate reindex paused and resumed. |
| Viewer | Chromium opened an actual OCR match on page 12 of 24, with a box at 44.87% of the page height versus 44.89% expected. Scroll, resize, return to citation and the extracted-text view passed. A separate 90-page mixed-aspect test checked virtualization. |
| Extracted text | Headless Chromium opened a repeated sentence at offset 5,904,943 of 6,405,496 characters using the real viewer and window logic with intercepted requests. Fourteen windows loaded across both directions. Returning to the citation restored the same vertical position. HTTP tests cover permissions and stale revisions. |
| Package | An isolated build with deliberately stale runtime and bytecode files produced a clean tarball. The gate checks bundles, source maps, exported declarations and the named benchmark and script files. Private database, JSON, Markdown and script fixtures placed beside public files were excluded. |
| Restore | After the timed run, a group, a Markdown upload and a three-page text PDF were added. Conflict detection worked. A quiescent snapshot of the stores and a SQLite backup restored into a separate profile. All 704 articles and 50,304 vectors, group assignment and both raw hashes survived. Hybrid search, forced reparse, lexical retrieval and page-two PDF boxes passed. |
| Active Directory | A disposable Samba domain in an isolated network tested Kerberos login, nested groups, sealed LDAP, signed encrypted SMB, digest verification, user-specific allow and deny cases for bases, search and raw files, administrative controls, and logout. |
| Graph | HTTP fixtures exercise sync, per-item grants, identity translation, failures and retries. Tenant consent, production directory policy, HTTPS and the actual share must be verified at the installation site. |

## Earlier development snapshots

Evidence collected on the development host. Each row states what ran and what
was observed; unrun checks are listed separately rather than assumed.

| Date | Check | Result |
|---|---|---|
| 2026-12-08 | Scanned PDF through OvisOCR3 | Raster-only PDF (903 KB) → `Scanned invoice total 42 dollars`, 1 chunk with a stored vector, hybrid search hit |
| 2026-12-08 | SIGKILL during import | 30,951 chunks before, 30,951 after; no recovery deletion |
| 2026-12-08 | Graceful SIGTERM | 303,873 chunks before and after |
| 2026-12-08 | Citation matrix, 25 sessions x 10 turns | 250/250 turns contained knowledge-document links; sampled URLs returned 200 |
| 2026-12-08 | Citation viewer | Chunk link opens the sidebar at the cited lines with the amber highlight; original link serves the raw file |
| 2026-12-08 | Samba AD sign-in and SMB ACLs | Kerberos login, nested groups, allowed/denied files, fail-closed hidden documents |
| 2026-12-08 | Fresh-profile install | Tarball installs, boots, creates a base, imports a file, returns a hybrid hit |
| 2026-12-08 | Reranker devices | CPU 57–100 ms/pair; NPU 272 ms/pair; iGPU and CPU OpenVINO paths reject the converted int8 graph |
| 2026-12-08 | Query embedding device | `[kb-embed] worker device NPU`; `/knowledge/embeddings/status` reports `lastDevice: NPU` |
| 2026-12-09 | Packed install and removal (offline pnpm shim, warm store) | `smoke-packed-install.mjs` packs 0.9.9, installs with `--offline --store-dir`, boots `:31879`, and official DSH removal leaves no `dsh-knowledge` entry |
| 2026-12-09 | One-command install | `scripts/install-plugin.sh kbtest ./dsh-knowledge-0.9.10.tgz` in an empty `DSH_HOME` installed offline with build approvals and resolved `dsh-knowledge/knowledge` |
| 2026-12-09 | SIGKILL after rebuild | `kill -9` at 55,685 chunks; restart reported 55,685 chunks. Reindex resumed at 4,808 remaining |
| 2026-12-09 | Multi-lane embedding | iGPU, NPU, and two CPU workers active; 1,065 chunks/min versus 786 on the int8 iGPU alone |
| 2026-12-09 | Post-rebuild citation sample | Five threads × ten prompts through real DSH sessions: 50/50 answers contained knowledge-document citation links |
| 2026-12-09 | Search pause observed live | `searchActive` true and all five CPU lanes at pending 0 for the duration of a search |
| 2026-12-09 | Search parks CPU lanes | Live searches under matrix and rebuild load: 4.2–9.0 s end to end, rerank 2.8–5.3 s, versus 9–13 s before the pause |
| 2026-12-09 | OCR parks the discrete-GPU lane | One-page raster upload: `ocrActive` true and `mainGpuAllowed` false within 3 s, held for the ~80 s OCR pass, resumed after completion |
| 2026-12-09 | Interactive preemption | A real DSH model request parked CPU and GPU.1 lanes within 1 s and killed their in-flight batches; the turn going idle resumed them 2 s later, with iGPU/NPU work uninterrupted |
| 2026-12-09 | Eight-lane embedding | iGPU, NPU, GPU.1, and five pinned CPU workers active together; 1,166 chunks/min versus 1,065 with four lanes |
| 2026-12-09 | Mixed text and scan PDF | 11-page PDF, 10 text pages plus one raster sentinel: all text retained and the raster page recognized without a text layer |
| 2026-12-09 | Citation integrity after rebuild | 250 lexical + 50 hybrid queries: every top hit had an existing document and chunk, and chunk text matched the stored raw text |
| 2026-12-09 | Browser citation click on rebuilt corpus | `Abbey Road` answer carried three chunk links; the first opened the Source sidebar at Lines 3–5 with the paragraph highlighted and the document rendered as Markdown |
| 2026-12-10 | OCR word-box highlight | Raster-only PDF cited by OCR text: Original tab drew an amber box over the recognized words, with the note that OCR text and bounds can differ |
| 2026-12-10 | Scanned PDF original fallback | Raster-only PDF: Original tab rendered page 1, showed the OCR text as an image, and displayed the no-text-layer note instead of a fake highlight |
| 2026-12-09 | Original PDF highlight | Clicking `↗ original` on a text-layer PDF opened the Original tab at page 1 and drew the cited line's highlight |
| 2026-12-09 | OCR citation click | `mixed-raster.pdf` answer cited the OCR document; the Source sidebar showed Lines 1–21 including `MIXED OCR SENTINEL`, highlighted, with working `Open original` |
| 2026-12-09 | Full test suite | 894 passing, 7 skipped; the panel suite skips itself when jsdom is absent in this checkout |

## Historical limits of the December 8–10 checks

- The complete 50,255-file Wikipedia import. The base held 5,695 documents during
  those checks. The recorded job was still running then.
- Live SharePoint or OneDrive against a Microsoft tenant. The Graph connector is
  fixture-tested only.
- Page-level OCR progress. Progress is reported per document; the Ovis worker
  returns page results only when a PDF finishes.
- Managed OvisOCR3 installation end to end. The installer is unit-tested and the
  legacy install was detected. The December 11 verification above includes the fresh 1.7 GB download.
- Windows and macOS.

## Earlier OCR admission checks

`ovisOcrPdfPages` reads `nvidia-smi` before starting the worker. If less than
4096 MiB is free, it throws `ocr_gpu_busy` with the measured free memory instead
of competing with an interactive model for the discrete GPU. The document stays
unprocessed and can be rescanned when the model is unloaded. No iGPU or CPU
fallback exists for OvisOCR3, so this is a pause, not a downgrade. The guard was
added on 2026-12-08 while a 22 GB model server held the GPU; that specific low-memory test was pending at the time.

| Date | Check | Result |
|---|---|---|
| 2026-12-09 | Lane calibration and GPU admission | GPU.0 cosine 0.999698 and GPU.1 0.999734 against the CPU reference; main lane queued correctly below reserve |
| 2026-12-09 | SIGTERM with calibrated lanes | 157,038 chunks before and after a graceful restart; all eight lanes re-enabled and recalibrated on the next embed (GPU.0 0.999698, GPU.1 0.999734, NPU 0.999731) |
| 2026-12-09 | Corpus completeness gate | `scripts/verify-corpus.mjs` walked 50,255 files: 5,644 file documents indexed, 44,611 missing, 3,113 without chunks, 0 chunks without vectors (exit 1 while gaps remain) |
| 2026-12-10 | Citation viewer, text layer page 30 | `court-web.pdf` chunk `2546ec95` → `kind: pdf`, `page: 30`, 1 box, `source: text` — exact text-layer page coordinates |
| 2026-12-10 | Citation viewer, multi-line CJK OCR | 2-page raster `cjk-scan.pdf`, quote spanning two lines → `kind: scan`, `page: 0`, 2 boxes, `source: ocr` after installing `chi_sim` |
| 2026-12-10 | Citation viewer, row-accurate table | NYC verdict sheet row 34 with quote `Check No. 003006; $35,000` → `kind: scan`, `page: 2`, exactly 1 box at the cited row |
| 2026-12-10 | Citation viewer, no OCR match fallback | OCR attempted but quote not found → page image with an explicit “OCR did not locate the quoted passage” reason |
