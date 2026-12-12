"""Offline developer check for the optional native CUDA fast path.

Run after building, with an idle GPU and the explicitly selected CUDA
environment. Compare eager packed inference to fused and replayed inference
including new inputs at previously captured shapes. No Harness is needed.
"""
import base64
import json
import math
import os
from pathlib import Path
import struct
import subprocess


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(batches, optimized):
    worker = Path(__file__).resolve().parents[1] / 'lib/runtime/embed/cuda_embed.py'
    python = os.environ['DSH_KNOWLEDGE_CUDA_PYTHON']
    model = os.environ['DSH_KNOWLEDGE_CUDA_MODEL_DIR']
    check(Path(python).is_absolute() and Path(model).is_absolute(), 'Provide absolute CUDA paths')
    requests = ''.join(json.dumps({'id': i, 'texts': batch, 'format': 'f32le'}) + '\n'
                       for i, batch in enumerate(batches))
    flag = '1' if optimized else '0'
    env = dict(os.environ, DSH_KNOWLEDGE_CUDA_FUSED=flag, DSH_KNOWLEDGE_CUDA_GRAPHS=flag,
               HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', TOKENIZERS_PARALLELISM='false',
               PYTHONDONTWRITEBYTECODE='1', DSH_KNOWLEDGE_BENCHMARK_NONCE=os.urandom(32).hex())
    result = subprocess.run([python, '-u', str(worker), model, 'main'], input=requests, text=True,
                            env=env, capture_output=True, timeout=300, check=True)
    for reason in ['Using standard model projections', 'Using padded SDPA', 'CUDA replay unavailable']:
        check(reason not in result.stderr, 'Requested acceleration unavailable: ' + reason)
    lines = result.stdout.splitlines()
    check(len(lines) == len(batches), 'Missing worker response')
    vectors = []
    for i, (line, batch) in enumerate(zip(lines, batches)):
        response = json.loads(line)
        check(response.get('id') == i and 'vectorsF32' in response, 'Invalid worker response')
        blob = base64.b64decode(response['vectorsF32'], validate=True)
        check(len(blob) == 4096 * len(batch), 'Wrong number of vector bytes')
        vectors.extend(struct.iter_unpack('<1024f', blob))
    execution = response['runtime']['execution']
    check(execution['attention'] == 'packed' and execution['fused'] == optimized, 'Unexpected inference backend')
    check(execution['replayedTexts'] >= 3 * len(batches[0]) if optimized else execution['replayedTexts'] == 0,
          'Unexpected graph replay count')
    return vectors


def main():
    check(os.environ.get('DSH_KNOWLEDGE_ALLOW_MAIN_GPU') == '1',
          'Set DSH_KNOWLEDGE_ALLOW_MAIN_GPU=1 explicitly for this isolated test')
    width = 16 if os.environ.get('DSH_KNOWLEDGE_CUDA_BATCH') == '16' else 32
    mixed = ['A different passage ' * (i + 1) + str(i) for i in range(width)]
    mixed[3] = '独立した文章。風は北から吹いた。'
    mixed[11] = mixed[3]
    long = ['The passage may reach the model token limit. ' * 110, 'Short.']
    # Reversing the batch changes sequence offsets while reusing its bucket.
    batches = [mixed, list(reversed(mixed)), long, [mixed[3]], mixed, long * (width // 2)]
    reference = run(batches, False)
    actual = run(batches, True)
    for vector in reference + actual:
        check(abs(math.hypot(*vector) - 1) < 0.002, 'Invalid vector or norm')
    cosine = min(sum(x * y for x, y in zip(a, b)) / (math.hypot(*a) * math.hypot(*b))
                 for a, b in zip(reference, actual))
    check(cosine >= 0.9999, 'Optimized inference changed embeddings')
    print(f'{len(actual)} vectors, minimum cosine against eager packed inference {cosine:.8f}')


if __name__ == '__main__':
    main()
