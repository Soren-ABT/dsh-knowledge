# Local import performance

## Full Wikipedia import

The unmodified export contained 50,255 files and 1,170,749,378 bytes.
Revision `29c5b31` published 2,938,319 chunks, with zero skips or failures.
A separate inventory check found no missing, duplicate, extra or stale
sources. Every chunk had a vector with the expected encoder and dimensions.
The source manifest SHA-256 was
`d77eeb4aa73e642ff35d437cd112932195bc6ffaa6da5e4eef93345c16d4b2fc`.

The interval from base creation to the stored completion notice was
11,907.53 seconds, or **253.23 documents/min and 14,805.68 chunks/min**.
This includes setup. The benchmark client lost its final response. All
eight workers contributed during sampling, but the final device split
cannot be recovered. A later cold reopen at `1ae9923` took 43.32 seconds.
Two lexical searches returned three hits each. These checks verify coverage
and restart behavior. Retrieval comparisons use the labeled sample below.

## CUDA batch and import concurrency

Fourteen additional trials used the same 704 documents as the paired runs.
Each stored 50,304 chunks and retrieved 40 of 40 labeled answers in the top
three with 0.975 mean reciprocal rank. The table gives individual runs.
File counts above eight were experimental builds only.

| CUDA batch | Concurrent files | Last layer | Documents/min |
|---:|---:|---|---|
| 16 | 8 | Ordinary | 278.87, 273.84 |
| 16 | 16 | Ordinary | 280.62 |
| 16 | 24 | Ordinary | 281.67, 294.35 |
| 16 | 32 | Ordinary | 267.24 |
| 32 | 24 | Ordinary | 311.26, 303.66 |
| 32 | 8 | Ordinary | 319.12, 296.83 |
| 32 | 8 | Selected rows only | 313.66, 291.25 |
| 32 | 24 | Selected rows only | 315.49, 310.78 |

The 32-input trials used three tokenizer threads, explicit integer tensor
types and 512-token graph buckets. Computing only the last token's final
projection and MLP improved isolated inference from 532 to 546 passages/s
but did not consistently improve eight-file import. The last two trials
overlapped verification work on the four cores outside the CPU worker
allocation. Differences of a few percent are inconclusive. The selected
profile uses eight concurrent files, one native CUDA worker and batch 32.
Larger file queues increased memory exposure without a repeatable enough
benefit to raise the cap.

## Matched comparison with the selected settings

At `9d37f08` each run used the same 704 unmodified Wikipedia files
(21,264,660 bytes), model weights and fresh web profile settings. The only
device change was enabling Blackwell CUDA in A. Both runs used eight file
slots, five four-core CPU workers, Intel graphics and the NPU. The CUDA
batch size was 32. Import time includes reading files, parsing, chunking,
inference, storage and polling from warm submission through publication.

| Run | Seconds | Documents/min | Chunks/min | GPU.1 share |
|---|---:|---:|---:|---:|
| A, Blackwell enabled | 125.94 | 335.40 | 23,965.89 | 96.73% |
| B, Blackwell disabled | 3,597.14 | 11.74 | 839.07 | 0% |

Enabling Blackwell increased throughput **28.56×** on this sample. Each
run stored 50,304 passages and reused 69 vectors. Of the 50,235 new
embeddings in A, CUDA handled 48,590, Intel graphics 529, the NPU 715 and
the CPU 401. All eight workers made progress in 27 common polling intervals.
In B the Intel GPU handled 16,292, the NPU 22,190 and the CPU 11,753.

Both runs ranked all 40 labeled answers first. Across 256 sampled vector
queries, the leading file agreed in every case and top-ten overlap was
99.61%. Mean paired cosine was 0.999983 and the minimum was 0.999649.
The encoder tags distinguish the two device layouts. The build, common
model digest, settings digest and input manifest matched. Compare A and B
within this pair. Earlier pairs used a different profile.

### Previous matched run

Revision `b37d1c8` used the same unmodified 704 files (21,264,660 bytes)
in fresh bases on the same host. Both arms used eight file slots, five
four-core CPU workers, the Intel GPU and the Intel NPU. A also enabled
Blackwell CUDA with batches of 32. Times run from warm submission through
publication and include parsing, chunking, inference, storage and polling.

