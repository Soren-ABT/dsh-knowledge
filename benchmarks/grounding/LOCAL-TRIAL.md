# Local research evaluation, 16 December 2026

## Scope

This is development evidence. It does not certify the interactive Harness or a production deployment. No requests went to a hosted model. The isolated test used local Strata, Qwen4 35B A3B IQ4_XS, an INT8 cache, a 65,536-token context and local Qwen3 embeddings. The test library held 103 documents and 462 chunks. The [reproduction guide](README.md) describes the input materials and the separation of scoring data from inference.

Each question started a new investigation. The indexer chose searches, checked quotations, reopened internal text and fetched the cited original PDF pages. A separate model call wrote the final answer using the checked report. The test did not exercise the browser, approval dialog, durable accounting or the live inference GPU. Timings include research, evidence checks and final writing after indexing.

## First full generation trial

The baseline used the behavior at `72a2a14`. The original runner imposed a five-minute budget on the entire investigation. A timeout here cannot be attributed to the live service. The median time for 148 answers was 46.6 s. Two additional investigations timed out.

| Material | Attempts | Planner complete | Planner partial | Timeout | Median seconds per answer | Internal matches | PDF matches |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Individual novels | 45 | 40 | 4 | 1 | 33.1 | 144/144 | 144/144 |
| Comparisons across novels | 15 | 8 | 6 | 1 | 127.3 | 81/81 | 81/81 |
| Census tables | 30 | 30 | 0 | 0 | 32.2 | 119/119 | 119/119 |
| Nested shared drive | 60 | 56 | 4 | 0 | 52.7 | 256/256 | — |
| Total | 150 | 134 | 14 | 2 | 46.6 | 600/600 | 344/344 |

Each match counts one returned finding. Internal matches require the selected text, document revision and chunk to agree. PDF matches require a page image and a continuous string matching the highlighted characters using an independent PDFium reader. The separate Poppler whole-word check flagged 76 excerpts. All 76 matched at character precision. Keep both records. Word boundaries can include punctuation outside a quote.

These figures measure evidence placement. They cannot tell whether the model selected every necessary fact or drew a valid conclusion. Two answers, P02 and P13, cited identifiers absent from the verified findings. The first 150 questions remain development cases throughout.

## What the baseline exposed

- G17 and G23 retrieved resident counts for both subjects. The planner quoted just one resident row, then the answer used an apportionment count for the other. Replaying the recorded passages against the new table check flagged those two reports out of 30. The arithmetic screen also flagged G18, G21, G24 and G27. They expressed a negative change as a decline, and review confirmed the arithmetic.
- D46 correctly calculated the waiting period but missed the separate certificate's later effective date. Every query for the certificate combined it with unrelated project terms. D14 and D19 gave correct conditional maximums while flagging the lack of historical attendance.
- P02 repeatedly read the same scene. P09 selected both sides of a causal sentence without the sentence itself. P13 confused being burned as fuel with being cooked as food. These are different failure modes. A search term or planner note cannot stand in for a quote.
- P14 exposed a mistaken premise in the question. The selected edition identifies the examiner as the Dormouse on page 119. The first answer found the diagnosis and questioned the name. The scoring note was corrected while preserving the wording and original result.
- C06 and P12 timed out. C13 showed why the planner's own completion status cannot decide whether a comparison covers all the requested aspects. A comparison that uses a different scene is acceptable if its evidence directly supports the analysis.

## Follow-up investigations

The following runs used the indexer's per-call scheduler with a 16-decision cap. Each started from an empty research state. Subsets were deliberately selected for failures and regression checks. The two 150-question runs used the same wording, but changed both the software and the ranking path. Differences between runs cannot be attributed solely to the model or to reranking.

| Code | Local trial | Cases | Complete | Partial | Failed or unavailable | Median answer time | Text matches | PDF matches |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5b9c571 | Targeted replay | 30 | 19 | 11 | 0 | 65.1 s | 145/145 | 126/126 |
| 72e2682 | Warm replay | 17 | 15 | 2 | 0 | 42.0 s | 78/78 | 63/63 |
| 5c7425a | Indexer reader | 150 | 132 | 18 | 0 | 36.8 s | 627/627 | 387/387 |
| ef77140 | Reader replay | 54 | 38 | 16 | 0 | 45.2 s | 239/239 | 179/179 |
| e9e5654 | Follow-up check | 18 | 13 | 4 | 1 | 41.1 s | 70/70 | 54/55 |
| 3f8c26e | Final local subset | 8 | 4 | 4 | 0 | 47.3 s | 38/38 | 30/30 |

