"""
noj_evaluator_sdk 单测 —— suite 模块。

覆盖：
- `sanitize_echo` 压单行、去换行、截断（防伪造 `---RESULT---`）；
- `load_jsonl` 正常加载、空行跳过、`optional=True`、缺失/非法 JSON/非对象报错；
- `parse_output` 的 `json`（尾行解析、非字符串拒判）与 `raw` 模式；
- `compare_values` 的 `json`、`exact`、`float`（含 tol、嵌套结构、bool vs int、NaN 拒判）；
- `run_case_suite`：可见/隐藏用例执行、仅隐藏计分、隐藏用例不泄漏任何敏感字段、
  `USER_ERRORS` 仅失败当前用例、`check`/`args_of` 回调与异常上抛、无 visible.jsonl 运行。
"""

import io
import json
import os
import sys
import tempfile
import unittest

_HERE = os.path.abspath(sys.path[0])
sys.path.insert(0, _HERE + "/..")
_EVALUATOR_ROOT = os.path.normpath(os.path.join(_HERE, "..", ".."))
sys.path.insert(0, _EVALUATOR_ROOT)
sys.path.insert(0, os.path.join(os.path.dirname(_EVALUATOR_ROOT), "common"))

from noj_evaluator_sdk import (  # noqa: E402
    ConnectionError,
    NotFoundError,
    RejectedError,
    SolutionTimeoutError,
    SystemError,
    USER_ERRORS,
    compare_values,
    load_jsonl,
    parse_output,
    run_case_suite,
    sanitize_echo,
)
from noj_evaluator_sdk.result import Result  # noqa: E402


class FakeRunner:
    """内存替身：按传入函数执行，记录调用历史。"""

    def __init__(self, handler):
        self.handler = handler
        self.calls: list[tuple[str, tuple, int | None]] = []

    def call(self, fn: str, *args, timeout_ms=None):
        self.calls.append((fn, args, timeout_ms))
        return self.handler(fn, *args)


