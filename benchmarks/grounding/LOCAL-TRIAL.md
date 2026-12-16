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

## Follow-up protocol

The next run uses the production per-call scheduler with the original 16-decision cap. It retains every partial and timed-out case, the two missing-row errors, selected literary answers requiring closer review, and two controls. Report these separately from the baseline. Keep the 50 Wikipedia and 15 additional evaluation prompts sealed until the candidate is stable. Recheck live behavior, including original reader links, before release.