- Both original timeout cases returned answers. The targeted replay's first six cases ran while the optional reranker was still loading. All six were partial. The warm replay repeated those cases. The runner now copies local model files, skips startup downloads and checks readiness first.
- The reader run used a local, read-only fixture identity and the indexer research path. This checks per-document visibility in an isolated library. It does not establish that a deployed login, SharePoint, streaming or restart path works. Both paths use hybrid search. The indexer skips optional reranking during reader research. Keep this difference visible when assessing parity.
- On the reader run, six year-over-year questions used the wrong columns. A placeholder in an earlier row interrupted heading detection. The 54-case replay included all 30 Census cases. It retained the right columns for four of those six, but G09 and G27 still lost the heading because it and the values came from different windows. After checking the intervening structure, all ten year-over-year questions had the correct resident and apportionment changes in the 18-case check. Report this as a focused retest. There is no single clean 30-case or 150-case certification.
- C05 ran for about 373 seconds on the 54-case replay and returned a partial report. Its runtime exceeded five minutes without a whole-job timeout. All 253 planner calls in that run took less than 147 seconds each. Simulated and isolated timings do not establish latency under multi-user load.
- The site and permit, attendance, and conditional revenue examples D03, D27, D46 and D54 gave the expected main results in the 18-case check. An assumed sellout supports a calculation at the documented price. An actual date of a sellout would require another record. Keep that distinction when scoring gaps.
- An unused heading in the 18-case G03 report overlapped shifted copies of the year labels in the PDF text layer. The numeric rows were correct. Keep the geometry failure in the record. The viewer now withholds the ambiguous highlight. A page without a precise highlight is still a failed exact selection.
- Comparison results vary. C05 can substitute a quality such as courage for an object someone already owned. C06 can drift to another episode and C13 can omit one book. Preserve reasonable alternative interpretations, inspect the actual evidence for each requested work and require a meaningful comparison. In the 18-case check, C13 failed before retrieval because the model repeatedly sent a malformed plan. The next version retries with a single model-selected query.

## Where evidence appeared in the 150-case reader run

An offline replay of the journal at `5c7425a` checked the recorded prompts against the case generator. Each column counts questions covering every prescribed reference, using [the trace definitions](README.md#compare-retrieval-and-citation-coverage). The checks are independent. Previews can be shorter than the text available to the planner.

| Material | Questions | Preview phrases | Selected phrases | Cited phrases | Cited documents |
| --- | ---: | ---: | ---: | ---: | ---: |
| Individual novels | 45 | 43 | 38 | 38 | 44 |
| Comparisons | 15 | 6 | 2 | 2 | 15 |
| Census | 30 | 30 | 30 | 29 | 30 |
| Nested drive | 60 | 58 | 50 | 50 | 58 |
| Total | 150 | 137 | 120 | 119 | 147 |

The three missing document sets were D03, P07 and D27. Look at the evidence before attributing a miss to the retriever, planner or writer. All 15 comparisons cited every required book, but only two used all the reference phrases. Review alternative scenes against the exact relationship asked for. These counts cannot establish overall answer accuracy or replace original highlight checks. Keep this baseline distinct from the subsequent eight-question subset and the untouched Wikipedia qualification.

## Reading the returned material

The [case review](READER-REVIEW.md) graded the answers at `5c7425a` against the actual evidence supplied to the writer. It found 112 supported main answers, 26 partial answers and 12 failures. The drive examples passed 57 of 60. Cross-book comparisons passed five of 15 even though every answer cited all the requested books. Preserve the individual judgments and investigate missing relationships before raising retrieval volume.

An offline replay reimported the same 103 documents into a temporary database. It matched all 387 recorded PDF selections from that run to their original files, pages, chunk offsets and visible search or read excerpts. For each proposed expansion the check used only a contiguous portion of the longest matching preview. Results below are input and viewer checks on the revised code. The writer did not generate new answers.

- The reader recovered speaker, subject or preceding exchange context for 43 passages. All 43 matched the internal selection, the original page opened, and PDFium independently matched every selected character. For example, the answer to A09 can now include the admission that prompted the Pigeon's reply. These checks do not establish whether the model will interpret the exchange correctly.
- The numbered Census files placed captions after the grid. In the first replay, 38 of 80 eligible rows retained their printed table numbers. Handling a short explanatory line before the footnotes brought this to 80 of 80. A separate preview check on the 54-question follow-up found 81 of 81. These denominators cover rows with existing column headings and a visible caption for a numbered table. The lettered table had its caption in a different chunk and is excluded. The reader must never infer a table number from the excerpt identifier.
- Keep G04 and G21 on the precision checklist even though their requested calculations passed. A result can use the right inputs and still mislabel a secondary fact. Rerun the entire development inventory before claiming improved answer quality.

## Local checkpoint

Across the two full passes and five targeted runs, the 150 development questions generated 427 attempts. There were 424 final answers, two original timeouts and one unavailable plan. This accounting excludes pilot runs. Repeated questions are regressions and cannot be counted as independent accuracy tests.

All 1,797 returned internal excerpts matched. PDFium confirmed 1,183 of 1,184 original selections at character precision. Replaying all the saved PDF quotes through the revised matcher flagged the shifted header in G03 as ambiguous and found the remaining 1,183. The mismatch remains a failure in the original trial. A document-level link or an ambiguous highlight does not pass the precise-highlight requirement.

At `3f8c26e` the last eight questions returned four complete and four partial reports. C13 recovered from malformed planning and retrieved all three books, but the explanation still lacked the relevant mechanism in one. C05 again substituted courage for a physical object. The site and capacity questions D03 and D46 were answered correctly. G03 and G09 had the correct resident and apportionment changes.

Keep C05 and C13 open. Check whether the planner looked for the right relationship, whether the cited excerpts show it, and whether the writer drew only supported conclusions. Recheck reader behavior with the actual indexer, live Harness and source viewer when the lab is available. The independent 50 Wikipedia questions and 15 additional prompts, concurrent live load, two clean reviews, final maximum-effort audit and publication are still pending.
