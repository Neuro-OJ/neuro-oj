import { and, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  ForbiddenError,
  NotFoundError,
} from "../../../../shared/base/errors.ts";
import { getDb } from "../../../../shared/db/connection.ts";
import type { Executor } from "../../../../shared/db/executor.ts";
import type { DbTx } from "../../../../shared/db/executor.ts";
import {
  domainProblemBindings,
  domains,
  problems,
  problemVersions,
} from "../../../../shared/db/schema.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../../access/contracts/cross-module/workspace_services_access.ts";
import {
  guestActor,
  userActorFromAuthenticatedId,
} from "../../../../shared/access/actor.ts";
import { loadWorkspaceTx } from "../../../access/policy.ts";
import { loadPublicContestSecrecy } from "../../../contests/contracts/read.ts";
import {
  loadDomainProblemProtection,
  verifyContestAccess,
} from "../../../access/contest-policy.ts";
import {
  domainProblemReference,
  parseDomainProblemReference,
} from "./problem-reference.ts";

function isDbTx(executor: Executor): executor is DbTx {
  return "rollback" in executor && "setTransaction" in executor &&
    "nestedIndex" in executor;
}

export function legacyWorkspaceFromAccess(
  result: Awaited<ReturnType<typeof loadWorkspaceTx>>,
) {
  return {
    domain: result.domain,
    membership: result.membership,
    platformAdmin: result.platformAdmin,
    context: {
      domainId: result.context.domainId,
      domainSlug: result.context.domainSlug,
      actorId: result.context.actor.kind === "user"
        ? result.context.actor.userId
        : null,
      platformPermissions: result.context.platformPermissions,
      domainPermissions: result.context.domainPermissions,
      domainRevision: result.context.domainRevision,
    },
  };
}

/** 内部资源事实解析；返回值不得直接作为公开 API DTO，内容仍须统一裁剪。 */
export async function resolveDomainProblem(
  slug: string,
  reference: string,
  actorId: string | null,
  options: {
    executor?: Executor;
    write?: boolean;
    rejudge?: boolean;
    contestId?: string;
    versionId?: string;
    domainLock?: "share";
  } = {},
) {
  const executor = options.executor ?? getDb();
  const workspace = isDbTx(executor)
    ? legacyWorkspaceFromAccess(
      await loadWorkspaceTx(
        executor,
        slug,
        actorId ? userActorFromAuthenticatedId(actorId) : guestActor(),
        {
          write: options.write || options.rejudge,
          lock: options.domainLock ?? (options.write || options.rejudge),
        },
      ),
    )
    : await loadWorkspace(slug, actorId, {
      executor,
      write: options.write || options.rejudge,
    });
  return await resolveDomainProblemInWorkspace(workspace, reference, {
    ...options,
    executor,
  });
}

/** 同一事务复用已解析的使用域身份，源题、共享与版本仍逐资源读取。 */
export async function resolveDomainProblemInWorkspace(
  workspace: Awaited<ReturnType<typeof loadWorkspace>>,
  reference: string,
  options: {
    executor: Executor;
    write?: boolean;
    rejudge?: boolean;
    contestId?: string;
    versionId?: string;
  },
) {
  const executor = options.executor;
  const actorId = workspace.context.actorId;
  const parsed = parseDomainProblemReference(reference);
  if (options.rejudge) {
    assertWorkspacePermission(workspace.context, "submission:rejudge");
  } else if (options.write) {
    assertWorkspacePermission(workspace.context, "submission:create");
  }
  const sourceDomains = alias(domains, "source_domains");
  const [row] = await executor.select({
    binding: domainProblemBindings,
    problem: problems,
    source: sourceDomains,
  }).from(domainProblemBindings)
    .innerJoin(problems, eq(problems.id, domainProblemBindings.problem_id))
    .innerJoin(sourceDomains, eq(sourceDomains.id, problems.domain_id))
    .where(
      and(
        eq(domainProblemBindings.domain_id, workspace.domain.id),
        eq(problems.number, parsed.number),
        isNull(domainProblemBindings.disabled_at),
        parsed.sourceSlug
          ? eq(sourceDomains.slug, parsed.sourceSlug)
          : eq(problems.domain_id, workspace.domain.id),
      ),
    );
  if (!row) throw new NotFoundError("域题库中不存在此题");
  if (row.source.id !== workspace.domain.id) {
    throw new NotFoundError("请先将题目独立复制到当前域");
  }
  const contestAccess = options.contestId
    ? await verifyContestAccess(
      actorId ? userActorFromAuthenticatedId(actorId) : guestActor(),
      options.contestId,
      row.problem.id,
      {
        domainId: workspace.domain.id,
        ...(isDbTx(executor) ? { executor } : {}),
      },
    )
    : null;
  if (
    contestAccess &&
    (!contestAccess.allowed || options.write && !contestAccess.running)
  ) throw new NotFoundError("此赛题不可作答");
  {
    if (!row.problem.latest_version_id) throw new NotFoundError("此题尚未发布");
    const editable = workspace.platformAdmin ||
      workspace.context.domainPermissions.has("problem:write_any");
    const protection = await loadPublicContestSecrecy(
      row.problem.id,
      executor,
      row.source.id,
    );
    if (
      !options.rejudge && protection.length && !contestAccess?.allowed &&
      (!editable || options.write)
    ) {
      throw new ForbiddenError(
        "此题受比赛保护，请在开赛后报名并从比赛入口作答",
        "CONTEST_PROBLEM_RESTRICTED",
        { contests: protection },
      );
    }
  }
  const answerVersionId = contestAccess?.pinnedVersionId ??
    (row.problem.effective_version_mode === "exact"
      ? row.problem.required_version_id
      : row.problem.latest_version_id);
  const versionId = contestAccess
    ? answerVersionId
    : options.versionId ?? answerVersionId;
  const [version] = versionId
    ? await executor.select().from(problemVersions).where(
      and(
        eq(problemVersions.id, versionId),
        eq(problemVersions.problem_id, row.problem.id),
      ),
    )
    : [];
  if (!version) throw new NotFoundError("题目作答版本不可用");
  return {
    ...workspace,
    ...row,
    binding: {
      ...row.binding,
      effective_version_mode: row.problem.effective_version_mode as
        | "any"
        | "exact",
      required_version_id: row.problem.required_version_id,
    },
    version,
    answerVersionId,
    reference: domainProblemReference(
      { ...row.problem, domain_id: row.source.id },
      row.source.slug,
      workspace.domain.id,
    ),
  };
}

