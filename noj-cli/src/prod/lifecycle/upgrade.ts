/**
 * 生产升级编排。
 *
 * 与生命周期命令共享 `lifecycle.ts` 的目标配置和前置校验，但将升级的
 * checkpoint、迁移和排空逻辑单独放置，避免生命周期入口继续膨胀。
 */
import { basename, dirname, join } from "@std/path";
import { downloadReleaseFiles, RELEASE_FILES } from "../bootstrap.ts";
import {
  composePull,
  composeRun,
  PROD_COMPOSE_FILE,
  PROD_ENV_FILE,
} from "../compose.ts";
import { sha256Hex } from "../../util/hash.ts";
import { resolveLatestReleaseTag } from "../release.ts";
import {
  advanceUpgradeState,
  createUpgradeState,
  upgradeStatePath,
  writeUpgradeState,
} from "../upgrade-state.ts";
import type { UpgradeCandidateFile, UpgradeState } from "../upgrade-state.ts";
import { emitHuman } from "../../output/render.ts";
import {
  composeOutputText,
  runComposeSub,
  WAIT_FAILURE_HINT,
  waitForStack,
} from "./steps.ts";
import { drainAfterUpgrade, drainBeforeUpgrade } from "./drain.ts";
import { resolveTargetConfig } from "./target.ts";
import { prepareLifecycle } from "./services.ts";
import type { ResolvedTargetConfig } from "./target.ts";
import type { LifecycleContext } from "./context.ts";
import type { UpdateOptions, UpdateSyncContext } from "./update.ts";

/** `--latest`：解析最新稳定 Release 的目标版本。 */
export async function resolveLatestTarget(
  opts: UpdateOptions,
): Promise<string> {
  return await resolveLatestReleaseTag({
    repository: opts.repository,
    apiUrl: opts.apiUrl,
    fetcher: opts.fetcher,
  });
}

/** 同步 compose 与环境模板资产。 */
export async function runUpdateSync(
  opts: UpdateOptions,
  context: UpdateSyncContext,
): Promise<void> {
  if (opts.syncFiles !== undefined) {
    await opts.syncFiles(context);
    return;
  }
  await downloadReleaseFiles({
    repository: context.repository,
    ref: context.ref,
    targetDir: context.dir,
    overwrite: true,
    fetcher: opts.fetcher,
  });
}

/** 只读预检旧库能否升级；失败时旧应用仍在运行，不进入排空。 */
async function runUpgradePrecheck(
  opts: UpdateOptions,
  ctx: LifecycleContext,
  target: ResolvedTargetConfig,
): Promise<string | null> {
  const result = await composeRun(
    opts.runner,
    target.composeOptions,
    "check-upgrade",
  );
  const text = composeOutputText(result);
  if (text !== "") emitHuman(text, ctx.io);
  if (!Array.isArray(result) && result.code !== 0) {
    return "数据库升级预检失败：" +
      (result.stderr.trim() || `docker compose 退出码 ${result.code}`);
  }
  return null;
}

/** 显式执行 Core → Gateway 一次性迁移，迁移成功后才启动目标栈。 */
async function runUpdateMigrations(
  opts: UpdateOptions,
  ctx: LifecycleContext,
  target: ResolvedTargetConfig,
): Promise<string | null> {
  if (opts.migrate !== undefined) {
    await opts.migrate({ dir: ctx.dir, target });
    return null;
  }
  const services = ["core", "ui", "llm-gateway", "nginx"];
  if (target.judge) services.splice(2, 0, "judge");
  const stopped = await runComposeSub(opts.runner, target.composeOptions, [
    "stop",
    ...services,
  ]);
  const stoppedText = composeOutputText(stopped);
  if (stoppedText !== "") emitHuman(stoppedText, ctx.io);
  if (!Array.isArray(stopped) && stopped.code !== 0) {
    return "停止旧应用服务以执行迁移失败：" +
      (stopped.stderr.trim() || `docker compose 退出码 ${stopped.code}`);
  }
  for (const service of ["migrate", "gateway-migrate"]) {
    const migration = await composeRun(
      opts.runner,
      target.composeOptions,
      service,
    );
    const migrationText = composeOutputText(migration);
    if (migrationText !== "") emitHuman(migrationText, ctx.io);
    if (!Array.isArray(migration) && migration.code !== 0) {
      return `${service} 迁移失败：${
        migration.stderr.trim() || `docker compose 退出码 ${migration.code}`
      }`;
    }
  }
  return null;
}