| Run | Seconds | Documents/min | Chunks/min | Blackwell texts and share | Intel GPU | NPU | CPU |
|---|---:|---:|---:|---:|---:|---:|---:|
| A, Blackwell enabled | 141.12 | 299.31 | 21,387.13 | 48,868 (97.28%) | 361 | 611 | 395 |
| B, Blackwell disabled | 3,632.89 | 11.63 | 830.81 | 0 (0%) | 17,278 | 21,393 | 11,564 |

Blackwell increased throughput **25.74×** on this sample. All eight workers
made progress together in 18 polling intervals. The scheduler lets faster
devices take more work. Forcing equal shares would make each batch wait on
slower workers. The share counts 50,235 new embeddings per run, excluding
69 reused passages. Throughput counts all 50,304 stored passages.

Both runs found 40 of 40 labeled answers in the first three results, with
mean reciprocal rank 0.975. The leading file agreed for 256 of 256 sampled
vector searches. Top-ten overlap was 99.53%. Mean paired cosine was
0.999982 and the minimum was 0.999718. This measures agreement on the
sample. Other libraries, cold starts and OCR-heavy workloads can differ.
Verification tasks overlapped on four cores outside the CPU worker budget.

The sample manifest SHA-256 was
`6e4837744579bdc188aa6b4523bdf5a0b0cd2a7b7f72d203ef9c107a8856626f`.

## Earlier matched Wikipedia comparisons

A fourth matched run at `b89fe54` checked the devices reported by the running
workers, CPU affinity, encoder identity and CUDA graph replay. All five
four-core CPU workers, the Intel GPU and NPU, and the NVIDIA RTX PRO 5000
Blackwell Laptop GPU completed real work in the same five 30-second windows.

| Run | Seconds | Documents/min | Chunks/min | Blackwell texts and share | Intel GPU | NPU | CPU |
|---|---:|---:|---:|---:|---:|---:|---:|
| A, Blackwell enabled | 165.27 | 255.57 | 18,261.98 | 48,218 (95.98%) | 681 | 877 | 459 |
| B, Blackwell disabled | 4,011.53 | 10.53 | 752.39 | 0 (0%) | 17,219 | 21,794 | 11,222 |

The paired speedup was 24.27×. Each arm published 50,304 chunks from the
same 704 files (21,264,660 bytes). Both scored 40/40 on the labeled hybrid
queries and 0.975 mean reciprocal rank. Mean paired-vector cosine was
0.999982, with a minimum of 0.999649. All 256 sampled vector queries kept
the same leading source file. Top-ten overlap was 99.22%.

The repeat at `8c73af1` used the same fixed 21,264,660-byte sample on
a 20-core CPU allocation. Blackwell, Intel GPU, NPU and all five CPU workers
advanced in the same polling interval 20 times. The following counts exclude
warm-up and labeled queries.

| Run | Seconds | Documents/min | Chunks/min | Blackwell | Intel GPU | Intel NPU | CPU |
|---|---:|---:|---:|---:|---:|---:|---:|
| A · main enabled | 157.68 | 267.88 | 19,141.49 | 48,198 (95.95%) | 652 | 931 | 454 |
| B · main disabled | 3,971.08 | 10.64 | 760.06 | 0 (0%) | 17,260 | 21,678 | 11,297 |

Both imports completed 704 documents and 50,304 chunks with zero errors.
The elapsed-time ratio was 25.18×. Both found all 40 labeled answers in the
top three and achieved 0.975 mean reciprocal rank. The 256 sampled vector
queries agreed on the first source document every time, with 99.65% top-ten
overlap. Mean cosine was 0.999982 and the minimum was 0.999649. Worker
counts measure inference texts. Reused texts account for the 69 additional
stored chunks.

The paired run at `3867678` used the same corpus and settings described
below. With Blackwell enabled it finished in 171.04 seconds at 246.97
documents/min and 17,646.79 chunks/min. Blackwell handled 47,822 of 50,235
inference texts (95.20%). With Blackwell disabled, the other seven workers
finished in 3,952.52 seconds at 10.69 documents/min and 763.62 chunks/min.
The measured speedup was 23.11×.

All 704 source hashes and 50,304 passage inputs matched. No vector was
missing. Corresponding vectors had mean cosine 0.999982 and minimum
0.999649. All 256 sampled searches returned the same first source file,
with 99.57% top-ten overlap. Both arms found the expected result in the top
three for 40 of 40 hybrid queries and scored 0.975 mean reciprocal rank.

### Hardware counters and standalone CPU queries

