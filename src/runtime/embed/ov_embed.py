"""OpenVINO embedding worker for Qwen3-Embedding.

Reads one JSON request per line: {"id": 1, "texts": ["..."]}
Writes one JSON response per line:
    {"id": 1, "vectors": [[...]], "dims": 1024, "device": "NPU"}

Device selection:
  - "auto" (default): interactive single-text requests (search queries) use the
    NPU; batches (document indexing) use the Intel iGPU. Each falls back to the
    next available backend: NPU, Intel iGPU (GPU.0), CPU.
  - "npu", "igpu", "cpu": force that backend.
  - "main" / "gpu1" / "gpu.1": the discrete NVIDIA GPU (GPU.1). This is only
    allowed when DSH_KNOWLEDGE_ALLOW_MAIN_GPU=1, because the accelerator pool
    owns that worker as a separate process and must not disturb interactive
    models when the lane is paused. Explicit npu/igpu/cpu never select GPU.1.

The NPU plugin only compiles static shapes. A mixed pool can assign it
one 128-token row and route larger passages, unmodified, to a full-width
worker. A standalone NPU always uses the 512-token shape. The iGPU and CPU graphs keep dynamic batching. CPU workers read
INFERENCE_NUM_THREADS from the environment so a pool can size one process per
4 threads instead of letting every process oversubscribe every core.

This worker talks to OpenVINO directly; it does not import PyTorch or optimum.
The runtime needs openvino, transformers and numpy.
"""
import base64
import json
import os
import sys

# Pin before importing libraries which may create thread pools. taskset is
# optional on Linux, and containers can impose a narrower allowed CPU set.
affinity = os.environ.get('DSH_KNOWLEDGE_CPU_AFFINITY')
if affinity and len(sys.argv) > 2 and sys.argv[2].lower() == 'cpu' and hasattr(os, 'sched_setaffinity'):
    requested = set()
    for item in affinity.split(','):
        begin, sep, end = item.partition('-')
        start = int(begin)
        stop = int(end) if sep else start
        if start < 0 or stop < start or stop > 65535:
            raise ValueError('Invalid CPU affinity')
        requested.update(range(start, stop + 1))
    if not requested or not requested.issubset(os.sched_getaffinity(0)):
        raise ValueError('Requested embedding cores are unavailable')
    os.sched_setaffinity(0, requested)
    if os.sched_getaffinity(0) != requested:
        raise RuntimeError('Could not reserve the configured CPU cores')

import numpy as np
import openvino as ov
from transformers import AutoTokenizer
from ov_adapter import EMBEDDING_WIDTH, validate_embedding_output, verified_integrated, verified_main

MODEL_DIR = sys.argv[1]
REQUESTED = (sys.argv[2] if len(sys.argv) > 2 else 'auto').strip().lower()
MAX_LENGTH = 512
MAIN_GPU_ENV = 'DSH_KNOWLEDGE_ALLOW_MAIN_GPU'
try:
    CPU_THREADS = int(os.environ.get('INFERENCE_NUM_THREADS', '0') or '0')
except ValueError:
    CPU_THREADS = 0

# The pool sets this only for a dedicated mixed-mode NPU worker.
NPU_LENGTH = 128 if REQUESTED == 'npu' and os.environ.get('DSH_KNOWLEDGE_SHORT_NPU') == '1' else MAX_LENGTH


class NeedsFullLength(Exception):
    pass


core = ov.Core()
tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR, padding_side="right", local_files_only=True, trust_remote_code=False)


def main_gpu_allowed() -> bool:
    return os.environ.get(MAIN_GPU_ENV, '').strip() == '1'


def usable(device: str) -> bool:
    if device not in core.available_devices:
        return False
    if device == 'GPU.0' and not verified_integrated(core, device):
        return False
    if device == 'GPU.1' and (not main_gpu_allowed() or not verified_main(core, device)):
        return False
    return True


class Backend:
    def __init__(self, device: str):
        self.device = device
        model = core.read_model(MODEL_DIR + '/openvino_model.xml')
        validate_embedding_output(model)
        if device == 'NPU':
            model.reshape({'input_ids': [1, NPU_LENGTH], 'attention_mask': [1, NPU_LENGTH]})
        config = {'INFERENCE_NUM_THREADS': CPU_THREADS} if device == 'CPU' and CPU_THREADS > 0 else {}
        self.compiled = core.compile_model(model, device, config) if config else core.compile_model(model, device)
        self.inputs = {port.get_any_name(): port for port in self.compiled.inputs}
        self.output = self.compiled.output(0)

    def embed(self, texts):
        items = [str(text) for text in texts]
        if not items:
            return np.zeros((0, EMBEDDING_WIDTH), dtype='float32')
        if self.device == 'NPU':
            rows = np.concatenate([self._one(text) for text in items], axis=0)
            return normalize(rows)
        encoded = tokenizer(items, padding=True, truncation=True, max_length=MAX_LENGTH, return_tensors='np')
        feeds = {self.inputs[name]: encoded[name] for name in self.inputs}
        hidden = self.compiled(feeds, share_inputs=True, share_outputs=True)[self.output]
        last = encoded['attention_mask'].sum(axis=1) - 1
        return normalize(hidden[np.arange(hidden.shape[0]), last])

    def _one(self, text):
        # Let the actual tokenizer decide. Truncating to the static short
        # shape would silently change embeddings for code, CJK and long text.
        encoded = tokenizer([text], padding='max_length', truncation=NPU_LENGTH == MAX_LENGTH,
                            max_length=NPU_LENGTH, return_tensors='np')
        if encoded['input_ids'].shape[1] > NPU_LENGTH:
            raise NeedsFullLength()
        feeds = {self.inputs[name]: encoded[name] for name in self.inputs}
        hidden = self.compiled(feeds, share_inputs=True, share_outputs=True)[self.output]
        last = encoded['attention_mask'].sum(axis=1) - 1
        return hidden[np.arange(hidden.shape[0]), last]


