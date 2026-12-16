# D00 · OneDrive adapter demo

**First demo priority, before the Proxmox lab.** Show how well the KB processes a real OneDrive folder using the same indexing and retrieval code planned for SharePoint Online. Start on a laptop with an isolated DSH profile. No second machine, GPU fleet, separate portal or new transport is required.

**Status** — Development assignment only. No account is connected. The first live run requires the account owner's interactive authorization. Use synthetic demo files, a private KB and a local approved model. Do not publish account details, actual files, original URLs, tokens, drive IDs, screenshots of private material or raw traces.

## What to reuse and what to change

Read `docs/sharepoint.md`, `src/knowledge/sharepoint.ts`, `src/knowledge/original-stream.ts` and `tests/sharepoint.spec.ts`. The existing adapter uses application credentials, resolves drive targets and starts a drive-root delta feed. A work account's SharePoint personal-site URL does not prove that consumer OneDrive sign-in works. Do not point the existing whole-drive sync at the owner's account to approximate this demo.

1. **Choose the account path.** Establish whether the account is personal Microsoft or work/school through the supported sign-in flow. Implement [delegated Microsoft Graph access](https://learn.microsoft.com/en-us/graph/auth-v2-user) for the signed-in owner. Use a supported account registration, authorization code with PKCE and a supported auth library. Verify [drive discovery](https://learn.microsoft.com/en-us/graph/api/drive-get?view=graph-rest-1.0) and the actual granted scopes. Handle denied consent and organizational approval requirements explicitly. Keep the production app-only path independent.
2. **Keep the source read-only.** Start with delegated Files.Read where supported. Never request write or tenant-wide permissions as a fallback. Keep credential material server-side in the isolated session. Avoid persistent refresh access for this short demo. Disconnect clears local credentials, stops work and invalidates access. Never ask for a token in chat.
3. **Bind one folder before import.** The owner creates a disposable test folder in OneDrive and supplies or selects its exact location. Resolve and confirm the account, drive and folder before sync. The delegated read scope may cover more than that folder. Enforce the narrower boundary in the adapter on every enumeration, download, re-fetch and resume. Use [paged child listing](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0) from the confirmed folder ID. Never enumerate the drive root as a fallback. Do not follow shortcuts, shared links or remote items outside the binding. Reject ambiguous scope. Abort if the folder disappears or the account changes.
4. **Keep one ingestion pipeline.** Feed stable item IDs, revisions and verified bytes to the existing KB capture, OCR, chunking, embedding and citation paths. Do not invent Graph grants. Use owner-only visibility and refuse other readers. When signed-in access cannot be preserved through chat, demonstrate retrieval through the signed-in KB panel and record the chat gap. Do not mark the library shared.
5. **Sync again safely.** Use a bounded folder rescan with stored item versions for the first demonstration. Only reconcile removals after a complete listing. Withhold newly unauthorized content immediately. Do not treat an interrupted scan as an empty folder. Test pagination, duplicates, throttling, moves, expired credentials and reconnect with fixtures. Investigate [Graph delta](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0) separately and use it only if scope is proven. Do not claim delta coverage for a rescan.

## Live demo script

The owner makes all OneDrive edits in the Microsoft UI. The adapter never writes to the drive.

| Step | Action | Evidence to capture |
| --- | --- | --- |
| 1 | Use the [three-source Aster fixture](ACCEPTANCE.md#reproducible-three-source-fixture), with a nested folder, a scanned PDF, a native PDF and a decoy. Put an unrelated synthetic marker outside the selected folder. | Record expected file and page counts. Verify the adapter does not enumerate or fetch sibling content using a controlled request trace. |
| 2 | Connect, select the folder, preview its scope, sync and repeat an unchanged sync. | Record counts, elapsed time, failures and OCR results. No duplicate documents, unnecessary reprocessing or out-of-scope hits. |
| 3 | Ask the unscripted Aster question without naming sources. Open the text and Original links. | Record the answer, retrieval time, source coverage and whether the exact quoted spans match. Expect May 16, 2026. Keep the unsupported chat path clearly marked if applicable. |
| 4 | Change the clearance date to May 20, rename the handover file and resync. Try the old citation. | In a fresh session the answer changes to May 20. No duplicate handover. Old boxes never appear on replacement bytes. |
| 5 | Move Clearance out of scope or delete the demo copy, then resync and ask again in a new session. | No current clearance claim or stale link. The missing dependency is identified. Check a different reader cannot see any source. |
| 6 | Disconnect during a read, sign out, then try a stored link. Remove the isolated test data and local credential state. | No access through the old session, no outstanding worker and no remote mutation by the adapter. The owner controls any Microsoft-side cleanup. |

**Report separately.** A OneDrive pass demonstrates delegated access, processing, retrieval, updates and citation behavior on that account type. D16 stays open for SharePoint site permissions, library enumeration, application grants, group inheritance, revocations, delta recovery and organizational policy. Record the actual sign-in type, sync method, observed counts, timings, misses and limitations. Score the live demo only with real OneDrive evidence. For fixtures use the status “local only” and keep D00 open.

**First return to review.** Deliver the smallest patch with an injectable delegated reader, folder-bound traversal and reconciliation tests, plus the exact rerun commands. Include a short checklist for the owner to sign in through the browser. Continue independent D01–D04 work if live consent is unavailable.
