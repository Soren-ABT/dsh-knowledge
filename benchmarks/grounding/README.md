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

The PDF test separately extracts quotations from the actual tool output and checks
the indexed passage, original page and highlight. It supplies no expected page to
the reader. A missing expected PDF fails. Plain text has no original-page score.
These checks do not exercise scanned documents, external datasets, live research
or model-generated answers.
