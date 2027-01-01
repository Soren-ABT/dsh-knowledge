# Offline evidence checks

The synthetic drive fixture and reference matching routines come from
[averyjohnkucan-arch’s #128](https://github.com/Soren-ABT/dsh-knowledge/pull/128)
at [6bbaa026](https://github.com/Soren-ABT/dsh-knowledge/commit/6bbaa026ff09f7cb258ffe98967d4fea8400ee7d).
This subset uses the current knowledge search tool, SQLite store, source metadata
and reader. It runs in a temporary profile without a model, chat session, network
corpus or credentials. The package allowlist and package verifier exclude this directory.

Run from a development checkout with the host SDK and test dependencies installed.

```sh
npm test -- benchmarks/grounding tests/grounding-integration.spec.ts --reporter verbose --silent=false
```

## Topic inventory

The [topic fixtures from averyjohnkucan-arch's #128](https://github.com/Soren-ABT/dsh-knowledge/commit/2a270cd837dee7648e9b6980165d4612c69a5038)
pair 12 questions with passages from a 39-article inventory. Run the inventory
check with `npm test -- benchmarks/grounding/topics.test.mjs`. It checks the
rubrics and references offline without downloading any articles.

For a local copy of the matching Markdown files, call `verifyArticles(directory)`
from `topics.mjs` to verify each file digest and locate the expected passages.
The article text is not bundled. A passing inventory check alone does not
measure retrieval or answer accuracy.

## What the counts mean

The importer sees 96 short source paragraphs and their relative file names. It
never sees the 60 questions, expected answers or scoring keys. The 12 projects
include conflicting drafts, signed rules, permits and unrelated parking notices.
Each question needs two to four sources, for 180 required source occurrences.

Each call uses the original question and lexical top eight. The second mode also
enables adaptive ranking, grouping by document and the built-in multi-hop probes.
The comparison measures that combination. The token limits apply to rendered
search output under the default counter.

- **Retrieved** counts expected file and passage pairs in the returned hits.
- **Delivered** requires the same pair in the final tool text with an unambiguous
  source offset. Repeated excerpts without unique offsets are counted separately.
- **Complete** requires every source for a question. An isolated hit cannot pass.

The scorer checks evidence availability. It does not grade answers or entailment.
The fixture is synthetic, English and deliberately multi-document. Repeated runs
use the same questions. Keep independent corpora for tuning and validation.

## Starting measurements

Windows with Node 24.24.0, local SQLite, no embedding or reranking model.

| Tool mode | Budget | Retrieved / 180 | Delivered / 180 | Complete retrieved / 60 | Complete delivered / 60 |
|---|---:|---:|---:|---:|---:|
| Lexical | 256 | 63 | 55 | 0 | 0 |
| Adaptive multi-hop | 256 | 102 | 65 | 12 | 10 |
| Lexical | 1024 | 63 | 63 | 0 | 0 |
| Adaptive multi-hop | 1024 | 102 | 102 | 12 | 12 |

## Linked records on the integration branch

With the same Windows setup and the default counter, the adaptive multi-hop
path delivered all 180 required passages for all 60 questions at 256 tokens.
This is a development fixture. The test requires 48 complete questions to
allow for differences in tokenization and tie breaking. A complete set of
passages says nothing about a model's arithmetic or its final decision.

The short-record lookup runs on a single eligible library of 2–256 documents
using unfiltered lexical search with adaptive ranking, document grouping and
multi-hop enabled. It links single-chunk records of at most 512 characters.
The 96,000-character cap applies to the whole library for one chunk per
document and to the short subset for a mixed library. Longer documents
remain searchable. A partial index cannot establish that a companion is
missing. Libraries over 24 documents need a source revision for invalidation.

The lookup uses shared identifiers, explicit references to unique document
titles and declared aliases. For aliases the cold builder accepts at most
64 declaring records and requires a unique owner and destination. It stores
the postings and discards the temporary text map after building. It can
match a subject after its identifier in a lexical hit. Reads
recheck membership and revisions. Ambiguous names, historical questions,
and explicit identifier lookups retain the existing fallback paths. A nearby
number cannot establish a link. When a conflicting entry is filtered, the
model still receives the available facts with a warning about missing values.

For budgets up to 1,024 tokens, the renderer can show just the directory
and an unambiguous matching fact. The complete structured hits remain
available. Pass the whole case-sensitive `@~` or decimal citation to
`knowledge_get_document`. Both encodings preserve the chunk UUID. Plain-text
imports keep revision UUIDs in source metadata even when the visible label
is shortened. `records.test.mjs` checks the native tool, model-visible text
and citation readback together. `tests/record-links.spec.ts` covers stale
citations, competing identifiers, withdrawn records, corrections and
two-sided comparisons.

## PDF checks

The PDF test separately extracts quotations from the actual tool output and checks
the indexed passage, original page and highlight. It supplies no expected page to
the reader. A missing expected PDF fails. Plain text has no original-page score.
These checks do not exercise scanned documents, external datasets, live research
or model-generated answers.
