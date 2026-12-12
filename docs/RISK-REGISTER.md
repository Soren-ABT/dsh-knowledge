# Accepted risks and non-defects

This register records operating limits and behavior that matter when deploying and reviewing the plugin.

1. **Quota ledger is per process.** The storage-quota ledger is in memory. Two DSH processes writing the same store at the same time are unsupported for any feature; the resume lock already reports the store identity. Deployments must run one writer per store.
2. **Storage accounting is process-local.** Deletion credits the recorded charge or the row’s contribution to the initial usage snapshot. If crediting fails after the row is deleted, the running process can report too much usage until restart. A fresh process seeds its ledger from the surviving rows.
3. **Upload replacement uses a new ID.** A successful explicit replacement invalidates links to the superseded document. The old document stays readable until the replacement is ready and within quota.
4. **Administrators may maintain private bases.** The `settings` role can rename, publish, or delete any base, including a private base. This is an administrative maintenance capability, not a content-read path; content reads still pass `canAccessDocument`.
5. **OCR probe TTL.** Tesseract language/binary probes are cached for 60 seconds; installing or removing traineddata inside that window can use a stale set until the TTL expires. Managed OCR install/remove invalidates the caches immediately.
6. **Host directory scans are capped at 60,000 supported files.** The browser folder picker has no item count limit. A disposable 60,001-file tree exercised flat discovery, both quota estimates, cancellation and cleanup. The fixed throughput benchmark uses real articles. The fast offline regression suite uses smaller limits.
7. **Client panel tests need jsdom.** The panel interaction tests use the pinned development dependency `jsdom`. Missing it fails the tests. Real-browser checks also cover scroll position, page highlights and long extracted text.
8. **View-time OCR is approximate.** Scan highlighting depends on the host `tesseract` and its traineddata. Without the package or the matching script data, the viewer opens the page image and states that the quoted passage was not located. That is the intended honest fallback.
9. **Page-sized chunk fallback.** A citation without an exact quote falls back to the whole chunk. Page-sized chunks can therefore highlight several matching rows. Exact-quote citations pass a quote and produce row-level boxes.
