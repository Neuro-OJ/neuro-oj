#!/usr/bin/env python3
"""评测入口（界面题）：选手参数已被平台注入 template.py，这里逐条调用 classify()。

界面题后端与代码题完全一致：Solution 容器运行「注入参数 + template.py」生成的脚本，
本脚本通过 SolutionRunner 调用其中的函数。
评分：以营销短信为正类计算 F1 × 100；选手侧错误计为该条判错，评测脚本自身的问题上抛。
"""

from __future__ import annotations

from pathlib import Path

from noj_evaluator_sdk import (
    SolutionRunner,
    USER_ERRORS,
    configure_logging,
    f1_score,
    load_jsonl,
    result,
)

configure_logging()

HIDDEN_PATH = Path(__file__).resolve().parent / "hidden.jsonl"


def main() -> None:
    cases = load_jsonl(HIDDEN_PATH)
    if not cases:
        raise RuntimeError("hidden.jsonl 为空，无法评分")

    runner = SolutionRunner()
    preds: list[int] = []
    details = []
    for case in cases:
        try:
            pred = runner.call("classify", case["text"]) is True
        except USER_ERRORS as exc:
            print(f"  [{case['id']}] 脚本出错: {type(exc).__name__}")
            pred = False
        preds.append(int(pred))
        details.append(
            {
                "case_id": case["id"],
                "status": "Accepted" if pred == case["spam"] else "WrongAnswer",
                "hidden": True,
                "visibility": "hidden",
            }
        )
    gold = [int(c["spam"]) for c in cases]
    score = 100.0 * f1_score(preds, gold)
    print(f"F1 = {score / 100:.4f}")
    result.accept(score, details={"cases": details, "summary": f"F1 = {score / 100:.4f}"})


if __name__ == "__main__":
    main()
