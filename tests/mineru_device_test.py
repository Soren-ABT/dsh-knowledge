"""Optional stdlib checks for the packaged Python service bridge, no CUDA required."""
from pathlib import Path
from types import SimpleNamespace
import runpy
import unittest
from unittest.mock import Mock


class ManagedDeviceTests(unittest.TestCase):
    def setUp(self):
        bridge = Path(__file__).resolve().parents[1] / "src/knowledge/mineru-device.py"
        install = runpy.run_path(str(bridge))["install"]
        self.report = Mock()
        install.__globals__["report"] = self.report
        self.gpu = Mock()
        self.gpu.get_providers.return_value = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        self.cpu = Mock()
        self.cpu.get_providers.return_value = ["CPUExecutionProvider"]
        self.cpu.run.return_value = ["cpu"]
        self.ort = Mock()
        self.factory = self.ort.InferenceSession
        self.factory.side_effect = [self.gpu, self.cpu]
        self.runtime = SimpleNamespace(configure_ort_threads=Mock())
        install(self.ort, self.runtime, True)

    def layout(self):
        return self.runtime.ort_session("Layout/test/inference.onnx")

    def test_init_failure(self):
        self.factory.side_effect = [RuntimeError("driver"), self.cpu]
        self.assertEqual(self.layout().run(["output"], {}), ["cpu"])
        self.report.assert_called_once_with("cuda_failed")

    def test_silent_fallback(self):
        self.factory.side_effect = [self.cpu]
        self.assertEqual(self.layout().run([], {}), ["cpu"])
        self.assertEqual(self.factory.call_count, 1)
        self.report.assert_called_once_with("cuda_failed")

    def test_runtime_failure_and_sticky_cpu(self):
        self.gpu.run.side_effect = [["gpu"], RuntimeError("CUDA out of memory")]
        model = self.layout()
        self.report.assert_not_called()
        self.assertEqual(model.run([], {}), ["gpu"])
        self.report.assert_called_once_with("cuda")
        self.assertEqual(model.run([], {}), ["cpu"])
        self.assertEqual(model.run([], {}), ["cpu"])
        self.assertEqual(self.gpu.run.call_count, 2)
        self.assertEqual(self.cpu.run.call_count, 2)
        self.assertEqual(self.factory.call_count, 2)
        self.report.assert_called_with("cuda_failed")

    def test_invalid_input_is_not_retried(self):
        self.gpu.run.side_effect = ValueError("invalid dimensions")
        with self.assertRaisesRegex(ValueError, "invalid dimensions"):
            self.layout().run([], {})
        self.cpu.run.assert_not_called()

    def test_ocr_reuses_cpu_weights(self):
        self.factory.side_effect = [self.cpu]
        a = self.runtime.ort_session("OCR/paddleocr/rec.onnx")
        self.assertIs(a, self.runtime.ort_session("OCR/paddleocr/rec.onnx"))
        self.assertEqual(self.factory.call_count, 1)
        self.assertEqual(self.factory.call_args.kwargs["providers"][0][0], "CPUExecutionProvider")
        self.report.assert_not_called()


if __name__ == "__main__":
    unittest.main()
