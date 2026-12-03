"""
noj_evaluator_sdk 通用用例评测套件（suite）。

为双容器 AI 代码题提供开箱即用的用例评测原语，既可由极简题目包自动合成的
``evaluate.py`` 直接调用，也可在自定义 ``evaluate.py`` 中复用：

- ``USER_ERRORS``：选手侧错误元组（超时、缺函数、类型拒绝、进程崩溃、运行异常）
- ``sanitize_echo(value, max_chars=300)``：压单行并截断，防止伪造 ``---RESULT---``
- ``load_jsonl(path, optional=False)``：加载 JSONL 用例文件
- ``parse_output(raw, mode="json")``：解析选手输出（``json`` / ``raw``）
- ``compare_values(actual, expected, mode="json", tol=1e-6)``：比较结果（``json`` / ``exact`` / ``float``）
- ``run_case_suite(...)``：读取可见/隐藏用例、调用选手函数、裁剪隐藏字段并写出 ``---RESULT---``

安全与协议约束：
- 本模块所有诊断日志一律写 ``sys.stderr``，绝不污染 ``sys.stdout``；
- 隐藏用例的 ``details.cases`` 必带 ``hidden: True`` / ``visibility: "hidden"``，
  且**绝不**输出 ``input`` / ``expected_output`` / ``actual_output``，日志亦不打印其内容；
- 仅 ``runner.call(...)`` 期间的 ``USER_ERRORS`` 计为当前用例失败；数据文件错误、
  配置错误或 ``check`` / ``args_of`` 回调异常一律上抛，由 judge 记为平台错误。
"""

from __future__ import annotations

import inspect
import json
import math
import numbers
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

from .errors import (
    ConnectionError,
    NotFoundError,
    RejectedError,
    SolutionTimeoutError,
    SystemError,
)
from .logging_config import configure_logging
from .result import Result
from .runner import SolutionRunner

# 选手侧错误：仅令当前用例失败，不中断整次评测。
USER_ERRORS: tuple[type[BaseException], ...] = (
    SolutionTimeoutError,
    NotFoundError,
    RejectedError,
    ConnectionError,
    SystemError,
)

DEFAULT_MAX_ECHO_CHARS = 300
_VALID_PARSE_MODES = ("json", "raw")
_VALID_COMPARE_MODES = ("json", "exact", "float")


def sanitize_echo(value: Any, max_chars: int = DEFAULT_MAX_ECHO_CHARS) -> str:
    """把任意值压成单行并限长，供可见用例回显与诊断日志使用。

    安全性：清除所有空白换行后，选手输出不可能自成一行 ``---RESULT---``
    标记或伪造结果 JSON。
    """
    if max_chars <= 0:
        raise ValueError(f"max_chars 必须是正整数，实际 {max_chars!r}")
    flat = " ".join(str(value).split())
    if len(flat) > max_chars:
        return flat[:max_chars] + "…（已截断）"
    return flat


def load_jsonl(path: str | Path, *, optional: bool = False) -> list[dict[str, Any]]:
    """加载 UTF-8 JSONL 用例文件；每条非空行必须是 JSON 对象。"""
    p = Path(path)
    if not p.is_file():
        if optional:
            return []
        raise FileNotFoundError(f"用例文件不存在: {p}")
    rows: list[dict[str, Any]] = []
    with p.open("r", encoding="utf-8") as handle:
        for lineno, raw_line in enumerate(handle, start=1):
            line = raw_line.strip()
            if not line:
                continue
            item = json.loads(line)
            if not isinstance(item, dict):
                raise ValueError(
                    f"{p.name} 第 {lineno} 行必须是 JSON 对象，实际为 {type(item).__name__}"
                )
            rows.append(item)
    return rows


def parse_output(raw: Any, mode: str = "json") -> tuple[bool, Any]:
    """按 ``mode`` 解析选手返回值，返回 ``(是否解析成功, 解析结果)``。

    - ``"json"``：要求返回字符串，取最后一个非空行作 ``json.loads``（允许前导调试行）；
    - ``"raw"``：原样返回，不做 JSON 解析。
    """
    if mode == "raw":
        return True, raw
    if mode == "json":
        if not isinstance(raw, str):
            return False, None
        lines = [ln for ln in raw.splitlines() if ln.strip()]
        if not lines:
            return False, None
        try:
            return True, json.loads(lines[-1])
        except json.JSONDecodeError:
            return False, None
    raise ValueError(
        f"不支持的 parse 模式: {mode!r}（仅支持 {', '.join(_VALID_PARSE_MODES)}）"
    )


