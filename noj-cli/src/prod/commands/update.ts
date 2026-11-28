/** `update` / `upgrade` 命令：版本升级接线。 */

import { hasFlag, optionalCount } from "../../util/args.ts";
import { update, type UpdateResult } from "../lifecycle.ts";
import { createDrainLifecycle } from "../lifecycle/drain.ts";
import { prodDeps, renderIOOf } from "./deps.ts";
import type { ProdCliDeps } from "./types.ts";

/** `update` / `upgrade`。 */
export async function runProdUpdate(
  dir: string,
  args: string[],
  deps: ProdCliDeps,
): Promise<UpdateResult> {
  const d = prodDeps(deps);
  // P1d：自动排空（--skip-drain 显式关闭；--drain-timeout 调 wait 超时）
  const skipDrain = hasFlag(args, "--skip-drain");
  const recover = hasFlag(args, "--recover");
  const drainTimeoutSecs = optionalCount(args, "--drain-timeout");

  return await update({
    dir,
    runner: d.runner,
    args,
    io: renderIOOf(deps),
    // `upgrade` 是别名，必须与 `update` 同样解析 --latest。
    latest: hasFlag(args, "--latest"),
    repository: d.processEnv["NOJ_UPDATE_REPOSITORY"],
    apiUrl: d.processEnv["NOJ_UPDATE_API_URL"],
    fetcher: deps.fetcher,
    processEnv: d.processEnv,
    now: deps.now?.(),
    // `--files-only` 语义的部署文件同步：缺省走 downloadReleaseFiles
    syncFiles: undefined,
    // 默认排空实现：docker compose run --rm --no-deps --entrypoint … core maintain …
    drain: skipDrain ? undefined : createDrainLifecycle({
      runner: d.runner,
      dockerBin: d.processEnv["NOJ_DEPLOY_DOCKER_BIN"],
    }),
    skipDrain,
    recover,
    drainTimeoutSecs,
  });
}