The enabled arm at `3611a0e` processed the same 704 documents and 50,304 chunks in 158.97 seconds. That is 265.70 documents/min and 18,985.76 chunks/min. Native CUDA on Blackwell handled 48,327 of the 50,235 inference texts (96.20%). Its validated CUDA graphs replayed 46,848 texts. All eight workers advanced in 17 of 75 polling intervals. Five longer sampling windows also recorded work on all eight workers.

The matching disabled arm finished in 4,017.12 seconds at 10.51 documents/min and 751.34 chunks/min. The Intel GPU handled 16,877 inference texts, the NPU 22,189 and the CPU workers 11,169. Blackwell handled zero. Enabling it gave a 25.27× end-to-end speedup. Both arms retrieved all 40 labeled answers in the top three with 0.975 mean reciprocal rank. All 256 sampled vector queries agreed on the first source document. Mean vector cosine was 0.999982, the minimum was 0.999649 and top-ten overlap was 99.53%.

A separate offline smoke test used the standalone Qwen3 ONNX CPU worker. Three source documents received fingerprinted 1,024-dimensional vectors. All three vector-only questions returned their expected first document. The service released both children on shutdown.

### Earlier measurements

The paired A and B runs used fresh, isolated Harness profiles, the same built
plugin, the same 704 Markdown files and an empty destination base. A separate
96-section document warmed the workers before the timer. Measurements start
at directory submission and end at completed import, including parsing,
chunking, embedding, checkpoint writes and publication. Polling adds up to
roughly half a second plus request time. No interactive model ran during
the comparison. The input and SQLite files were on local storage. This is
a warm isolated test, not a capacity guarantee.

| Run | Seconds | Documents/min | Chunks/min | GPU.1 share of texts |
|---|---:|---:|---:|---:|
| A · main enabled | 220.50 | 191.56 | 13,688.11 | 94.90% |
| B · main disabled | 3,984.75 | 10.60 | 757.45 | 0.00% |
| A · integration check | 172.44 | 244.95 | 17,502.81 | 95.48% |

Every row above finished with 704 documents, 50,304 chunks, 50,304
non-null 4,096-byte vectors and zero job errors. The ratios use completed
worker texts after subtracting warm-up. They measure inference work rather
than GPU utilization. Reused inputs can make this denominator smaller than
the stored chunk count.

| Run | NVIDIA GPU.1 | Intel GPU.0 | Intel NPU | CPU total | Windows with progress on every worker |
|---|---:|---:|---:|---:|---:|
| A · main enabled | 47,672 | 861 | 1,086 | 616 | 37/104 |
| B · main disabled | 0 | 16,664 | 22,376 | 11,195 | 0/1966 |
| A · integration check | 47,965 | 725 | 996 | 549 | 33/81 |

Each window is about two seconds. The five CPU workers each have four
threads and their own affinity set. The normal A configuration uses one
CUDA worker. The other seven workers run OpenVINO. Device counters reflect
completed work across a window. They cannot establish simultaneous kernel
execution at every instant. The main lane is deliberately absent in B.

A and B were timed on the same build at `776a9d1`. A was 18.07 times as
fast as B. NVIDIA activity averaged about 45% and peaked at 88% in one-second
samples during A, with a peak allocation of 2,594 MiB. B submitted no work to
the NVIDIA device. Longer CPU batches in B span several sampling windows.
All five CPU workers advanced over the run.

Across A and B, file name, chunk index and SHA-256 of the embedding input
agreed for all 50,304 rows. Every vector had finite values and norm within
0.002 of one. Cosine between corresponding vectors averaged 0.999983 with
minimum 0.999529. For 256 fixed B vectors sampled without replacement
(NumPy seed 704), exact dot-product search excluding the query row agreed
on the top source file in 256/256 cases. The top neighbor was identical
in 254/256 cases and average top-ten overlap was 99.49%.


The integration check is a fresh A run at `bb36b52` with the optional
fused CUDA projections enabled. It took 21.8% less wall time than the paired
A run. NVIDIA activity peaked at 95% with 3,040 MiB allocated. Against the
same B snapshot, all 50,304 inputs matched, mean cosine was 0.999983 and
minimum cosine was 0.999649. The same queries agreed on 256/256 leading
files, 254/256 top neighbors and 99.57% of top-ten neighbors. B has no
CUDA worker. It was not rerun for this later build.

These are vector stability checks. The separate labeled retrieval benchmark
uses 40 questions, including multi-query, evidence chains and prompt injection.
It passed 40/40 with the original thresholds. The Wikipedia corpus is not a
labeled relevance set.

