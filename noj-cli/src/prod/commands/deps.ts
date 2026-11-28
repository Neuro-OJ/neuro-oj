/** 生产命令的依赖装配与输出通道构造（`prodDeps`、`renderIOOf`）。 */

import type { CommandRunner } from "../../runtime/command.ts";
import { realRunner } from "../../runtime/command.ts";
import { realIO } from "../../tui/io.ts";
import type { PromptIO } from "../../tui/io.ts";
import type { ProdCliDeps } from "./types.ts";

/** 装配公共依赖（缺省值即生产路径）。 */
export function prodDeps(deps: ProdCliDeps): {
  runner: CommandRunner;
  io: PromptIO;
  isTty: () => boolean;
  processEnv: Record<string, string>;
} {
  return {
    runner: deps.runner ?? realRunner(),
    io: deps.io ?? realIO(),
    isTty: deps.isTty ?? (() => Deno.stdin.isTerminal()),
    processEnv: deps.processEnv ?? Deno.env.toObject(),
  };
}

/** 把 `RenderIO` 从注入的 out/err 构造出来（未注入即缺省，由 render 层直写进程流）。 */
export function renderIOOf(
  deps: ProdCliDeps,
): import("../../output/render.ts").RenderIO {
  const io: import("../../output/render.ts").RenderIO = {};
  if (deps.out !== undefined) io.stdout = deps.out;
  if (deps.err !== undefined) io.stderr = deps.err;
  return io;
}
