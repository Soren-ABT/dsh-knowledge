"""Match the OpenVINO adapter to the visible CUDA device without allocating a context."""
import ctypes
import re
import sys
import uuid


def cuda_identity():
    lib = ctypes.WinDLL("nvcuda.dll") if sys.platform == "win32" else ctypes.CDLL("libcuda.so.1")
    def check(status):
        if status:
            raise RuntimeError("Cannot identify the visible CUDA device")
    check(lib.cuInit(0))
    device = ctypes.c_int()
    check(lib.cuDeviceGet(ctypes.byref(device), 0))
    raw = (ctypes.c_ubyte * 16)()
    get_uuid = getattr(lib, "cuDeviceGetUuid_v2", None) or lib.cuDeviceGetUuid
    check(get_uuid(ctypes.byref(raw), device))
    bus = ctypes.create_string_buffer(32)
    pci = bus.value.decode() if lib.cuDeviceGetPCIBusId(bus, len(bus), device) == 0 else None
    return uuid.UUID(bytes=bytes(raw)).hex, pci


def uuid_hex(value):
    if isinstance(value, str):
        key = value.lower().removeprefix("gpu-").replace("-", "")
    else:
        key = bytes(value).hex()
    return key if re.fullmatch(r"[0-9a-f]{32}", key) and int(key, 16) else None


def pci_tuple(value):
    if isinstance(value, str):
        match = re.fullmatch(r"([0-9a-fA-F]{4,8}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})[.]([0-7])", value.strip())
        return tuple(int(part, 16) for part in match.groups()) if match else None
    return (value.domain, value.bus, value.device, value.function)


def verified_integrated(core, device):
    """Do not treat the first adapter or an unavailable property as an iGPU."""
    try:
        name = str(core.get_property(device, "FULL_DEVICE_NAME")).upper()
        kind = core.get_property(device, "DEVICE_TYPE")
        return name.startswith("INTEL") and kind.name == "INTEGRATED"
    except Exception:
        return False


def verified_main(core, device, identify=cuda_identity):
    try:
        if "NVIDIA" not in str(core.get_property(device, "FULL_DEVICE_NAME")).upper():
            return False
        expected_uuid, expected_pci = identify()
        try:
            actual = uuid_hex(core.get_property(device, "DEVICE_UUID"))
        except Exception:
            actual = None
        if actual:
            return actual == expected_uuid
        expected = pci_tuple(expected_pci) if expected_pci else None
        return bool(expected and any(expected) and expected == pci_tuple(core.get_property(device, "DEVICE_PCI_INFO")))
    except Exception:
        return False
