import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it.skipIf(spawnSync('python3', ['-V']).status !== 0)('requires a matching physical identity before compiling on the OpenVINO main GPU', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, 'src/runtime/embed')
from ov_adapter import verified_main, verified_integrated
from enum import Enum
class Type(Enum):
    INTEGRATED = 0
    DISCRETE = 1
class IntegratedCore:
    def __init__(self, **props): self.props = props
    def get_property(self, device, key): return self.props[key]
def integrated(**props): return verified_integrated(IntegratedCore(**props), 'GPU.0')
assert integrated(FULL_DEVICE_NAME='Intel(R) Graphics (iGPU)', DEVICE_TYPE=Type.INTEGRATED)
assert not integrated(FULL_DEVICE_NAME='Intel Arc', DEVICE_TYPE=Type.DISCRETE)
assert not integrated(FULL_DEVICE_NAME='NVIDIA RTX', DEVICE_TYPE=Type.INTEGRATED)
assert not integrated(FULL_DEVICE_NAME='Intel(R) Graphics')
assert not integrated(DEVICE_TYPE=Type.INTEGRATED)
class Core:
    def __init__(self, name, uid=None, pci=None):
        self.properties = dict(FULL_DEVICE_NAME=name, DEVICE_UUID=uid, DEVICE_PCI_INFO=pci)
    def get_property(self, device, key):
        assert device == "GPU.1"
        return self.properties[key]
uid = "12" * 16
def ok(name, uuid=None, pci=None): return verified_main(Core(name, uuid, pci), "GPU.1", lambda: (uid, "00000000:08:00.0"))
assert ok("NVIDIA RTX", bytes.fromhex(uid))
assert ok("NVIDIA RTX", None, "0000:08:00.0")
assert not ok("Intel Arc", uid)
assert not ok("NVIDIA RTX", "45" * 16, "0000:08:00.0")
assert not ok("NVIDIA RTX", None, "0000:09:00.0")
assert not ok("NVIDIA RTX")
`], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
})

it.skipIf(spawnSync('python3', ['-V']).status !== 0)('rejects incompatible OpenVINO outputs before compilation', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, 'src/runtime/embed')
from ov_adapter import validate_embedding_output
class Dimension:
    def __init__(self, n): self.n, self.is_static = n, n is not None
    def get_length(self): return self.n
class Graph:
    def __init__(self, *dims): self.dims, self.rank = dims, Dimension(len(dims))
    def output(self, index): return self
    def get_partial_shape(self): return self
    def __getitem__(self, index): return Dimension(self.dims[index])
validate_embedding_output(Graph(None, None, 1024))
for graph in [Graph(None, None, 768), Graph(1, 1024), Graph(1, 512, None)]:
    try: validate_embedding_output(graph)
    except ValueError: continue
    raise AssertionError('accepted an incompatible graph')
`], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
})