### File selection at the configured ceiling

A disposable Linux tmpfs held 60,001 one-byte Markdown files. Flat discovery
selected 60,000 files and reported a partial result in 0.18 seconds. The flat
and tree quota estimates counted those same 60,000 bytes in 3.20 and 2.58
seconds. The tree estimate included the root directory. The job was canceled
after discovery and its base was removed. These timings measure enumeration
and file metadata. They exclude parsing and embedding.

## Reproduce the comparison

- The machine was an Intel Core Ultra 9 285HX with 24 cores, an Intel iGPU
  and NPU and an NVIDIA RTX PRO 5000 Blackwell Laptop GPU with 24 GiB VRAM.
  The CUDA environment used PyTorch 2.11 and Transformers 4.57.6.
- The input was 21,264,660 bytes from the local Wikipedia export sample. The first 14 sample files were split at article headings
  followed by a blank line and a source link. The resulting UTF-8 files
  were named `wiki-0001.md` through `wiki-0704.md` without rewriting
  their contents. The manifest SHA-256 was
  `6e4837744579bdc188aa6b4523bdf5a0b0cd2a7b7f72d203ef9c107a8856626f`.
- Both arms used Qwen3-Embedding-0.6B, normalized 1,024-dimensional FP32
  output and the same 512-token model limit. The test profile reported
  `smartChunk: true`, `chunkSize: 1024`, `chunkOverlap: 200`,
  `chunkTokenLimit: 0`, `embeddingBatchSize: 32` and `importConcurrency: 8`.
  Set these explicitly to reproduce the profile. The packaged installation
  template specifies 800 and 100 for size and overlap. No chunk setting
  changed between arms.
- Use [local worker configuration](local-embeddings.md) with auto lanes, a
  four-core reserve and five four-thread CPU workers. For A, enable
  `localEmbeddingMainGpu` and provide the offline native CUDA interpreter
  and model paths, batch 32 and one worker. Use batch 16 for the earlier
  comparisons. For B, disable that option
  and omit the CUDA environment variables. The current comparison requires
  the fused CUDA path in A. Leave `DSH_KNOWLEDGE_CUDA_FUSED` unset or set it
  to `1`. The historical unfused timings above used a different driver and
  are outside this procedure. Keep the same Intel model and leave all other
  settings unchanged.
- Use a fresh empty disposable `DSH_HOME` under the operating system
  temporary directory for each run. Build once. Before starting each server,
  run `export DSH_KNOWLEDGE_BENCHMARK_NONCE=$(openssl rand -hex 32)` in a
  private shell. Launch the isolated server and its benchmark client from
  that shell. Use a fresh value for B. The client verifies the server and
  database path, device and inode before creating any base. Start one isolated server
  at a time on `127.0.0.1:3098` with the default database location inside
  that home. Use a single installed profile and run the script from its
  installed plugin directory. The benchmark client creates and removes its own named bases.
  The operator controls the server lifecycle. Never aim the client at a
  production instance.

Create a private output directory and supply absolute paths. Snapshots
contain the source text and vectors. Restrict access to the operator and
remove them after comparison. Save A, stop its server and start the
main-disabled server before running B. Python with NumPy is required for
the last step.

```sh
umask 077
node scripts/benchmark-hardware.mjs manifest "$CORPUS"
DSH_HOME="$HOME_A" node scripts/benchmark-hardware.mjs A "$CORPUS" "$OUT/A.sqlite" > "$OUT/A.json"
# After switching to the B profile
DSH_HOME="$HOME_B" node scripts/benchmark-hardware.mjs B "$CORPUS" "$OUT/B.sqlite" > "$OUT/B.json"
for arm in A B; do
  id=$(node -p "require(process.argv[1]).baseId" "$OUT/$arm.json")
  key=$(node -p "require(process.argv[1]).embeddingModel" "$OUT/$arm.json")
  node scripts/verify-corpus.mjs "$CORPUS" "$id" "$OUT/$arm.sqlite" 1024 "$key" || exit 1
done
python3 scripts/compare-hardware.py "$OUT/A.json" "$OUT/A.sqlite" "$OUT/B.json" "$OUT/B.sqlite"
```

