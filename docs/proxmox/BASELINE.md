# Authoring baseline

Local checks on 15 December 2026. Plugin revision `7d51a9f6ba9460c07f896c19e19c39f6c3f4f4b2`. No production code was modified. Use the exact [rerun commands](starter/README.md) when picking up the assignment.

| Check | Observed | Scope |
| --- | --- | --- |
| Existing plugin, Vitest 4.1.10 | 375 tests passed across 10 files | Focused regression suite on the plugin checkout with an isolated test home |
| Starter, Node 24.22.3 | 63 tests passed, none skipped | In-memory policies, loopback HTTP fixture, injected adapters and qualification checks |
| Starter, TypeScript 5.9.3 | Passed without emitting JS | Strict checking of the scaffold and its tests using installed repository development types |
| Docker Compose 2.40.3 | All roles passed config validation | Syntax and Compose model only. No image was built, pulled or started |
| Task mapping | 30 ordered items with procedures. Empty evidence returned nonzero with 28 missing entries | D28 and D29 are deferred. D30 remains open |
| Handoff | Relative Markdown links resolved locally | No live credentials, user content or model packs included |

The 375 and 63 counts refer to different suites. Neither is the complete plugin release suite. No task is qualified from this baseline alone. Physical GPU throughput, VM isolation, tenant ACLs, TLS forwarding between guests, production rollback, browser sessions and multi-rig failover still require separate evidence.

The table records the initial handoff before adding D00. The first return is now the [OneDrive adapter demo](ONEDRIVE-DEMO.md). D01–D04 follow as the first infrastructure patch. See [the assignment](SOL.md).

### OneDrive priority update

After adding D00, all 65 starter tests passed. The matrix contains 31 cases. The owner demo has its own evidence gate. Missing OneDrive evidence keeps D00 open independently of the 28 required deployment receipts and two deferred items. No Microsoft account or tenant was used.
