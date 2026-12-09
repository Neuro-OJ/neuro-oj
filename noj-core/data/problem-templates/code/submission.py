"""参考解答（满分）。pack 时强制排除，仅用于本地 noj-cli problem test。"""

import json


def solve(input_str: str) -> str:
    nums = json.loads(input_str)["nums"]
    return json.dumps({"sum": sum(nums), "max": max(nums) if nums else None})
