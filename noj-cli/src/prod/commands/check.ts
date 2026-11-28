/** `check` 命令：生产配置与依赖校验。 */

import { prodDeps } from "./deps.ts";
import type { ProdCliDeps, ProdCliResult } from "./types.ts";

/** `check`：配置与依赖校验（复用 `lifecycle/steps.ts:prepareAndCheck` 六步） */
export async function runProdCheck(
  dir: string,
  _args: string[],
  deps: ProdCliDeps,
): Promise<ProdCliResult> {
  const d = prodDeps(deps);
  const { prepareAndCheck } = await import("../lifecycle/steps.ts");
  const prepared = await prepareAndCheck({
    dir,
    runner: d.runner,
    write: (text) => d.io.write(text + "\n"),
  });
  if (!prepared.ok) return { exitCode: 1, message: prepared.error };
  return { exitCode: 0, message: "生产配置检查通过" };
}
