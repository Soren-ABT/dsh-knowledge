# Accepted risks and non-defects

This register records findings that were reviewed and deliberately accepted. An audit should not count these as defects unless it can show a new concrete failure mode not covered here.

1. **Quota ledger is per process.** The storage-quota ledger is in memory. Two DSH processes writing the same store at the same time are unsupported for any feature; the resume lock already reports the store identity. Deployments must run one writer per store.
2. **Deletion credit is conservative after a crash.** Deleting a charged document credits the exact marker recorded on the row to the live ledger. A crash between a delete and its credit can leave the next process over-counting until restart. Restarting reseeds from `usageOverview`; a row with no marker credits nothing and may remain counted until that reseed.
3. **`conflict: "replace"` is destructive by contract.** An explicit replace removes the previous document before the new charge is evaluated. If the new document then exceeds quota it is rejected, and the old document is gone. Callers that need rollback must upload under a new name and delete explicitly.
4. **Administrators may maintain private bases.** The `settings` role can rename, publish, or delete any base, including a private base. This is an administrative maintenance capability, not a content-read path; content reads still pass `canAccessDocument`.
5. **OCR probe TTL.** Tesseract language/binary probes are cached for 60 seconds; installing or removing traineddata inside that window can use a stale set until the TTL expires. Managed OCR install/remove invalidates the caches immediately.
6. **60,000-file directory cap is not load-tested.** The cap is enforced and reported as `max_files`. A fixture of 60,000 files is not part of the offline suite for cost reasons; the depth-cap estimate-vs-actual regression is.
7. **Client panel tests need jsdom.** The behavioural panel spec is skipped when the sibling DSH checkout has no `jsdom`; the pure policy test for poll sequencing runs.
8. **View-time OCR is approximate.** Scan highlighting depends on the host `tesseract` and its traineddata. Without the package or the matching script data, the viewer opens the page image and states that the quoted passage was not located. That is the intended honest fallback.
9. **Page-sized chunk fallback.** A citation without an exact quote falls back to the whole chunk. Page-sized chunks can therefore highlight several matching rows. Exact-quote citations pass a quote and produce row-level boxes.
