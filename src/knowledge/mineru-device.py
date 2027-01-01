"""Device policy for the managed MinerU 4.0.6 Basic service.

This adapts the pinned runtime's model factories inside the child only. No
global ORT patch, document resubmission, or changes to installed Python files.
"""
import functools
import os
from pathlib import Path
import sys
import threading

CUDA = "CUDAExecutionProvider"
CPU = "CPUExecutionProvider"


def report(device):
    # The host accepts only these fixed markers, never Python log text.
    print("DSH_MINERU_DEVICE=" + device, flush=True)


def load_runtime(gpu):
    if gpu is not None:
        import numpy  # Keep the base venv's numpy ABI when adding the optional wheel.
        sys.path.insert(0, str(gpu))
    import onnxruntime as ort
    if gpu is not None:
        if gpu not in Path(ort.__file__).resolve().parents or CUDA not in ort.get_available_providers():
            raise RuntimeError("GPU runtime unavailable")
        if os.name == "nt":
            for entry in os.get_exec_path():
                folder = Path(entry)
                if folder.is_absolute() and (folder / "cudnn64_9.dll").is_file():
                    ort.preload_dlls(directory=str(folder))
                    break
            else:
                ort.preload_dlls()
    return ort


def install(ort, runtime, accelerated):
    """Keep small OCR batches and table helpers on CPU. Offload page layout."""
    lock = threading.RLock()
    active = accelerated
    cpu = [(CPU, {"arena_extend_strategy": "kSameAsRequested"})]

    def options(threads):
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        runtime.configure_ort_threads(opts, intra_op_num_threads=threads)
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        opts.add_session_config_entry("session.inter_op.allow_spinning", "0")
        return opts

    def cpu_session(path, threads):
        return ort.InferenceSession(path, sess_options=options(threads), providers=cpu)

    class Layout:
        def __init__(self, path, threads):
            self.path, self.threads = path, threads
            self.announced = False
            providers = [(CUDA, {
                "device_id": 0,
                "cudnn_conv_algo_search": "HEURISTIC",
                "arena_extend_strategy": "kSameAsRequested",
                "do_copy_in_default_stream": True,
            }), *cpu]
            try:
                self.inner = ort.InferenceSession(path, sess_options=options(threads), providers=providers)
            except Exception:
                self._fallback()
            else:
                if CUDA not in self.inner.get_providers():
                    self._fallback(already_cpu=True)

        def _fallback(self, already_cpu=False):
            nonlocal active
            active = False
            report("cuda_failed")
            if not already_cpu:
                self.inner = None  # Release the CUDA arena before creating a CPU session.
                self.inner = cpu_session(self.path, self.threads)

        def __getattr__(self, name):
            return getattr(self.inner, name)

        def run(self, *args, **kwargs):
            with lock:
                if not active:
                    return self.inner.run(*args, **kwargs)
                try:
                    result = self.inner.run(*args, **kwargs)
                except Exception as exc:
                    # Retry one tensor operation only for a provider failure.
                    if not any(word in str(exc).lower() for word in
                               ("cuda", "cudnn", "cublas", "gpu", "bfcarena", "out of memory")):
                        raise
                else:
                    if CUDA not in self.inner.get_providers():
                        self._fallback(already_cpu=True)
                    elif not self.announced:
                        report("cuda")
                        self.announced = True
                    return result
                self._fallback()
                return self.inner.run(*args, **kwargs)

    # OCR wrappers with different detection thresholds use identical weights.
    shared = functools.lru_cache(maxsize=4)(cpu_session)

    def general(model_path, device=None, intra_op_num_threads=0):
        path = Path(model_path)
        if "OCR" in path.parts:
            return shared(str(path.resolve()), intra_op_num_threads)
        if active and "Layout" in path.parts:
            return Layout(model_path, intra_op_num_threads)
        return cpu_session(model_path, intra_op_num_threads)

    os.environ["MINERU_TABLE_DEVICE"] = "cpu"
    runtime.ort_session = general


def main():
    target = sys.argv.pop(1)
    sys.argv[0] = "mineru-kit"
    gpu = None if target == "-" else Path(target).resolve(strict=True)
    ort = load_runtime(gpu)
    from mineru.model.runtime import onnx as runtime
    install(ort, runtime, gpu is not None)
    from mineru.kit.main import main as serve
    if gpu is not None and os.environ.get("DSH_MINERU_SMALL_BATCH") == "1":
        # MinerU 4.0.6 multiplies both layout and formula batches by two.
        # Keep one layout page in flight when sharing VRAM with a local LLM.
        from mineru.backend.analysis.pdf import window
        window.BATCH_RATIO = 1
    return serve()


if __name__ == "__main__":
    raise SystemExit(main())
