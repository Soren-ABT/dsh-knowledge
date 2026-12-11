import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it.skipIf(spawnSync('python3', ['-V']).status !== 0)('requires a matching physical identity before compiling on the OpenVINO main GPU', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, 'src/runtime/embed')
from ov_adapter import verified_main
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
