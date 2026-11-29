// 帮助文本渲染：顶层帮助与生产命令帮助。

import { COMMANDS, renderCommandList } from "../commands.ts";

/** 生成某个子命令的用法文本（供 `<cmd> --help` 使用）。 */
export function renderCommandHelp(usage: string, body: string[]): string {
  return [`用法: ${usage}`, "", ...body, ""].join("\n");
}

/**
 * 生成顶层帮助文本（唯一事实源见 {@link renderCommandList}）。
 *
 * 命令清单已收敛到 `commands.ts`；此处只做委托，不再手写命令列表。
 */
export function printHelp(): string {
  // 把终端宽度传给渲染器，使窄终端下每行不溢出。
  // `COLUMNS` 缺失或非法时不限制宽度（保持既有行为）。
  const raw = Deno.env.get("COLUMNS");
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  const maxWidth = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  return renderCommandList(maxWidth === undefined ? {} : { maxWidth });
}

/** 生产命令的 CLI 侧帮助（#517 E12）。 */
export function renderProductionCommandHelp(command: string): string {
  // 摘要与子命令取自命令表（唯一事实源），不再另维护一份。
  const spec = COMMANDS.find((c) =>
    c.name === command || (c.aliases?.includes(command) ?? false)
  );
  const head = [spec?.summary ?? "生产命令"];
  if (spec !== undefined && spec.name !== command) {
    head.push(`（${command} 是 ${spec.name} 的别名）`);
  }
  const subs = spec?.subcommands ?? [];
  const width = Math.max(0, ...subs.map((sub) => sub.name.length));
  const subLines = subs.length === 0 ? [] : [
    "",
    "子命令:",
    ...subs.map((sub) => `  ${sub.name.padEnd(width)}  ${sub.summary}`),
  ];
  const updateFlags = command === "update" || command === "upgrade"
    ? [
      "",
      "update 常用选项:",
      "  --latest                 升级到最新稳定正式 Release",
      "  --skip-drain             跳过维护模式自动排空",
      "  --drain-timeout N        等待排空超时秒数",
      "  --recover                从上次未完成 checkpoint 恢复升级",
    ]
    : [];
  return renderCommandHelp(`noj-cli ${command} [选项]`, [
    ...head,
    ...subLines,
    "",
    "说明:",
    "  该命令需要完整的生产安装目录（含 docker-compose.prod.yml 与",
    "  .env.prod）。使用 --dir <path> 指定，或在安装目录内执行。",
    ...updateFlags,
  ]);
}
