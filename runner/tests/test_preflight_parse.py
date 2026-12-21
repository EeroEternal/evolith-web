"""Runner-side preflight parsing tests (stdlib only: python3 -m unittest discover runner/tests)."""
from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import runner  # noqa: E402

NPU_SMI_INFO = """\
+-------------------------------------------------------------------------------------------------+
| npu-smi 25.7.rc1                                 Version: 25.7.rc1                              |
+--------+------------------+---------------+-----------------------------------------------------+
| NPU ID | Name             | Health        | Power(W)    Temp(C)           Hugepages-Usage(page) |
|        |                  | Bus-Id        | NPU Util(%) Memory-Usage(MB)  HBM-Usage(MB)         |
+========+==================+===============+=====================================================+
| 0      | Ascend950PR      | Alarm         | 560.5       93                0     / 0             |
|        |                  | 0000:81:00.0  | 100         0    / 0          80518 / 86016         |
+========+==================+===============+=====================================================+
| 1      | Ascend950PR      | OK            | 590.2       94                0     / 0             |
|        |                  | 0000:01:00.0  | 100         0    / 0          79603 / 86016         |
+========+==================+===============+=====================================================+
"""

NPU_SMI_910_LEGACY = """\
+-------------------------------------------------------------------------------------------------+
| npu-smi 23.0.3                   Version: 23.0.3                                                |
+-----------+-----------------+---------------------------------------------------------+
| NPU     Name      | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)    |
| Chip              | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)            |
+===========+=================+=========================================================+
| 0       910B3     | OK            | 93.9        35                0     / 0                |
| 0                 | 0000:81:00.0  | 0           0     / 0          654 / 65536              |
+===========+=================+=========================================================+
| 1       910B3     | OK            | 93.2        36                0     / 0                |
| 1                 | 0000:82:00.0  | 0           0     / 0          654 / 65536              |
+===========+=================+=========================================================+
"""

NVIDIA_SMI_L = """\
GPU 0: NVIDIA GeForce RTX 5090 (UUID: GPU-11111111-2222-3333-4444-555555555555)
GPU 1: NVIDIA GeForce RTX 5090 (UUID: GPU-66666666-7777-8888-9999-000000000000)
"""


def completed(rc: int, out: str = "", err: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(
        args=["ssh"], returncode=rc, stdout=out.encode(), stderr=err.encode()
    )


class ParseTests(unittest.TestCase):
    def test_parse_npu_smi(self) -> None:
        devices = runner.parse_devices("npu", NPU_SMI_INFO)
        self.assertEqual(
            devices,
            [
                {"index": 0, "name": "Ascend950PR", "health": "Alarm"},
                {"index": 1, "name": "Ascend950PR", "health": "OK"},
            ],
        )

    def test_parse_npu_smi_910_legacy_layout(self) -> None:
        devices = runner.parse_devices("npu", NPU_SMI_910_LEGACY)
        self.assertEqual(
            devices,
            [
                {"index": 0, "name": "910B3", "health": "OK"},
                {"index": 1, "name": "910B3", "health": "OK"},
            ],
        )

    def test_parse_nvidia_smi(self) -> None:
        devices = runner.parse_devices("nvidia", NVIDIA_SMI_L)
        self.assertEqual([d["index"] for d in devices], [0, 1])
        self.assertEqual(devices[0]["name"], "NVIDIA GeForce RTX 5090")
        self.assertTrue(devices[0]["uuid"].startswith("UUID: GPU-"))

    def test_headers_are_not_devices(self) -> None:
        self.assertEqual(runner.parse_devices("npu", NPU_SMI_INFO.splitlines()[2]), [])

    def test_process_table_rows_are_not_devices(self) -> None:
        text = NPU_SMI_INFO + (
            "+-------------------------------+-------------------------------+---"
            "---------------------+\n"
            "| NPU ID | Process id | Process name | Process memory(MB) |\n"
            "| 0 | 3733631 | vLLM-OmniDiff | 65853 |\n"
            "| 1 | 3733634 | vLLM-OmniDiff | 267 |\n"
        )
        devices = runner.parse_devices("npu", text)
        self.assertEqual([d["name"] for d in devices], ["Ascend950PR", "Ascend950PR"])


class ProbeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.original = runner.ssh_run
        self.original_probe = runner.GPU_PROBE

    def tearDown(self) -> None:
        runner.ssh_run = self.original
        runner.GPU_PROBE = self.original_probe

    def fake(self, responses: dict[str, subprocess.CompletedProcess]):
        def _ssh(server, command, **_kwargs):
            return responses[command]
        runner.ssh_run = _ssh

    def test_auto_prefers_nvidia(self) -> None:
        runner.GPU_PROBE = "auto"
        self.fake({
            "nvidia-smi -L": completed(0, NVIDIA_SMI_L),
            "npu-smi info": completed(0, NPU_SMI_INFO),
        })
        probe = runner.probe_accelerators({"remote": "u@h"})
        self.assertEqual(probe["kind"], "nvidia")
        self.assertEqual(len(probe["devices"]), 2)

    def test_auto_falls_back_to_npu(self) -> None:
        runner.GPU_PROBE = "auto"
        self.fake({
            "nvidia-smi -L": completed(127, "", "nvidia-smi: not found"),
            "npu-smi info": completed(0, NPU_SMI_INFO),
        })
        probe = runner.probe_accelerators({"remote": "u@h"})
        self.assertEqual(probe["kind"], "npu")
        self.assertEqual(probe["devices"][0]["name"], "Ascend950PR")

    def test_npu_only_mode_never_calls_nvidia(self) -> None:
        runner.GPU_PROBE = "npu"
        calls = []

        def _ssh(server, command, **_kwargs):
            calls.append(command)
            return completed(0, NPU_SMI_INFO)

        runner.ssh_run = _ssh
        probe = runner.probe_accelerators({"remote": "u@h"})
        self.assertEqual(probe["kind"], "npu")
        self.assertEqual(calls, ["npu-smi info"])

    def test_all_probes_failing_raises(self) -> None:
        runner.GPU_PROBE = "auto"
        self.fake({
            "nvidia-smi -L": completed(127, "", "nvidia-smi: not found"),
            "npu-smi info": completed(1, "", "npu-smi: permission denied"),
        })
        with self.assertRaises(RuntimeError) as ctx:
            runner.probe_accelerators({"remote": "u@h"})
        self.assertIn("no accelerator probe succeeded", str(ctx.exception))
        self.assertIn("npu-smi: permission denied", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
