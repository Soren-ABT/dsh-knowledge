# Local embeddings on CUDA, Intel GPU, NPU and CPU

Choose `embeddingProvider: local`, `localEmbeddingDevice: auto` and
`localEmbeddingLanes: auto` for cooperative scheduling. The OpenVINO pool
needs a trusted Python interpreter and a Qwen3-Embedding-0.6B IR with its
tokenizer. Single-device settings `igpu`, `npu` and `cpu` exclude the discrete
GPU. The explicit `cpu` setting uses the Node ONNX worker.

The automatic CPU budget leaves four logical cores for other work by default.
Set `localEmbeddingCpuReserve` to a number from 0 to 64 to change it. The
Node workers share the remaining capacity equally across bulk embedding,
query embedding and reranking. Each process uses at least one thread. With 24
available cores and a reserve of four, each pool uses six threads. Changed
limits apply on the next request. This limits pool sizes. For strict isolation
across services, constrain the service with your operating system's CPU controls.

To override automatic sizing, set `DSH_KNOWLEDGE_ONNX_THREADS` before
starting the service. Values from 1 through 256 set the number of threads
used within each pool. Zero explicitly selects the
[ONNX Runtime default](https://onnxruntime.ai/docs/performance/tune-performance/threading.html).
Compare indexing throughput and interactive search latency under the same
load. The setting leaves GPU and OpenVINO lane scheduling unchanged.

## Binding models to workers

The service binds the accelerator pool to its configured default Qwen3 model,
weights and tokenizer. Changing the CPU budget or free-memory threshold reopens workers without invalidating stored vectors. Local requests with a
different model or device configuration use the Node ONNX path. Saving new
global worker settings reopens the pool. Changing the launch environment
requires a new process. After changing weights or tokenization, use a full
reindex and confirm vector coverage before replacing a working base.

Restarted and previously parked workers must qualify before taking new
passages. Calibration compares outputs with a CPU reference when available.
CUDA and alternate weights require this comparison. A same-weight Intel GPU
can run without a reference and then reports `calibrated: false`. A single-text import still counts as bulk work.
Queries retain priority while interactive work is using the machine.

## Native NVIDIA inference

Set these variables on the process that starts the **isolated** profile.
Use absolute paths to an operator-managed Python environment with PyTorch,
Transformers, NumPy and CUDA support, and to the local Qwen3-Embedding-0.6B
safetensors directory with tokenizer files.

```sh
export DSH_KNOWLEDGE_CUDA_PYTHON=/opt/knowledge/venv/bin/python
export DSH_KNOWLEDGE_CUDA_MODEL_DIR=/opt/knowledge/models/Qwen3-Embedding-0.6B
export DSH_KNOWLEDGE_CUDA_BATCH=32
export DSH_KNOWLEDGE_CUDA_WORKERS=1
```

The server accepts neither interpreter nor model paths from retrieval calls.
Keep `localEmbeddingMainGpu: true` to admit the card. GPU.1 denotes the
discrete worker and CUDA uses the first visible NVIDIA device. The primary
worker tries native inference when configured, then the OpenVINO IR, then
a sibling `<modelDir>-int8` or `model-int8` export if present. Alternate
weights must reach 0.99 cosine against a CPU reference before serving texts.
Before compilation, the OpenVINO fallback verifies the NVIDIA adapter against the visible CUDA device by UUID or PCI address. An unknown or mismatched identity leaves that lane unavailable.

The native worker loads local safetensors, uses FP16 weights and last-token
pooling, and normalizes 1,024-dimensional vectors in FP32. With compatible
PyTorch and Transformers it packs variable-length passages together with
separate causal attention and position IDs. It compares a mixed batch against
the padded reference before processing documents. If the API or isolation
check fails, it uses right-padded SDPA.

On the exact 28-layer Qwen3-Embedding-0.6B layout, a compatible Triton
installation can combine the query, key and value projections. A CUDA kernel
normalizes and rotates each query and key head independently. It uses
the original FP16 weights, FP32 norm reduction and the same attention
boundaries. The original Transformers path stays available. If Triton is
missing, the shape checks fail, a probe disagrees with isolated attention,
or a fused request fails, the worker uses the standard model path. Set
`DSH_KNOWLEDGE_CUDA_FUSED=0` to test without this optimization.

For an offline diagnostic, build the package, set the native interpreter
and model variables above and run this command on an idle test GPU. It
requires working fusion and graph replay. It compares 131 vectors by default with eager
packed inference, including reversed and repeated sequences and long inputs.

```sh
DSH_KNOWLEDGE_ALLOW_MAIN_GPU=1 python3 scripts/smoke-cuda-embedding.py
```

Each native worker caps the tokenizer pool at three threads. With 32 inputs
and fewer than 8,192 real tokens, it can replay CUDA graphs. A separate dummy
sequence rounds the total to the next multiple of 512. It never contributes
a row to the result. If you explicitly set `DSH_KNOWLEDGE_CUDA_BATCH=16`,
replay uses 16 inputs, fewer than 4,096 tokens and multiples of 256 instead.
Other batch lengths use ordinary inference. Each of at most
16 shapes is checked against an ordinary packed pass on first use. A capture
failure disables replay for that worker. For a comparison run, set
`DSH_KNOWLEDGE_CUDA_GRAPHS=0` before starting the isolated profile.

The native batch setting accepts 1 to 64 texts and the worker setting accepts
1 to 3 processes. Extra replicas require additional free VRAM. The default
reserve is 2,048 MiB. A zero reserve disables probing and sharing during OCR.
Cold OCR startup and local interactive requests can preempt CUDA work.
Interrupted passages return to the queue. A single native worker may share a
warm Ovis engine, with up to eight texts per batch and a fresh memory check.
The primary worker can start in this reduced mode with 2,560 MiB above the
reserve. The normal startup allowance per replica is 3,072 MiB for batches
up to 16, 3,584 MiB through 32 and 4,608 MiB through 64.

With 24 available cores, `localEmbeddingCpuReserve: 4`,
`localEmbeddingCpuThreads: 4` and `localEmbeddingCpuInstances: 5` allocate
20 inference threads. On Linux the five CPU processes get separate CPU sets
within the host's affinity mask. The Intel GPU takes up to eight texts. The
NPU takes single texts. In a mixed pool with CPU or iGPU it uses a static
1 × 128 graph. The tokenizer returns longer inputs to a full-length worker
without clipping them. A standalone NPU uses 1 × 512. If all CPU and iGPU
companions fail, the NPU rebuilds at 512. The pool never needs two NPU
graphs resident at once. The common model limit remains 512 tokens.

## Bundled components

`scripts/npu-driver/debs/` ships the pinned Intel NPU userspace packages
(`intel-driver-compiler-npu`, `intel-level-zero-npu`, `intel-fw-npu` 1.39.1,
Ubuntu 26.04). Run `bash scripts/npu-driver/install.sh --verify` without
privileges to check the exact package set and SHA-256 hashes. From a trusted
checkout, review the installer and provision distribution dependencies
(including `libtbb12`) before using `sudo /bin/bash scripts/npu-driver/install.sh`.
The installer rechecks private copies, passes only those packages to dpkg,
and propagates failure. It never runs a system-wide package repair.

`scripts/setup-local-embeddings.sh` creates the managed runtime and model:

```
<DSH_HOME>/storages/knowledge-igpu/venv/bin/python
<DSH_HOME>/storages/knowledge-igpu/model/openvino_model.xml
```

Pass `--npu-driver` to install the driver in the same run. When the model is missing, setup downloads about 1.2 GB of immutable model and tokenizer files. To use your own OpenVINO export, point `ovModelDir` at its directory with `openvino_model.xml`, `openvino_model.bin` and the tokenizer files.

The plugin auto-discovers the managed paths. If the model is missing while an
accelerated device is requested, the service logs a warning and keeps the CPU
`embed-process` path instead of failing requests.

## Worker protocol and diagnostics

The bundled workers take JSON lines. A request with
`{"id":1,"texts":["example"],"format":"f32le"}` returns `id`, `dims`,
`device` and `vectorsF32` containing base64 row-major little-endian FP32.
Clients omitting `format` receive nested JSON arrays in `vectors`.

An administrator can inspect `GET /knowledge/embeddings/status`. Check every
lane's `backend`, `qualified`, `calibrated`, `cosine`, `pending` and
`completed` fields. Sum completion deltas across all CUDA replicas for GPU.1
share. A blocked lane reports `blockedReason`. The main GPU's operator control
only parks that lane. Use **Pause** in the pipeline header to release the
whole inference pool.

### Moving local accelerator models

The encoder fingerprint covers the role, filename and contents of each eligible model and tokenizer artifact. Only layouts with a main lane include CUDA weights and alternative INT8 directories. Putting that lane on standby leaves its fingerprint intact. If an older pool included unused accelerators in its fingerprint, check vector coverage after upgrading. Rebuild any mismatched vectors with the intended layout. The plugin cannot infer which device produced an older vector from that tag alone. Moving identical artifacts leaves vectors searchable without inference. The runtime separately checks the open files for changes while it is serving work.

For a database created by an older integration build, start this version once with the original model paths before moving them. It verifies the old fingerprint and updates matching vector labels in resumable batches. Other model generations remain untouched. If an old model directory was already moved, restore its original layout for this one-time upgrade or rebuild the affected base. The plugin cannot verify an unknown legacy fingerprint from its model name alone.

## Restore the same embedding generation

The managed Linux setup pins its Python runtime dependencies and downloads an already exported [OpenVINO model](https://huggingface.co/OpenVINO/Qwen3-Embedding-0.6B-fp16-ov/tree/1a1f1664caac487257b9dc7226cf01e6dae3fbb0) and [Qwen tokenizer](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B/tree/97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3). These six files match the measured primary model byte for byte. The download is staged and each file is checked against `scripts/embedding-generation.json` before publication. The runtime dependency list in `scripts/embedding-runtime-requirements.txt` records the tested Linux x86-64 environment. Sites using a different Python or OS must check wheel availability and run their hardware acceptance tests.

Keep the exact model directory with the database backup. If a weight file is a symlink, back up the file it points to as well. Keep any separate static NPU, short INT8 and native CUDA directories used by the profile. Preserve each directory's filenames, tokenizer and provenance records. A custom export can have a different fingerprint even when it uses the same model name. Restore that export from its own backup.

To check a managed generation offline, run `python3 scripts/restore-embedding-model.py verify /path/to/model`. To install from a verified local copy, set the intended `DSH_HOME` and run `bash scripts/setup-local-embeddings.sh --artifact-dir /path/to/backup/model`. Use `PIP_NO_INDEX=1` and `PIP_FIND_LINKS=/path/to/wheelhouse` when installing the runtime on an offline host. An existing usable custom model is preserved during ordinary setup. Explicit restoration retains the previous model in a neighboring backup directory when it replaces one. After restoring, check the encoder identity and perform a known-answer search in the isolated profile before switching traffic.