/**
 * 批量解析同一工作空间内的多道题目引用（如题单保存最多 200 题），
 * 用 3 次集合查询替代 N 次 `loadWorkspace` + 逐题查库，避免事务内持锁 N+1。
 */
export async function resolveDomainProblemsInWorkspace(
  workspace: Awaited<ReturnType<typeof loadWorkspace>>,
  references: readonly string[],
  options: { executor: Executor },
) {
  if (references.length === 0) return [];
  const executor = options.executor;
  const parsedList = references.map((reference) =>
    parseDomainProblemReference(reference)
  );
  const numbers = [...new Set(parsedList.map((p) => p.number))];
  const sourceDomains = alias(domains, "source_domains");
  const rows = await executor.select({
    binding: domainProblemBindings,
    problem: problems,
    source: sourceDomains,
  }).from(domainProblemBindings)
    .innerJoin(problems, eq(problems.id, domainProblemBindings.problem_id))
    .innerJoin(sourceDomains, eq(sourceDomains.id, problems.domain_id))
    .where(and(
      eq(domainProblemBindings.domain_id, workspace.domain.id),
      inArray(problems.number, numbers),
      isNull(domainProblemBindings.disabled_at),
    ));

  const bySlugNumber = new Map<string, (typeof rows)[number]>();
  const byOwnNumber = new Map<number, (typeof rows)[number]>();
  for (const row of rows) {
    bySlugNumber.set(`${row.source.slug}:${row.problem.number}`, row);
    if (row.problem.domain_id === workspace.domain.id) {
      byOwnNumber.set(row.problem.number, row);
    }
  }

  const matched = parsedList.map((parsed) => {
    const row = parsed.sourceSlug
      ? bySlugNumber.get(`${parsed.sourceSlug}:${parsed.number}`)
      : byOwnNumber.get(parsed.number);
    if (!row) throw new NotFoundError("域题库中不存在此题");
    if (row.source.id !== workspace.domain.id) {
      throw new NotFoundError("请先将题目独立复制到当前域");
    }
    if (!row.problem.latest_version_id) {
      throw new NotFoundError("此题尚未发布");
    }
    return row;
  });

  const editable = workspace.platformAdmin ||
    workspace.context.domainPermissions.has("problem:write_any");
  if (!editable) {
    const problemIds = [...new Set(matched.map((r) => r.problem.id))];
    const protectionMap = await loadDomainProblemProtection(
      workspace.domain.id,
      problemIds,
      executor,
    );
    for (const row of matched) {
      const protection = protectionMap.get(row.problem.id);
      if (protection && protection.length > 0) {
        throw new ForbiddenError(
          "此题受比赛保护，请在开赛后报名并从比赛入口作答",
          "CONTEST_PROBLEM_RESTRICTED",
          { contests: protection },
        );
      }
    }
  }

  const answerVersionIds = matched.map((row) =>
    row.problem.effective_version_mode === "exact"
      ? row.problem.required_version_id
      : row.problem.latest_version_id
  );
  const uniqueVersionIds = [
    ...new Set(answerVersionIds.filter((id): id is string => !!id)),
  ];
  const versionRows = uniqueVersionIds.length > 0
    ? await executor.select().from(problemVersions).where(
      inArray(problemVersions.id, uniqueVersionIds),
    )
    : [];
  const versionByKey = new Map(
    versionRows.map((v) => [`${v.problem_id}\0${v.id}`, v]),
  );

  return matched.map((row, index) => {
    const answerVersionId = answerVersionIds[index] ?? null;
    const version = answerVersionId
      ? versionByKey.get(`${row.problem.id}\0${answerVersionId}`)
      : undefined;
    if (!version) throw new NotFoundError("题目作答版本不可用");
    return {
      ...workspace,
      ...row,
      binding: {
        ...row.binding,
        effective_version_mode: row.problem.effective_version_mode as
          | "any"
          | "exact",
        required_version_id: row.problem.required_version_id,
      },
      version,
      answerVersionId,
      reference: domainProblemReference(
        { ...row.problem, domain_id: row.source.id },
        row.source.slug,
        workspace.domain.id,
      ),
    };
  });
}
