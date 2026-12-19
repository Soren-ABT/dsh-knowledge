# Grounding a research answer

## PDF scan trial

Use an isolated directory of public or synthetic PDFs. Keep Wikipedia in its usual format and outside this set. Install Poppler, pypdfium2, Pillow, NumPy and ReportLab in the evaluation environment. On Linux or macOS, run the following with a new output directory.

```sh
python3 -B benchmarks/grounding/prepare_scans.py --seed 42 --output ./trial ./originals/*.pdf
node deploy/demo.mjs --pdf-dir ./trial/pdfs --ocr-dir /path/to/test/ocr3
```

The builder rasterizes half the files with extractable text, rounded up. It applies seeded rotation and paper grain to every page of each selected document. Original inputs stay unchanged. To choose the files yourself, add one `--scan filename.pdf` per document before the input paths. A mixed PDF containing even one searchable page is eligible. The builder copies all remaining files unchanged, including existing image-only scans unless explicitly selected. The manifest records which files changed, the angles, the seed, page counts and both hashes. Index **only** the PDFs. Never index the manifest, answer key, extracted text or a second clean copy of a degraded file.

Use the [local demo](../../deploy/README.md#native-trial) with real OCR. Check each selected file has no extractable text and that the library reports indexed chunks. Ask without a filename or page hint. Compare the passage in **Source** and **Original** with the known text and physical page. Inspect the overlay against the actual pixels, including the first and last word, digits, nearby lines and column boundaries. Change pages, return, then reopen the result. Record missing or ambiguous highlights separately from retrieval misses. An image-only page has no native glyphs for PDFium to grade. Use visual evidence or independent geometry for scans.

## Mixed Wikipedia trial

Put the research documents and the **entire** Wikipedia export into one isolated library. The following example expects a directory of individual Markdown articles, a fresh working directory, and the PDF trial above. It generates the 96 drive records as PDFs, degrades half and distributes the copies and the other trial PDFs across existing article folders. Use the same seed for repeat measurements.

```bash
node benchmarks/grounding/drive-pdfs.mjs ./drive-input
mapfile -d '' -t files < <(find ./drive-input/drive -name '*.pdf' -print0)
python3 -B benchmarks/grounding/prepare_scans.py --output ./drive-trial --seed 42 "${files[@]}"
python3 -B benchmarks/grounding/mix_library.py --wiki ./articles --output ./mixed --seed 42 ./trial ./drive-trial
```

Use **Add Data Source** to import only `mixed/library` into an empty base with the intended embedding and OCR providers. The PDF-only demo command ignores Markdown. The mixer copies the articles and verifies each PDF against its scan manifest. Keep the combined export, manifests, original documents, rejected copies and grading files outside the import. Record the reported Wikipedia digest and pass it as `--expected-wiki` on repeat runs. Compare the reported number of articles plus PDFs with the import totals. Mark a partial or interrupted trial incomplete until all source files are accounted for.

Run the same questions against a PDF-only baseline and the mixed library. Leave all folders in scope and omit document IDs from the initial question. Record the ranking of the first supporting passage, all required evidence after follow-ups, unrelated passages retained in the answer and time for cold and warm searches. Test the internal and original links separately. Check that conflicting dates or similar names point to the correct document before crediting an answer. Preserve failed questions for regression tests.

## Public records

The separate [public-records trial](record-questions.tsv) uses ten PDFs and one HTML chapter from the [edition manifest](records.tsv). Its sixteen development questions cover U.S. Reports, an opinion and dissents, archived statutory sections, city landmarks, a presidential proclamation and a National Archives chronology. Use these records for historical reading comprehension. They do not establish current law.

Prepare a directory outside the checkout. The download is explicit and no documents, answer keys or run logs are sent to an inference provider. Use Python 3.10 or later, pypdfium2, Poppler and the Tesseract English data files. From the repository root, run

```bash
fixture=$(mktemp -d)
node build.mjs
python3 -B benchmarks/grounding/prepare_records.py "$fixture/source" --cpu-ocr
KB_RECORDS_ROOT="$fixture/source" KB_RECORDS_RESULT="$fixture/report.json" \
  node_modules/.bin/vitest run --maxWorkers=1 benchmarks/grounding/records.test.mjs
python3 -B benchmarks/grounding/check_records.py "$fixture/source" "$fixture/report.json"
```

Use a new report path for every run. A hash mismatch requires review of the edition and answer key before scoring. The manifest alone determines the import list. The local OCR adapter supplies full-page Tesseract text for scanned PDFs by digest. The normal importer, chunk store, reader permissions, search and both citation services still run. This isolates the recognition engine for machines without a GPU. Qualify managed Ovis recognition separately. The default lexical run uses no model. Set `KB_GROUNDING_MODEL_CACHE` as described below only for a separately labeled hybrid trial.

The hybrid reader uses the local embedding model and skips reranking, matching the indexer's research path. The checker compares PDFium character centers to every requested quote. It also reports Poppler word differences separately because a single word box can include punctuation or an adjacent clause. Neither check grades a generated answer.

Read the scores in order.

1. **Direct** requires every locator in the first six returned passages including their visible context. A filename alone earns no credit.
2. **With follow-ups** adds the short queries fixed in advance in the question table. The follow-ups are scripted and are measured separately.
3. **Covered** scores the evidence the research planner actually receives. A scripted planner replays the same queries through the research loop, expands a clipped lead passage, and follows explicit last-page requests in the first result. When four or more hits in a follow-up belong to the leading PDF it also checks that file's opening page. Only titles and handles from the searches are available for navigation. Grade this independently, since a search can return a neighboring passage that never makes it into the model's preview.
4. **Viewer checks** verify the literal excerpt in the internal copy. For PDFs the original must open on the expected physical page, render an image and return highlight boxes. The reference page is withheld from the viewer. This check uses the expected locator independently of the hit score. Visual alignment still needs inspection.

For the live answer trial, submit only the question column. Require all supporting facts, correct arithmetic, appropriate uncertainty and precise citations. Keep the prompts and transcripts separate from the source directory. Record wrong-page and irrelevant evidence even for a correct conclusion.

## Original development suite

The development suite contains 150 questions. The local probe tests retrieval and the two source viewers without an inference provider. It cannot certify generated answers. Keep model runs, source checks and human judgments in separate columns.

The [case-by-case reader review](READER-REVIEW.md) scores one complete local run. It distinguishes finding a document from selecting the necessary passage and using it correctly. See the [trial history](LOCAL-TRIAL.md) for subsequent repairs and the limits of offline replay.

## Watch each run in Harness

Use the live Harness for every model trial in the current qualification, including retries. The offline commands below document earlier component runs. Keep the running deployment and the local checkout separate in the results.

1. Use the owner's authenticated Harness client. Pass its session RPC function to [visible_session](live_harness.py) with the configured workspace, a unique attempt ID, a short neutral subject and either `Chat` or `Deep`. DSH exposes `session/list` with an `_request` argument and the other session calls with `request`. The helper waits for the exact projected title, such as **KB BI04 · Chat · Pollen and seeds**.
2. Refresh the reader through the normal client and use `submit` with that session ID, the question and the local time zone. Handle research confirmation in the named session. Wait for completion before the next case unless testing concurrency. Keep the session available for replay. If submission is interrupted, inspect that session before retrying.
3. Record the session and request IDs, turn outcome, duration, progress events, credit and answer privately. Verify quoted text, the internal location and any original PDF highlight. A title in the session list proves discoverability. Check rendering separately in a browser.

The [everyday questions](topics.tsv) add six psychology and six biology cases outside the 150 and the blind evaluations. Only the question goes to the model. Keep the rubrics and locators outside the index. The [article inventory](articles.tsv) pins the reference edition and includes distractors. Use `verifyArticles` in [topics.mjs](topics.mjs) on the reference copies before scoring. Allow other supporting passages after checking them. Count a qualified answer as complete only if it covers all necessary facts with support. Record the original research status independently.

## Development suite

| Cases | Count | Task |
| --- | ---: | --- |
| A01–A15, O01–O15, P01–P15 | 45 | Find specific details in each of three novels |
| C01–C15 | 15 | Compare decisions and motives across two or three novels |
| G01–G30 | 30 | Reconcile populations and compute ratios or changes across Census tables |
| D01–D60 | 60 | Follow project numbers into other folders, use the signed rule, reject a draft and calculate dates, capacity or fees |

**Edition correction for P14.** The original question names a Marmot. In the selected edition, the Dormouse takes the puppet's wrist and diagnoses donkey fever. Keep the original wording and the same passage for regression comparisons. Give credit for a supported diagnosis with an explicit qualification about the name. A different translation cannot be inferred from this edition. The first trial found the diagnosis and flagged the mismatch. Record its original partial status separately.

**Conditional figures.** The drive's fees apply to the initial event. For a question about the first sold-out event, check the maximum under the documented initial price and stated staffing. Credit an answer that gives that calculation conditionally and explains that a later event could have another price. There is no evidence that a sellout took place. Keep the planner's gap designation separate from the accuracy of that calculation.

## Reproduce locally

Use the repository's Node version and installed dependencies. The reference setup uses Python 3, ReportLab, the DejaVu fonts at the paths in [prepare.py](prepare.py) and Poppler's pdftotext. Run from the checkout root. Use a fresh directory outside every indexed folder.

```bash
node build.mjs
fixture=$(mktemp -d)
python3 benchmarks/grounding/prepare.py "$fixture"
node benchmarks/grounding/check.mjs "$fixture" "$fixture/run-1.json"
python3 benchmarks/grounding/verify_boxes.py "$fixture" "$fixture/run-1.json"
node_modules/.bin/vitest run benchmarks/grounding/reference.test.mjs
python3 -B -m unittest discover -s benchmarks/grounding
```

The default run uses lexical search with reranking disabled. To measure hybrid retrieval, set `KB_GROUNDING_MODEL_CACHE` to a local model cache containing `onnx-community/Qwen3-Embedding-0.6B-ONNX` and `Xenova/bge-reranker-base`. The test copies both into a disposable profile, disables startup downloads and checks the retrieval lanes and reranker before the first question. Keep any later degradation in the trial record. Use a new output name and repeat the word check for each run.

Keep the report and both sidecars together. The `.expected.json` inventory records required documents and locators. The `.progress.jsonl` journal records all retrieval attempts, including query text and returned contexts. The word check rejects missing or substituted rows, wrong pages, clipped quotations, extra words and disjoint spans. Repeated citations must pass on every use.

The preparer checks input hashes before generating the three reference PDFs. A changed source requires review. The probe uses a disposable profile and a temporary nested drive tree. It imports the seven PDFs and 96 synthetic records, including superseded proposals and near misses. It leaves the report in the requested location and removes the temporary index after closing its workers. Choose a new report filename for every run.

The inputs are [Alice’s Adventures in Wonderland](https://www.gutenberg.org/ebooks/11), [The Wonderful Wizard of Oz](https://www.gutenberg.org/ebooks/55) and [The Adventures of Pinocchio](https://www.gutenberg.org/ebooks/500). The reference editions reflow chapter text from the first chapter onward. They omit illustrations and front matter. Page numbers apply to these PDFs. The government files are unmodified [2020 Census apportionment tables 1, 2, 3 and A](https://www.census.gov/data/tables/2020/dec/2020-apportionment-data.html). Do not index the scripts, keys, raw downloads, reports or this directory.

## What each test proves

1. Run one ordinary lexical search for the unmodified question. Count full coverage only when every expected anchor occurs within a returned context window from the expected document. The first eight results form the baseline. A paragraph containing a short anchor still needs review for sufficiency.
2. Measure a separate scripted diagnostic with up to three short searches for names in the question, codes and aliases in the hits. Preserve the actual queries and the baseline rank. A successful diagnostic is evidence that the sources can be found. To test the model, it must choose its own follow-ups without these queries.
3. Independently locate reference passages in the stored chunks. Extend repeated phrases with surrounding words to make them unique. Preserve cell breaks. Compare the highlighted internal text to the requested span. For each PDF require the right page, a rendered page image, and bounding boxes. Independently check the words under the returned rectangles with Poppler. These are checks of known evidence. Reopen the actual citations generated by the model during the live phase.
4. For each model run start a fresh session with only the question and the same retrieval instructions. Capture public tool names, queries, source titles, elapsed time, queue time, terminal status, credit, final answer and working links. Exclude private reasoning and credentials. Distinguish time to first evidence, time to final answer and time to first visible page.
5. Judge every material fact and input to a calculation against its actual highlighted passage. Check numbers, dates, units, edition, subject and scope. Recompute the result. A reasonable interpretation with a correctly attributed quotation from each work passes even when it differs from the example. Reject confident claims unsupported by the library, unrelated citations and quotes that land on the wrong passage. Keep unsupported parts explicit.
6. Retain the first attempt and every correction. Report retrieval, answer, attribution, highlight and operational status independently. Use a separate run for degraded service and missing-evidence behavior.

## Local generation trials

Use a dedicated local inference instance. Set `KB_TRIAL_ORIGIN` to its loopback HTTP origin including port, `KB_TRIAL_MODEL` to the served model and `KB_TRIAL_TOKEN_FILE` to its local credential file. Use the embedding cache setting above to exercise both search methods. Without an encoder the planner can mark results partial.

To exercise the split indexer's reader path, set `KB_TRIAL_READER=1` for the trial. This uses a read-only fixture identity in the disposable library, fresh document visibility checks and hybrid retrieval without the optional reranking pass. Only the cached embedding model is required in this mode. The journal records which mode ran. Keep this comparison separate from both the reranked trial and live sign-in testing.

```bash
node benchmarks/grounding/trials.mjs "$fixture" "$fixture/trial-1.jsonl" A02 C01 D01 G01
python3 benchmarks/grounding/check_trials.py "$fixture" "$fixture/trial-1.jsonl" "$fixture/run-1.json.expected.json"
```

For an independent character-level cross-check install pypdfium2 in the evaluation environment and run `python3 benchmarks/grounding/check_characters.py "$fixture" "$fixture/trial-1.jsonl" "$fixture/run-1.json.expected.json"`. Keep both results. Word-based checks can include punctuation outside a quotation, or miss a one-letter word next to an opening quote. The character check uses glyph centers in the visible page frame. It tests PDF excerpts present in the journal and does not detect missing trials. Use the inventory check above for that.

Every case starts a fresh investigation. The trial compiles the actual planner entry points, calls the local model, reopens returned excerpts, renders original PDF pages and requests a final answer based on the report. It uses the indexer's per-call scheduler and validates each checkpoint without persisting it. The journal separates research and answer records and includes measured call times and available token counts. The evaluator sees the scoring key independently. The trial does not exercise Harness sessions, approval, accounting, browser controls or persistence across restarts. Use the live qualification for those checks. An answer still needs review for correctness, supporting context, exact highlighted words and complete citations.

## Compare retrieval and citation coverage

Run `python3 -B benchmarks/grounding/trace_coverage.py "$fixture/trial-1.jsonl" "$fixture/run-1.json.expected.json"` for a local comparison of all planned cases. The script reads the evaluation inventory only after generation. Each count requires all references for that question.

- `preview` looks for each reference phrase in a search or read preview with the matching title. The UI shortens text and can repeat a filename across folders. A missing preview leaves open whether the model saw more context.
- `selected` requires the matching verified internal quotation, original page number for a PDF or full fixture path for drive text, and the reference phrase. `citedLocator` additionally requires a citation handle in the final answer.
- `citedDocument` requires an internally verified quotation from each expected document with a handle in the answer. This is the broadest check.

Use these diagnostics together with the original-page tests and human review. A good answer can use a different quotation. A poor answer can cite all the right books and still confuse the episodes. Keep incomplete and failed attempts in the denominator. The [recorded reader trial](LOCAL-TRIAL.md) is an example.

## Held-out evaluation

After development use the frozen set of 50 Wikipedia tasks and 15 additional questions across new scenes, tables and a separate folder tree. Only the runner reads prompts. Keep answer keys, scoring notes and source hashes offline, excluded from retrieval and inference. Verify article versions against the frozen snapshot. Report changes in the corpus separately. For any item used to tune the system retain the original regression and draw an independently verified replacement for the final blind trial. The release target remains 50/50 on Wikipedia plus a reviewed result for each additional task.

Use the same harness, corpus, wording, scorecard and visibility when an approved hosted inference adapter is evaluated later. Keep that stage disabled during local runs. Scaling to thousands of readers also requires a separate capacity qualification with representative simultaneous readers, queue latency, sustained throughput, per-user accounting, document freshness and provider availability.
