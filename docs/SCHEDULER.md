# How Knowledge schedules local work

Choose the [local embedding configuration](local-embeddings.md) and check
the worker counters in the pipeline panel. The service creates one pool per
plugin instance. Jobs share it across bases. Set the Python interpreter (`ovPython`)
in the trusted host profile and restart that profile to change it. Save
compatible model directory and lane layout changes when indexing is idle.
They take effect on save or on resume if processing is paused. A change
that would invalidate published vectors requires a separate rebuild.

## Who takes the next passage

The queue holds individual passages. Every worker takes another batch when it
finishes. Each passage keeps its original request and result index. This lets
a slow device finish its current work while faster devices take new requests.
The service keeps up to four batches and 128 outstanding passages per document.
Each directory import and background reindex captures the selected base's
document limit when it starts. Files in nested folders and standalone files
share that job's slots. A folder waiting for children holds no slot. Ordinary
file uploads use a separate queue of five per base.

| Device | Work assigned | Limits |
|---|---|---|
| NVIDIA GPU.1 | Native CUDA when configured, otherwise OpenVINO | First chance at queries and bulk work after idle. The default CUDA batch is 32. |
| Intel GPU.0 | OpenVINO dynamic shapes | Up to eight passages. |
| Intel NPU | Single passages, with query priority over the CPU and iGPU | With a CPU or iGPU companion, only passages that fit 128 tokens. Longer inputs return intact to a full-length worker. A standalone NPU uses 512. |
| CPU | OpenVINO workers on disjoint Linux CPU sets | Up to eight passages, or one with an admitted native CUDA worker to reduce tail latency. |

An idle, qualified main GPU takes queries before bulk work. The pool caches
free-memory checks for five seconds. When up to eight passages arrive after
the queue empties, other workers give the GPU up to 50 ms to renew an expired
check. They can take work as soon as the check fails or the GPU becomes busy.
Larger queues keep moving during the check. A parked or unqualified GPU gets
no preference. Explicit device settings still determine which workers run.

On the 24-core test machine, five four-thread CPU workers leave four cores
outside the CPU embedding sets. The operating system also schedules parsing,
tokenization, driver work, OCR and the server. This is a thread budget for CPU
inference, not a system-wide CPU limit.

When no native CUDA worker is active, the scheduler groups similarly sized
passages in a bounded window. This reduces padding for the Intel and CPU
workers. With native CUDA active, the queue stays in arrival order. The CUDA
worker packs independent passages into one attention call and can replay
validated shapes. Grouping short items for the smaller workers made the
whole import slower on the measured host.

## Quality and recovery

All workers use the same embedding contract, with a 512-token limit,
last-token pooling and 1,024-dimensional normalized output. Setup and the
OpenVINO worker check that the model returns 1,024 values per token before
compiling it. The CPU ONNX cache requires the selected q8 weights in
`onnx/model_quantized.onnx`, `config.json`, `tokenizer.json` and
`tokenizer_config.json`. Use **Download** to repair missing or empty files.
Alternate weights
require CPU calibration at cosine 0.99 or better. Packed CUDA inference checks
passage isolation against the padded model. Short NPU routing uses actual token
counts. The 128-token graph never shortens an input. If all CPU and iGPU
companions fail, it releases its graph before rebuilding at 512 tokens. This
also avoids a driver failure seen with two resident NPU graphs on the test host.

The service checkpoints completed batches independently. SQLite groups
concurrent saves into bounded transactions with per-item savepoints. Identical
model inputs can reuse an existing vector. The job publishes a document only
once its generation is ready. A failed lane gets disabled and its outstanding
passages may be reassigned once. Preemption does not consume that retry.

## GPU ownership

If the main GPU is the only available worker and a local model, OCR or an
operator has reserved it, new and requeued query embeddings fail promptly.
Auto and hybrid search can still return word matches. Vector-only search
may return no hits. Bulk work waits for the GPU to become available again.

A cold OvisOCR3 engine takes priority while it builds its model and cache.
On a system with native CUDA, a qualified iGPU and a qualified NPU, the
NPU handles bulk work during startup. The iGPU drains full-length overflow
when the NPU has no more eligible inputs. Keeping CPU inference out of this
phase reduces contention while the OCR process loads its model. Search
queries can use CPU workers. When interactive generation or search has reserved CPU capacity, a single CPU lane may initialize to serve a waiting query. The bulk restriction ends as soon as
OCR is resident or finishes, or after 90 seconds, whichever comes first.
The panel shows the CPU and iGPU as reserved for queries while each hold
applies. A missing or failed Intel accelerator restores normal bulk scheduling.
An incomplete worker report, a failed cold scan or an unconfirmed shutdown
keeps CUDA embedding parked until the engine confirms residency or exits.
After a verified OCR load, one native CUDA embedding worker may share the
NVIDIA card with OvisOCR3. Keep a positive free-memory reserve for admission.
With the default policy, shared batches contain at most eight passages.

On a dedicated indexer, set `DSH_KNOWLEDGE_OCR_GPU_MODE=alternate` in the
index service environment to keep both models resident and take turns. A
warm scan stops new GPU batches and waits for the current one to finish.
Between documents, the same CUDA worker resumes. It can take up to 32
passages when at least 3,584 MiB are free beyond the reserve. CPU lanes can
still process jobs. Cold OCR startup retains priority and can evict the CUDA
worker. This mode requires one native CUDA worker and a positive reserve.

`DSH_KNOWLEDGE_OCR_IDLE_MS` controls the OCR worker's idle timeout in
milliseconds. The default is 30000. Set 0 to keep the worker loaded until
an explicit release, shutdown, change of model owner or failure. Invalid
values fall back to 30000. Unverified allocations retain a cleanup timer.
Use a finite timeout on replicated or unprobed GPU configurations because
those workers cannot resume while the OCR model holds the device. Apply
environment changes by restarting the index service. The separate
`localWorkerIdleTimeoutMs` does not control the multi-lane CUDA pool.

With a finite timeout, a service can release its own idle OvisOCR3 model
early if a free-memory check shows that CUDA cannot take queued bulk work.
The scheduler allows five seconds after the last scan for another document
to arrive. Active or queued scans on any mount prevent early release, as do
a GPU pause, a failed memory check or a query alone. Other workers can keep
indexing during that interval. CUDA retries after confirmed OCR shutdown
and a fresh memory check. The configured reserve still applies.

OvisOCR3 performs page recognition. Tesseract supplies optional view-time
word boxes for scans.

The embedding scheduler parks CPU bulk work for local reranking and yields
CPU and NVIDIA bulk inference to local interactive generation. Repeated model requests from one agent release together at its idle event. The query deadline includes cold startup and calibration. A remote model
request leaves these workers running. The operator's GPU switch is independent
of these holds. Global pause stops the inference workers, retains job cursors
and keeps lexical retrieval available. Resume retries interrupted local steps
with newly qualified workers.

## Verification

Use the [performance procedure](performance.md) on a disposable profile.
Measure a complete import using changes in per-worker completed counts.
GPU utilization is a short sample that includes OCR and other applications.
It cannot distinguish which worker produced a stored embedding.