Each arm requires all five four-thread OpenVINO CPU workers, the Intel GPU
and the NPU. A also requires a calibrated native CUDA worker on GPU.1.
The client runs 40 labeled hybrid queries against 24 separate documents
before timing. Each labeled query must return vector candidates. The driver rejects device changes and checks that every worker
advanced. The script records hashes of the built runtime, shared effective
settings, shared weights, tokenizer artifacts, labeled documents and questions. Each worker reports runtime versions and its actual CPU affinity. The current gate also requires the physical model and architecture of each Intel device to match across arms. Earlier runs predate that attestation. The comparator requires these
hashes to agree and checks both manifests, search text, source hashes,
stored model generations, finite unit vectors, cosine similarity, neighborhood
agreement and hybrid rankings. See [the corpus verifier](USAGE.md#98-verify-corpus-completeness)
for additional source-tree checks.

## What changed the result

- The [older GitHub measurements](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/d5c708dc9a1227c7eeb791e7dccf91953fb858d4/docs/embedding-performance.md)
  reported 169.30 and 192.23 passages/s for one and two CUDA workers on
  short repeated passages. They exclude parsing and publication. On this
  build a 768-passage sample peaked near 365 passages/s with packed causal
  attention at batch 16. Neither microbenchmark is a documents/minute rate.
- A later 768-passage comparison measured about 352 passages/s with replay,
  399 with native RMS normalization, and 511–514 with fused projection,
  normalization and rotation. A second custom kernel for the feed-forward
  layer made little additional difference, so it was left out. A separate
  67-vector check across new, reversed, repeated and long batches measured
  minimum cosine 0.999995 against eager packed inference.
- In earlier full runs, one CUDA worker with graph replay took 211.63 s.
  Disabling replay took 262.92 s. Two workers took 210.80 s and raised peak
  VRAM from 2,528 to 4,725 MiB. That small timing difference did not justify a
  second model by default. Reserving shorter passages for the other workers
  while CUDA was active took 227.28 s. The default keeps arrival order with
  CUDA and groups similar lengths on padded lanes when CUDA is absent.
- Short NPU requests use a 128-token graph when a full-length companion
  is available. The worker checks exact token counts and returns longer
  passages intact. A single resident shape avoids a driver fault encountered
  with simultaneous NPU graphs. A standalone NPU keeps the full model limit.
- A 64-document SQLite-only workload with 512 synthetic 1,024-D vectors and
  32 concurrent writers went from 256 checkpoint commits to 8. Elapsed time
  was 631 ms before and 318 ms after batching. Generated WAL bytes fell
  from 40,565,552 to 20,727,752 with auto-checkpoint disabled for measurement.
  These are logical journal bytes, not physical device writes.

### Publication and retrieval on a populated base

SQLite originally chose the base index for a publication check, scanning
every stored passage for a new document. A covering index on document and
base ID avoids that scan. On a copy of the 50,304-chunk database, 32 absent
document lookups took 2,046 ms before and 0.03 ms after the change. Five
counts across 500 authorized document IDs took 222 ms before and 6.8 ms
after. These figures are medians of three warm runs.

An additional cache test searched five fixed vectors, repeated the first
query, then added five documents of 64 vectors each. The initial top-ten
IDs agreed across the compared builds and both cache modes. With a warm
full-vector cache the writes took 3,079 ms before the index and cache changes
and 75 ms afterward. Forcing the compact mode on this small corpus also
exposed a stale-cache bug. The updated implementation immediately retrieved
the newly added document. These storage checks ran on the reserved CPU
cores during the hardware comparison and are separate from import rates.

### Reading worker replies

In a CPU-only comparison on 16,384 real passage vectors, two decoders read
the same binary worker replies six times in alternating order. The median
for decoding and checking the vectors fell from 2,058 ms to 215 ms when the
decoder checked finite values as it copied each float. Both produced the
same output bytes. The timings cover this step alone. End-to-end import
rates include parsing, inference and storage.

A second CPU test read 16,384 stored passage vectors per round from a
4,096-vector SQLite sample. Copying the floats by index brought median CPU
time from 1,825 ms to 111 ms across six alternating rounds. The decoded
vectors were byte-identical. This helps checkpoint recovery and stored-vector
reuse.

### Full export metadata

A separate storage test copied 50,255 Markdown files (1,170,749,378 input
bytes) into a fresh SQLite database. It compared two ordered scans per
method, each method in its own Node process with explicit garbage collection
between scans. Both returned identical counts and an identical SHA-256 of
the ordered IDs, names, paths and character counts.

| Method | First scan | Second scan | Peak process RSS |
|---|---:|---:|---:|
| Whole documents | 3.90 s | 3.84 s | 2,933 MiB |
| Metadata only | 2.41 s | 0.22 s | 265 MiB |

The lightweight scan reduced peak resident memory by about 91%. This test
measures metadata access only. The full import and sample comparisons
above were separate runs.

## Scanned PDFs and mixed work

A raster-only PDF fixture has a known sentence at a known position on each
page. OvisOCR3 recognized all 24 reference sentences after normalizing case,
spacing and punctuation. The first warm benchmark took 9.16 s, or 157.1
pages/min. A three-page first load took 204.35 s with compilation and 44.69 s
with the compiled cache present. Installing the model is outside these times.
Page complexity, languages and available VRAM affect other documents.

The mixed test combined 24 scanned pages with 24 Wikipedia files. With
exclusive GPU ownership it took 75.05 s. Three fresh runs sharing the card
between warm OCR and one fused CUDA worker took 23.53, 14.38 and 20.16 s
for 25 documents and 1,408 vectors. The median was 20.16 s. Two immediate
reimports reused vectors and were excluded. During one 6.12 s interval in
the last run, the counters advanced by 1,097 CUDA, 16 iGPU, 34 NPU and 20
CPU texts with OCR active. Peak NVIDIA allocation was 21,129 MiB that run.

A separate repeat recognized all 24 pages in 10.173 s (141.55 pages/min)
and completed the mixed workload in 14.59 s at a peak of 21,141 MiB.
During the mixed run, the 6.09 s and 12.12 s polls both showed active OCR.
Between them, GPU.1 completed 192 texts, the Intel GPU 19, the NPU 11
and CPU workers 10. These counters establish progress during shared work.
They do not measure instantaneous utilization.

A clean installation of the managed OCR runtime took 1,584.65 s. With
network access disabled, cold recognition of one test page took 185.76 s
and returned the expected sentence. Removal of the isolated installation
succeeded. The Python runtime logged a compilation statistics callback
error and a semaphore cleanup warning after the inference server stopped.

### Cold OCR after pause

This test paused a batch containing a 32-page scan and 36 Wikipedia files.
Times include starting the import, pausing, observing idle behavior,
restarting inference and finishing publication. The pause was triggered by
an active OCR worker, so the stop point varied between three and five files.

| Bulk embedding during cold OCR startup | Time to finish the entire job |
|---|---:|
| Five CPU workers, iGPU and NPU | 182.92 s |
| One CPU worker, iGPU and NPU | 158.76 s |
| NPU first, iGPU for overflow, CPU available to search | 105.05 s |

The last policy is bounded to 90 s of cold startup and requires both Intel
accelerators. Once loaded, OCR can share GPU.1 with CUDA as described in
[the scheduler guide](SCHEDULER.md). This trial is separate from the
Wikipedia-only measurements, which never call the OCR scheduler.

In the 105.05 s run, the GPU went from 21,129 MiB to 112 MiB and 0% activity.
Pause returned in 0.39 s. The subsequent idle check found no inference
children, zero host CPU ticks over three seconds and an unchanged cursor.
New processing returned HTTP 409 and lexical search remained usable.
The same job resumed and stored 2,874 vectors for 37 documents. All 32
reference sentences were present. An independent 25-root reindex stopped at
seven and resumed through 25. Chromium kept the match aligned to the scanned
page during scrolling, resizing and return navigation.

## Diversity ranking

When MMR is enabled, `d328869` keeps the highest similarity seen for each
remaining candidate. Each new selection requires one new comparison per
candidate. The previous loop also repeated all earlier comparisons.

A single-core Node 24.22.3 test with 96 candidates, 1,024 dimensions,
36 selections and a relevance weight of 0.5 took a median 1.15 ms,
down from 18.76 ms. The test alternated which version ran first and kept
21 timed pairs after four warm-ups. A second check compared all returned
IDs and scores on 500 seeded cases, including missing vectors, ties and
mixed encoder identities. All agreed. These timings cover the MMR step
only. The default profile leaves it off.

## Earlier search measurements

Earlier CPU tests on a different library measured 1.3–1.5 s for warm hybrid
search with a 12-candidate reranker and about 0.13 s for a small base.
`rerankCandidates` defaults to 0. Treat those observations as historical
and measure actual queries before tuning rerank limits. File-level SMB
verification costs more than folder checks. Keep it enabled when required
by the source permissions.