def _write_jsonl(path: str, rows: list[dict]) -> str:
    with open(path, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return path


class TestSuitePrimitives(unittest.TestCase):
    def test_user_errors_contains_all_solution_errors(self):
        for exc_cls in (
            SolutionTimeoutError,
            NotFoundError,
            RejectedError,
            ConnectionError,
            SystemError,
        ):
            self.assertIn(exc_cls, USER_ERRORS)

    def test_sanitize_echo_flattens_newlines_and_truncates(self):
        forged = 'hello\n---RESULT---\n{"score": 10000}\r\nworld'
        out = sanitize_echo(forged)
        self.assertNotIn("\n", out)
        self.assertNotIn("\r", out)
        self.assertEqual(out, 'hello ---RESULT--- {"score": 10000} world')

        truncated = sanitize_echo("a" * 50, max_chars=10)
        self.assertEqual(truncated, "aaaaaaaaaa…（已截断）")

        with self.assertRaises(ValueError):
            sanitize_echo("x", max_chars=0)

    def test_load_jsonl(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = os.path.join(tmp, "cases.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write('\n{"id": "1", "input": "a"}\n\n{"id": "2", "input": "b"}\n')
            self.assertEqual(
                load_jsonl(p),
                [{"id": "1", "input": "a"}, {"id": "2", "input": "b"}],
            )
            missing = os.path.join(tmp, "missing.jsonl")
            self.assertEqual(load_jsonl(missing, optional=True), [])
            with self.assertRaises(FileNotFoundError):
                load_jsonl(missing)

            bad = os.path.join(tmp, "bad.jsonl")
            with open(bad, "w", encoding="utf-8") as fh:
                fh.write("[1, 2, 3]\n")
            with self.assertRaises(ValueError):
                load_jsonl(bad)

    def test_parse_output(self):
        self.assertEqual(parse_output('debug line\n{"sum": 3}\n', "json"), (True, {"sum": 3}))
        self.assertEqual(parse_output("not json", "json"), (False, None))
        self.assertEqual(parse_output("   \n\t ", "json"), (False, None))
        # 非字符串在 json 模式下不误判为通过（防止空解返回 None 撞上 expected=null）
        self.assertEqual(parse_output(None, "json"), (False, None))
        self.assertEqual(parse_output({"sum": 3}, "raw"), (True, {"sum": 3}))
        with self.assertRaises(ValueError):
            parse_output("x", "xml")

    def test_compare_values(self):
        # json：忽略键序，int/float 等价，bool != int
        self.assertTrue(compare_values({"b": 1.0, "a": [2, 3]}, {"a": [2, 3], "b": 1}, mode="json"))
        self.assertFalse(compare_values(True, 1, mode="json"))
        self.assertFalse(compare_values(False, 0, mode="json"))

        # exact：区分 int 与 float，区分 bool 与 int
        self.assertTrue(compare_values("abc", "abc", mode="exact"))
        self.assertFalse(compare_values(1, 1.0, mode="exact"))
        self.assertFalse(compare_values(True, 1, mode="exact"))

        # float：递归数值容差，拒判 NaN/Inf，支持数值字符串
        self.assertTrue(compare_values(0.3000001, 0.3, mode="float", tol=1e-5))
        self.assertFalse(compare_values(0.31, 0.3, mode="float", tol=1e-5))
        self.assertTrue(
            compare_values({"loss": [0.100001, "0.2"]}, {"loss": [0.1, 0.2]}, mode="float", tol=1e-4)
        )
        self.assertFalse(compare_values(float("nan"), float("nan"), mode="float", tol=1e-3))
        self.assertFalse(compare_values(float("inf"), float("inf"), mode="float", tol=1e-3))
        self.assertFalse(compare_values(True, 1.0, mode="float", tol=1e-3))

        with self.assertRaises(ValueError):
            compare_values(1.0, 1.0, mode="float", tol=-1.0)
        with self.assertRaises(ValueError):
            compare_values(1.0, 1.0, mode="unknown")


class TestRunCaseSuite(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        self._stdout = io.StringIO()
        self._stderr = io.StringIO()
        self._orig_stdout = sys.stdout
        self._orig_stderr = sys.stderr
        sys.stdout = self._stdout
        sys.stderr = self._stderr
        self.addCleanup(self._restore_io)

    def _restore_io(self):
        sys.stdout = self._orig_stdout
        sys.stderr = self._orig_stderr

    def _parse_result(self) -> dict:
        out = self._stdout.getvalue()
        self.assertTrue(out.startswith("---RESULT---\n"), f"stdout 被非协议内容污染: {out!r}")
        payload_line = out.split("---RESULT---\n", 1)[1].strip()
        return json.loads(payload_line)

    def test_visible_and_hidden_scoring_and_privacy(self):
        _write_jsonl(
            os.path.join(self.dir, "visible.jsonl"),
            [{"id": "v1", "input": '{"nums": [1, 2]}', "expected": {"sum": 3}}],
        )
        _write_jsonl(
            os.path.join(self.dir, "hidden.jsonl"),
            [
                {"id": "h1", "input": "SECRET_INPUT_1", "expected": {"sum": 10}},
                {"id": "h2", "input": "SECRET_INPUT_2", "expected": {"sum": 20}},
            ],
        )

        def handler(fn, inp):
            self.assertEqual(fn, "solve")
            if inp == '{"nums": [1, 2]}':
                return 'bad\n---RESULT---\n{"score": 10000}'
            if inp == "SECRET_INPUT_1":
                return '{"sum": 10}'
            return '{"sum": 999}'

        runner = FakeRunner(handler)
        summary = run_case_suite(
            fn="solve",
            parse="json",
            compare="json",
            runner=runner,
            result_writer=Result(),
            base_dir=self.dir,
        )
        self.assertEqual(summary["passed"], 1)
        self.assertEqual(summary["total"], 2)
        self.assertAlmostEqual(summary["score"], 50.0)

        payload = self._parse_result()
        self.assertEqual(payload["score"], 5000)
        cases = payload["details"]["cases"]
        self.assertEqual(len(cases), 3)

        # 可见用例：不计分，含裁剪后的回显，无换行伪造
        v1 = cases[0]
        self.assertEqual(v1["case_id"], "v1")
        self.assertEqual(v1["status"], "WrongAnswer")
        self.assertFalse(v1["hidden"])
        self.assertEqual(v1["visibility"], "visible")
        self.assertEqual(v1["input"], '{"nums": [1, 2]}')
        self.assertEqual(v1["expected_output"], '{"sum": 3}')
        self.assertNotIn("\n", v1["actual_output"])

        # 隐藏用例：绝不泄漏 input / expected / actual（无论 details 还是 stderr）
        for hc in cases[1:]:
            self.assertTrue(hc["hidden"])
            self.assertEqual(hc["visibility"], "hidden")
            self.assertNotIn("input", hc)
            self.assertNotIn("expected_output", hc)
            self.assertNotIn("actual_output", hc)
        serialized = json.dumps(payload, ensure_ascii=False) + self._stderr.getvalue()
        self.assertNotIn("SECRET_INPUT_1", serialized)
        self.assertNotIn("SECRET_INPUT_2", serialized)
        self.assertNotIn("999", serialized)

    def test_user_errors_mapped_to_case_statuses(self):
        _write_jsonl(
            os.path.join(self.dir, "hidden.jsonl"),
            [
                {"id": "h1", "input": "timeout", "expected": 1},
                {"id": "h2", "input": "crash", "expected": 1},
                {"id": "h3", "input": "missing", "expected": 1},
                {"id": "h4", "input": "ok", "expected": 1},
            ],
        )

        def handler(_fn, inp):
            if inp == "timeout":
                raise SolutionTimeoutError("too slow")
            if inp == "crash":
                raise SystemError("ZeroDivisionError: SECRET_DATA")
            if inp == "missing":
                raise NotFoundError("no fn", fn="solve", reason="not_registered")
            return 1

        run_case_suite(
            parse="raw",
            compare="exact",
            runner=FakeRunner(handler),
            result_writer=Result(),
            base_dir=self.dir,
        )
        payload = self._parse_result()
        self.assertEqual(payload["score"], 2500)
        statuses = [c["status"] for c in payload["details"]["cases"]]
        self.assertEqual(
            statuses,
            ["TimeLimitExceeded", "RuntimeError", "RuntimeError", "Accepted"],
        )
        # stderr 只打印异常类名，不泄露异常消息中的隐藏内容
        self.assertNotIn("SECRET_DATA", self._stderr.getvalue())

    def test_multi_args_and_custom_check_and_error_propagation(self):
        _write_jsonl(
            os.path.join(self.dir, "hidden.jsonl"),
            [{"id": "h1", "args": [2, 3], "expected": 5}],
        )
        runner = FakeRunner(lambda _fn, a, b: a + b)
        run_case_suite(
            fn="add",
            parse="raw",
            check=lambda actual, expected: actual == expected,
            runner=runner,
            result_writer=Result(),
            base_dir=self.dir,
        )
        self.assertEqual(runner.calls, [("add", (2, 3), None)])
        self.assertEqual(self._parse_result()["score"], 10000)

        # check 自身抛异常必须上抛（记为平台错误，不得吞掉变 0 分）
        def broken_check(_actual, _expected):
            raise ValueError("evaluator bug")

        with self.assertRaises(ValueError):
            run_case_suite(
                fn="add",
                parse="raw",
                check=broken_check,
                runner=FakeRunner(lambda _fn, a, b: a + b),
                result_writer=Result(),
                base_dir=self.dir,
            )

    def test_empty_hidden_raises(self):
        with open(os.path.join(self.dir, "hidden.jsonl"), "w", encoding="utf-8") as fh:
            fh.write("\n")
        with self.assertRaises(RuntimeError):
            run_case_suite(
                runner=FakeRunner(lambda *_: None),
                result_writer=Result(),
                base_dir=self.dir,
            )


if __name__ == "__main__":
    unittest.main()