export interface UpgradeOutcome {
  error: string | null;
  drainExitError?: string | null;
  checkpointPath?: string;
  /** 候选发布文件与环境配置已在排空后、迁移前提交到安装目录。 */
  filesCommitted?: boolean;
}

const RELEASE_DOTFILE_TARGETS: ReadonlySet<string> = new Set(
  RELEASE_FILES.map((file) => file.target).filter((name) =>
    name.startsWith(".")
  ),
);

/** 计算暂存目录内候选发布文件摘要；保留已知点文件发布目标（如 `.env.prod.example`），忽略隐藏临时文件与子目录。 */
export async function digestCandidateFiles(
  dir: string,
): Promise<UpgradeCandidateFile[]> {
  const files: UpgradeCandidateFile[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile) continue;
    if (
      entry.name.startsWith(".") && !RELEASE_DOTFILE_TARGETS.has(entry.name)
    ) {
      continue;
    }
    const bytes = await Deno.readFile(join(dir, entry.name));
    files.push({ name: entry.name, sha256: await sha256Hex(bytes) });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

/** 原子写入单个文件：先写同目录临时文件再 rename，避免半截内容。 */
export async function replaceFileAtomic(
  source: string,
  target: string,
): Promise<void> {
  const tmp = join(
    dirname(target),
    `.${basename(target)}.tmp-${crypto.randomUUID()}`,
  );
  try {
    await Deno.copyFile(source, tmp);
    await Deno.rename(tmp, target);
  } catch (error) {
    await Deno.remove(tmp).catch(() => {});
    throw error;
  }
}

interface CommittedCandidateFile {
  name: string;
  hadOriginal: boolean;
}

/** 逐个原子替换安装目录内的候选文件，并记录实际已写入列表与原文件存在标记，避免部分失败回滚误删未触及文件。 */
async function commitCandidateFiles(
  installDir: string,
  stagedDir: string,
  files: UpgradeCandidateFile[],
  backupDir: string,
  committed: CommittedCandidateFile[],
): Promise<void> {
  await Deno.mkdir(backupDir, { recursive: true });
  for (const file of files) {
    const target = join(installDir, file.name);
    let hadOriginal = false;
    try {
      await Deno.copyFile(target, join(backupDir, file.name));
      hadOriginal = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await replaceFileAtomic(join(stagedDir, file.name), target);
    committed.push({ name: file.name, hadOriginal });
  }
}

/** 仅回滚本次实际已改动的候选文件；未触及的原文件绝不删除。 */
async function restoreCandidateFiles(
  installDir: string,
  backupDir: string,
  committed: CommittedCandidateFile[],
): Promise<void> {
  for (const file of [...committed].reverse()) {
    const target = join(installDir, file.name);
    if (!file.hadOriginal) {
      await Deno.remove(target).catch(() => {});
      continue;
    }
    await replaceFileAtomic(join(backupDir, file.name), target);
  }
}

/** 升级编排：拉取镜像、预检、排空、提交、迁移、启动和 checkpoint 顺序固定。 */
export async function upgradeWith(
  opts: UpdateOptions,
  ctx: LifecycleContext,
  stagedEnvFile?: string,
  stagedFilesDir?: string,
): Promise<UpgradeOutcome> {
  const prepared = await prepareLifecycle(ctx, opts);
  if (!prepared.ok) return { error: prepared.error };

  const plan = await resolveTargetConfig(
    prepared,
    stagedEnvFile,
    stagedFilesDir === undefined
      ? undefined
      : join(stagedFilesDir, PROD_COMPOSE_FILE),
  );
  if (!plan.ok) {
    ctx.error(plan.error);
    return { error: plan.error };
  }
  const target = plan.target;

  const checkpointPath = opts.upgradeStatePath ?? upgradeStatePath(ctx.dir);
  let filesCommitted = false;
  let checkpoint: UpgradeState;
  try {
    checkpoint = createUpgradeState({
      runId: crypto.randomUUID(),
      from: prepared.env["NOJ_VERSION"] ?? "",
      to: target.version,
      now: opts.now,
    });
    await writeUpgradeState(checkpointPath, checkpoint);
  } catch (error) {
    const message = `无法创建升级 checkpoint：${(error as Error).message}`;
    ctx.error(message);
    return { error: message };
  }

  const checkpointAdvance = async (
    phase: UpgradeState["phase"],
    patch: Partial<
      Pick<
        UpgradeState,
        | "error"
        | "files"
        | "files_staged_dir"
        | "migration_started"
      >
    > = {},
  ): Promise<void> => {
    checkpoint = advanceUpgradeState(
      checkpoint,
      phase,
      patch,
      opts.now ?? new Date(),
    );
    await writeUpgradeState(checkpointPath, checkpoint);
  };
  const checkpointFailure = async (
    error: string,
  ): Promise<UpgradeOutcome> => {
    try {
      if (checkpoint.phase !== "failed") {
        checkpoint = advanceUpgradeState(
          checkpoint,
          "failed",
          { error },
          opts.now ?? new Date(),
        );
        await writeUpgradeState(checkpointPath, checkpoint);
      }
    } catch (stateError) {
      ctx.error(
        `升级失败且无法写入 checkpoint：${(stateError as Error).message}`,
      );
    }
    ctx.error(error);
    return { error, checkpointPath, filesCommitted };
  };

  emitHuman("\n== 拉取目标版本镜像 ==\n", ctx.io);
  const pulled = await composePull(opts.runner, target.composeOptions);
  const pullText = composeOutputText(pulled);
  if (pullText !== "") emitHuman(pullText, ctx.io);
  if (!Array.isArray(pulled) && pulled.code !== 0) {
    return await checkpointFailure(
      "拉取生产镜像失败：" +
        (pulled.stderr.trim() || `docker compose 退出码 ${pulled.code}`),
    );
  }
  await checkpointAdvance("pulled");

  const precheckError = await runUpgradePrecheck(opts, ctx, target);
  if (precheckError !== null) {
    return await checkpointFailure(precheckError);
  }

  await checkpointAdvance("draining");
  const drainError = await drainBeforeUpgrade(opts, target, ctx);
  if (drainError !== null) {
    return await checkpointFailure(drainError);
  }

  // 排空之后、迁移之前提交候选文件与环境配置：此阶段失败时迁移尚未开始，
  // 可以整组恢复旧文件并退出维护模式；一旦开始迁移就不再自动回退。
  await checkpointAdvance("committing");
  let candidateFiles: UpgradeCandidateFile[] = [];
  try {
    candidateFiles = stagedFilesDir === undefined
      ? []
      : await digestCandidateFiles(stagedFilesDir);
  } catch (error) {
    const drainExit = await drainAfterUpgrade(opts, target, ctx);
    return await checkpointFailure(
      `读取候选发布文件失败：${(error as Error).message}` +
        (drainExit === null ? "" : `；${drainExit}`),
    );
  }
  await checkpointAdvance("committing", {
    files: candidateFiles,
    files_staged_dir: stagedFilesDir ?? null,
  });
  const candidateBackupDir = join(
    ctx.dir,
    `.upgrade-backup-${checkpoint.run_id}`,
  );
  const envTarget = join(ctx.dir, PROD_ENV_FILE);
  const envBackup = join(candidateBackupDir, PROD_ENV_FILE);
  let envBackedUp = false;
  const committedCandidates: CommittedCandidateFile[] = [];
  try {
    if (stagedFilesDir !== undefined) {
      await commitCandidateFiles(
        ctx.dir,
        stagedFilesDir,
        candidateFiles,
        candidateBackupDir,
        committedCandidates,
      );
    }
    if (stagedEnvFile !== undefined) {
      await Deno.mkdir(candidateBackupDir, { recursive: true });
      try {
        await Deno.copyFile(envTarget, envBackup);
        envBackedUp = true;
      } catch (copyErr) {
        if (!(copyErr instanceof Deno.errors.NotFound)) throw copyErr;
      }
      await replaceFileAtomic(stagedEnvFile, envTarget);
      await Deno.chmod(envTarget, 0o600);
    }
    filesCommitted = stagedFilesDir !== undefined ||
      stagedEnvFile !== undefined;
  } catch (error) {
    let note = "；已恢复旧发布文件";
    if (envBackedUp) {
      try {
        await replaceFileAtomic(envBackup, envTarget);
        await Deno.chmod(envTarget, 0o600);
      } catch (restoreErr) {
        note = `；恢复旧环境文件失败：${
          (restoreErr as Error).message
        }（旧文件备份在 ${candidateBackupDir}）`;
      }
    }
    if (committedCandidates.length > 0) {
      try {
        await restoreCandidateFiles(
          ctx.dir,
          candidateBackupDir,
          committedCandidates,
        );
      } catch (restoreError) {
        note = `；恢复旧发布文件失败：${
          (restoreError as Error).message
        }（旧文件备份在 ${candidateBackupDir}）`;
      }
    }
    const drainExit = await drainAfterUpgrade(opts, target, ctx);
    return await checkpointFailure(
      `提交候选发布文件失败：${(error as Error).message}${note}` +
        (drainExit === null ? "" : `；${drainExit}`),
    );
  }

  // 提交成功后切回安装目录正式文件路径，避免后续迁移与 compose up 引用将被清理的临时 staging 文件。
  const activeTarget = filesCommitted
    ? {
      ...target,
      composeOptions: {
        ...target.composeOptions,
        composeFile: prepared.composeFile,
        envFile: prepared.envFile,
      },
    }
    : target;

  // 迁移一旦开始，失败后不得自动回退旧程序：先落盘标记再执行迁移。
  // 候选文件已提交到安装目录，暂存目录不再需要保留；清空指针避免 --recover
  // 误以为还能复用一份已被消费的暂存副本。
  await checkpointAdvance("migrating", {
    migration_started: true,
    files_staged_dir: null,
  });
  let migrationError: string | null;
  try {
    migrationError = await runUpdateMigrations(opts, ctx, activeTarget);
  } catch (error) {
    migrationError = (error as Error).message;
  }
  if (migrationError !== null) {
    return await checkpointFailure(migrationError);
  }

  const wait = await waitForStack(
    opts.runner,
    activeTarget.composeOptions,
    (text) => emitHuman(text, ctx.io),
  );
  if (!wait.ok) {
    let error = wait.error ?? WAIT_FAILURE_HINT;
    const drainExitError = await drainAfterUpgrade(opts, activeTarget, ctx);
    if (drainExitError !== null) {
      ctx.error(drainExitError);
      error += "\n" + drainExitError;
    }
    return await checkpointFailure(error);
  }
  await checkpointAdvance("started");

  const drainExitError = await drainAfterUpgrade(opts, activeTarget, ctx);
  if (drainExitError !== null) {
    await checkpointFailure(drainExitError);
  }
  // 只有文件、配置、服务健康与退出维护全部成功才清理旧文件备份。
  if (filesCommitted && drainExitError === null) {
    await Deno.remove(candidateBackupDir, { recursive: true }).catch(() => {});
  }
  return {
    error: null,
    drainExitError,
    checkpointPath,
    filesCommitted,
  };
}