def _as_finite_float(value: Any) -> Optional[float]:
    """把非 bool 数值或数值字符串转为有限 float；否则返回 None。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, numbers.Real):
        f = float(value)
        return f if math.isfinite(f) else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            f = float(text)
        except ValueError:
            return None
        return f if math.isfinite(f) else None
    return None


def _equal_exact(a: Any, b: Any, *, allow_int_float: bool) -> bool:
    """递归严格相等判定，始终区分 ``bool`` 与 ``int``。"""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a is b
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys():
            return False
        return all(
            _equal_exact(a[k], b[k], allow_int_float=allow_int_float) for k in a
        )
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return False
        return all(
            _equal_exact(x, y, allow_int_float=allow_int_float)
            for x, y in zip(a, b)
        )
    if (
        not allow_int_float
        and isinstance(a, (int, float))
        and isinstance(b, (int, float))
        and type(a) is not type(b)
    ):
        return False
    return a == b


def _equal_float(a: Any, b: Any, *, tol: float) -> bool:
    """递归浮点容差比较（支持标量、列表、字典；NaN/Inf 一律不通过）。"""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a is b
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys():
            return False
        return all(_equal_float(a[k], b[k], tol=tol) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return False
        return all(_equal_float(x, y, tol=tol) for x, y in zip(a, b))
    fa = _as_finite_float(a)
    fb = _as_finite_float(b)
    if fa is not None and fb is not None:
        return math.isclose(fa, fb, rel_tol=tol, abs_tol=tol)
    # 若任一侧是 NaN / Inf，明确返回 False
    if (
        isinstance(a, numbers.Real) and not isinstance(a, bool) and not math.isfinite(float(a))
    ) or (
        isinstance(b, numbers.Real) and not isinstance(b, bool) and not math.isfinite(float(b))
    ):
        return False
    return _equal_exact(a, b, allow_int_float=True)


def compare_values(
    actual: Any,
    expected: Any,
    *,
    mode: str = "json",
    tol: float = 1e-6,
) -> bool:
    """按 ``mode`` 比较选手结果与期望值。

    - ``"json"``：JSON 结构相等（区分 bool 与 int，允许 int/float 数值等价，忽略 dict 键序）；
    - ``"exact"``：精确相等（同时区分 bool/int 与 int/float）；
    - ``"float"``：递归数值容差比较（``rel_tol=tol, abs_tol=tol``，支持嵌套 list/dict）。
    """
    if mode == "json":
        return _equal_exact(actual, expected, allow_int_float=True)
    if mode == "exact":
        return _equal_exact(actual, expected, allow_int_float=False)
    if mode == "float":
        if (
            isinstance(tol, bool)
            or not isinstance(tol, numbers.Real)
            or not math.isfinite(float(tol))
            or float(tol) < 0
        ):
            raise ValueError(f"tol 必须是非负有限数值，实际 {tol!r}")
        return _equal_float(actual, expected, tol=float(tol))
    raise ValueError(
        f"不支持的 compare 模式: {mode!r}（仅支持 {', '.join(_VALID_COMPARE_MODES)}）"
    )


def _default_base_dir() -> Path:
    if sys.argv and sys.argv[0]:
        candidate = Path(sys.argv[0])
        if candidate.is_file():
            return candidate.resolve().parent
    return Path.cwd()


def _default_args_of(case: dict[str, Any], case_id: str) -> tuple[Any, ...]:
    if "args" in case:
        args = case["args"]
        if not isinstance(args, list):
            raise ValueError(f"用例 {case_id} 的 args 必须是列表")
        return tuple(args)
    if "input" in case:
        return (case["input"],)
    raise KeyError(f"用例 {case_id} 缺少 input 或 args 字段")


def _extract_expected(case: dict[str, Any], case_id: str) -> Any:
    if "expected" in case:
        return case["expected"]
    if "output" in case:
        return case["output"]
    raise KeyError(f"用例 {case_id} 缺少 expected 字段")


def _format_visible_input(case: dict[str, Any]) -> str:
    if "input" in case:
        val = case["input"]
        return val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)
    return json.dumps(case.get("args", []), ensure_ascii=False)


def _format_visible_expected(expected: Any) -> str:
    return (
        expected
        if isinstance(expected, str)
        else json.dumps(expected, ensure_ascii=False)
    )


def _invoke_check(
    check: Callable[..., bool],
    actual: Any,
    expected: Any,
    case: dict[str, Any],
) -> bool:
    sig = inspect.signature(check)
    positional = [
        p
        for p in sig.parameters.values()
        if p.kind
        in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        )
    ]
    has_varargs = any(
        p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values()
    )
    if has_varargs or len(positional) >= 3:
        return bool(check(actual, expected, case))
    return bool(check(actual, expected))


def run_case_suite(
    fn: str = "solve",
    *,
    visible_path: str | Path | None = None,
    hidden_path: str | Path | None = None,
    call_timeout_ms: int | None = None,
    parse: str = "json",
    compare: str = "json",
    tol: float = 1e-6,
    check: Optional[Callable[..., bool]] = None,
    args_of: Optional[Callable[[dict[str, Any]], tuple[Any, ...] | list[Any]]] = None,
    full_score: float = 100.0,
    max_echo_chars: int = DEFAULT_MAX_ECHO_CHARS,
    runner: Optional[SolutionRunner] = None,
    result_writer: Optional[Result] = None,
    base_dir: str | Path | None = None,
) -> dict[str, Any]:
    """执行标准可见/隐藏用例套件，并写出 ``---RESULT---``。

    - 可见用例（``visible.jsonl``）可选，运行并展示调试信息，**不计分**；
    - 隐藏用例（``hidden.jsonl``）必填且非空，等权计分，**绝不输出**输入/期望/实际；
    - ``call_timeout_ms`` 默认 ``None``，交由 judge 回退题目的 ``solution.call_timeout_ms``。
    """
    if parse not in _VALID_PARSE_MODES:
        raise ValueError(
            f"不支持的 parse 模式: {parse!r}（仅支持 {', '.join(_VALID_PARSE_MODES)}）"
        )
    if compare not in _VALID_COMPARE_MODES:
        raise ValueError(
            f"不支持的 compare 模式: {compare!r}（仅支持 {', '.join(_VALID_COMPARE_MODES)}）"
        )
    if compare == "float":
        if (
            isinstance(tol, bool)
            or not isinstance(tol, numbers.Real)
            or not math.isfinite(float(tol))
            or float(tol) < 0
        ):
            raise ValueError(f"tol 必须是非负有限数值，实际 {tol!r}")

    root = Path(base_dir) if base_dir is not None else _default_base_dir()
    visible_file = Path(visible_path) if visible_path is not None else root / "visible.jsonl"
    hidden_file = Path(hidden_path) if hidden_path is not None else root / "hidden.jsonl"

    visible_cases = load_jsonl(visible_file, optional=True)
    hidden_cases = load_jsonl(hidden_file, optional=False)
    if not hidden_cases:
        raise RuntimeError("hidden.jsonl 为空，无法评分")

    owned_runner = runner is None
    if owned_runner:
        configure_logging()
        active_runner = SolutionRunner()
    else:
        active_runner = runner

    if result_writer is None:
        from . import result as default_result

        writer = default_result
    else:
        writer = result_writer

    def _run_one(case: dict[str, Any], index: int, *, hidden: bool) -> dict[str, Any]:
        case_id = str(case.get("id", f"{'h' if hidden else 'v'}{index + 1}"))
        call_args = (
            tuple(args_of(case))
            if args_of is not None
            else _default_args_of(case, case_id)
        )
        expected = _extract_expected(case, case_id)

        started = time.perf_counter()
        status = "WrongAnswer"
        raw: Any = None
        call_error_name: Optional[str] = None
        try:
            raw = active_runner.call(fn, *call_args, timeout_ms=call_timeout_ms)
        except SolutionTimeoutError:
            status = "TimeLimitExceeded"
            call_error_name = "SolutionTimeoutError"
        except USER_ERRORS as exc:
            status = "RuntimeError"
            call_error_name = type(exc).__name__
            print(
                f"  [{case_id}] 选手代码错误: {sanitize_echo(call_error_name, max_echo_chars)}",
                file=sys.stderr,
            )
        elapsed_ms = max(0, round((time.perf_counter() - started) * 1000))

        if call_error_name is None:
            parsed_ok, parsed_value = parse_output(raw, mode=parse)
            if parsed_ok:
                if check is not None:
                    passed = _invoke_check(check, parsed_value, expected, case)
                else:
                    passed = compare_values(
                        parsed_value, expected, mode=compare, tol=tol
                    )
                if passed:
                    status = "Accepted"

        out: dict[str, Any] = {
            "case_id": case_id,
            "status": status,
            "hidden": hidden,
            "visibility": "hidden" if hidden else "visible",
            "time_ms": elapsed_ms,
        }
        if not hidden:
            out.update(
                {
                    "input": _format_visible_input(case),
                    "expected_output": _format_visible_expected(expected),
                    "actual_output": (
                        f"<{call_error_name}>"
                        if call_error_name is not None
                        else sanitize_echo(raw, max_echo_chars)
                    ),
                }
            )
        return out

    try:
        cases: list[dict[str, Any]] = []
        for idx, case in enumerate(visible_cases):
            cases.append(_run_one(case, idx, hidden=False))

        hidden_passed = 0
        for idx, case in enumerate(hidden_cases):
            case_result = _run_one(case, idx, hidden=True)
            cases.append(case_result)
            if case_result["status"] == "Accepted":
                hidden_passed += 1

        score = full_score * hidden_passed / len(hidden_cases)
        print(
            f"隐藏用例通过 {hidden_passed}/{len(hidden_cases)}，得分 {score:.2f}",
            file=sys.stderr,
        )
        summary = (
            f"隐藏用例 {hidden_passed}/{len(hidden_cases)} 通过；可见用例 {len(visible_cases)} 条不计分"
            if visible_cases
            else f"隐藏用例 {hidden_passed}/{len(hidden_cases)} 通过"
        )
        writer.accept(score, details={"cases": cases, "summary": summary})
        return {
            "score": score,
            "passed": hidden_passed,
            "total": len(hidden_cases),
            "cases": cases,
        }
    finally:
        if owned_runner:
            active_runner.close()