def normalize(rows: np.ndarray) -> np.ndarray:
    return (rows / np.linalg.norm(rows, axis=1, keepdims=True)).astype('float32')


def compile_named(name: str) -> Backend:
    device = {
        'npu': 'NPU',
        'igpu': 'GPU.0',
        'cpu': 'CPU',
        'main': 'GPU.1',
        'gpu1': 'GPU.1',
        'gpu.1': 'GPU.1',
    }[name]
    if device == 'GPU.1' and not main_gpu_allowed():
        raise SystemExit(f'{MAIN_GPU_ENV}=1 is required to use the discrete GPU (GPU.1)')
    if not usable(device):
        raise SystemExit(f'{name} requested but {device} is unavailable; devices={core.available_devices}')
    return Backend(device)


def backend_list() -> list:
    order = {'npu': ['npu'], 'igpu': ['igpu'], 'cpu': ['cpu']}
    if REQUESTED in order:
        return order[REQUESTED]
    if REQUESTED in ('main', 'gpu1', 'gpu.1'):
        if not main_gpu_allowed():
            raise SystemExit(f'{MAIN_GPU_ENV}=1 is required to use the discrete GPU (GPU.1)')
        return ['main']
    # "auto" deliberately never selects GPU.1: the pool runs it in its own
    # process, and compiling GPU.0 + GPU.1 together is much slower.
    return ['npu', 'igpu', 'cpu']


backends = {}
errors = {}
for name in backend_list():
    try:
        backends[name] = compile_named(name)
    except SystemExit as error:
        errors[name] = str(error)
    except Exception as error:  # unsupported shape/plugin, keep falling back
        errors[name] = str(error)
if not backends:
    raise SystemExit(f'no embedding backend could be compiled: {errors}')


def pick(count: int) -> tuple:
    if REQUESTED == 'auto':
        preferred = ['npu', 'igpu'] if count <= 1 else ['igpu', 'npu']
        for name in preferred:
            if name in backends:
                return name, backends[name]
    name = next(iter(backends))
    return name, backends[name]


# Only the disposable hardware gate requests runtime provenance. Collect
# actual affinity inside the worker, including when taskset is unavailable.
benchmark_runtimes = {}
if os.environ.get('DSH_KNOWLEDGE_BENCHMARK_NONCE'):
    import transformers
    for name, backend in backends.items():
        device = backend.device
        benchmark_runtimes[name] = {
            'versions': {'python': sys.version.split()[0], 'transformers': transformers.__version__, 'openvino': ov.__version__, 'numpy': np.__version__,
                         'device': str(core.get_property(device, 'FULL_DEVICE_NAME')),
                         'architecture': str(core.get_property(device, 'DEVICE_ARCHITECTURE'))},
            'affinity': sorted(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else [],
        }


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = None
    try:
        request = json.loads(line)
        texts = request.get('texts') or []
        name, backend = pick(len(texts))
        vectors = backend.embed(texts)
        if vectors.shape != (len(texts), EMBEDDING_WIDTH):
            raise ValueError(f'Unexpected embedding shape {vectors.shape}')
        reply = {'id': request.get('id'), 'dims': int(vectors.shape[1]), 'device': backend.device}
        if name in benchmark_runtimes:
            reply['runtime'] = benchmark_runtimes.pop(name)
        if request.get('format') == 'f32le':
            reply['vectorsF32'] = base64.b64encode(vectors.astype('<f4', copy=False).tobytes()).decode('ascii')
        else:
            reply['vectors'] = vectors.tolist()
        sys.stdout.write(json.dumps(reply) + '\n')
        sys.stdout.flush()
    except NeedsFullLength:
        print(json.dumps({'id': request['id'], 'needsFullLength': True}), flush=True)
    except Exception as error:  # keep the worker alive for the next request
        sys.stdout.write(json.dumps({'id': request.get('id') if request else None, 'error': str(error)}) + '\n')
        sys.stdout.flush()
