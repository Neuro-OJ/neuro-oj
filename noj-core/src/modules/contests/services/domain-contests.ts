import {
  contestClassrooms,
  setContestClassrooms,
} from "./classroom-contests.ts";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../../../shared/db/connection.ts";
import {
  contestParticipants,
  contestProblems,
  contests,
  domainMemberships,
  problems,
  users,
} from "../../../shared/db/schema.ts";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
} from "../../../shared/base/errors.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../access/contracts/cross-module/workspace_services_access.ts";
import {
  assertActiveInstanceAccount,
  workspaceAudit,
} from "../../access/index.ts";
import type {
  ContestType,
  CreateContestInput,
  UpdateContestInput,
} from "../types/contests.ts";
import {
  createContest,
  getContest,
  registerForContest,
  updateContest,
} from "./contests.ts";
import { loadDomainContest } from "./domain-access.ts";
import { resolveDomainContestProblems } from "./domain-problems.ts";
import {
  CONTEST_TIME_ISO_REGEX_SQL,
  endedWindowCondition,
  runningWindowCondition,
} from "./contest-window.ts";

/** 显式域比赛列表在计数及分页前过滤其他域和未获授权的邀请赛。 */
export async function listDomainContests(
  slug: string,
  actorId: string | null,
  query: {
    page: number;
    perPage: number;
    type?: ContestType;
    classroomId?: string;
    myClassrooms?: boolean;
    sort?: "recent" | "upcoming";
  },
) {
  const db = getDb(), workspace = await loadWorkspace(slug, actorId);
  const visible = and(
    eq(contests.domain_id, workspace.domain.id),
    query.type ? eq(contests.type, query.type) : undefined,
    query.classroomId || query.myClassrooms
      ? sql`EXISTS (
        SELECT 1 FROM classroom_contest_links l
        JOIN classrooms c ON c.id = l.classroom_id AND c.domain_id = l.domain_id
        WHERE l.contest_id = ${contests.id} AND l.domain_id = ${workspace.domain.id}
        AND c.status = 'active'
        ${
        query.classroomId ? sql`AND c.id::text = ${query.classroomId}` : sql``
      }
        ${
        query.myClassrooms
          ? sql`AND EXISTS (
            SELECT 1 FROM classroom_memberships cm
            JOIN domain_memberships dm ON dm.domain_id = cm.domain_id AND dm.user_id = cm.user_id
            WHERE cm.classroom_id = c.id AND cm.domain_id = c.domain_id
            AND cm.user_id = ${actorId} AND cm.role = 'student' AND cm.status = 'active'
            AND dm.status = 'active'
          )`
          : sql``
      }
      )`
      : undefined,
  );
  const startTimestamp = sql`CASE
    WHEN ${contests.start_time} ~ ${CONTEST_TIME_ISO_REGEX_SQL}
     AND pg_input_is_valid(${contests.start_time}, 'timestamptz')
    THEN ${contests.start_time}::timestamptz
  END`;
  const running = runningWindowCondition(
    contests.start_time,
    contests.end_time,
  );
  const ended = endedWindowCondition(contests.end_time);
  const orderBy = query.sort === "upcoming"
    ? [
      sql`CASE WHEN ${running} THEN 0 WHEN NOT (${ended}) THEN 1 ELSE 2 END ASC`,
      sql`CASE WHEN NOT (${ended}) THEN ${startTimestamp} END ASC NULLS LAST`,
      sql`CASE WHEN ${ended} THEN ${startTimestamp} END DESC NULLS LAST`,
      contests.id,
    ]
    : [desc(contests.start_time), contests.id];
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(contests).where(visible),
    db.select({ id: contests.id, revision: contests.revision }).from(contests)
      .where(visible).orderBy(...orderBy).limit(
        query.perPage,
      ).offset((query.page - 1) * query.perPage),
  ]);
  return {
    total: total.total,
    data: await Promise.all(
      rows.map(async (row) => ({
        ...await getContest(row.id, actorId ?? undefined),
        domain_id: workspace.domain.id,
        revision: row.revision,
        classrooms: await contestClassrooms(row.id),
      })),
    ),
  };
}

/** 比赛详情返回使用域，不暴露密码哈希或其他域身份。 */
export async function getDomainContest(
  slug: string,
  reference: string,
  actorId: string | null,
) {
  const access = await loadDomainContest(slug, reference, actorId);
  return {
    ...await getContest(access.contest.id, actorId ?? undefined),
    domain_id: access.domain.id,
    revision: access.contest.revision,
    can_manage: access.organizer,
    classrooms: await contestClassrooms(access.contest.id),
  };
}

/** 创建比赛与域题库授权校验同事务；资源编辑者可组织本域比赛。 */
export async function createDomainContest(
  slug: string,
  actorId: string,
  input: CreateContestInput,
) {
  return await getDb().transaction(async (tx) => {
    const workspace = await loadWorkspace(slug, actorId, {
      executor: tx,
      write: true,
      lock: "share",
    });
    assertWorkspacePermission(workspace.context, "contest:create");
    if (
      !Array.isArray(input.problems) || !input.problems.length ||
      input.problems.some((item) =>
        !item || typeof item !== "object" || typeof item.problem_id !== "string"
      )
    ) {
      throw new BadRequestError("比赛至少需要一道合法题目");
    }
    const selected = await resolveDomainContestProblems(
      tx,
      workspace.domain.id,
      input.problems.map((item) => item.problem_id),
      input.type,
    );
    const created = await createContest(
      { ...input, affect_global_ranking: false },
      actorId,
      true,
      {
        executor: tx,
        domainId: workspace.domain.id,
        versions: selected.versions,
        bindings: selected.bindingIds,
      },
    );
    await setContestClassrooms(
      tx,
      workspace.domain.id,
      created.id,
      actorId,
      input.classroom_ids ?? [],
    );
    await workspaceAudit(tx, actorId, workspace.domain.id, "domain.update", {
      operation: "contest.create",
      contest_id: created.id,
      type: created.type,
    });
    return {
      ...created,
      domain_id: workspace.domain.id,
      revision: 0,
      can_manage: true,
    };
  });
}

/** 草稿修改带 revision；开赛后不可改变赛制、题目集合、受理窗口或封榜规则。 */
export async function updateDomainContest(
  slug: string,
  reference: string,
  actorId: string,
  revision: number | null,
  input: UpdateContestInput,
) {
  return await getDb().transaction(async (tx) => {
    const access = await loadDomainContest(slug, reference, actorId, {
      executor: tx,
      write: true,
      manage: true,
    });
    if (revision === null) {
      throw new AppError(
        "需要 If-Match 比赛 revision",
        428,
        "REVISION_REQUIRED",
      );
    }
    const type = input.type ?? access.contest.type as ContestType;
    if (input.problems !== undefined) {
      if (
        !Array.isArray(input.problems) ||
        input.problems.some((p) =>
          !p || typeof p !== "object" || typeof p.problem_id !== "string"
        )
      ) {
        throw new BadRequestError("竞赛题目列表格式非法");
      }
    }
    const selected = input.problems
      ? await resolveDomainContestProblems(
        tx,
        access.domain.id,
        input.problems.map((p) => p.problem_id),
        type,
      )
      : null;
    // 遵循 Handbook §5.1 锁序：domains → problems（升序）→ contests。
    // 必须在锁定 contests FOR UPDATE 之前先按 ID 升序锁定既有与新增题目，
    // 避免与 updateContest 内部的 problems FOR SHARE 或策略变更事务产生 AB-BA 死锁（40P01）。
    const previousProblems = await tx.select({
      problem_id: contestProblems.problem_id,
    }).from(contestProblems).where(
      eq(contestProblems.contest_id, access.contest.id),
    );
    const hostProblemIds = [
      ...new Set([
        ...previousProblems.map((row) => row.problem_id),
        ...(input.problems ?? []).map((row) => row.problem_id.trim()),
      ]),
    ].filter(Boolean).sort();
    if (hostProblemIds.length) {
      await tx.select({ id: problems.id }).from(problems).where(
        inArray(problems.id, hostProblemIds),
      ).orderBy(problems.id).for("share");
    }
    const [current] = await tx.select().from(contests).where(
      eq(contests.id, access.contest.id),
    ).for("update");
    if (input.classroom_ids !== undefined) {
      if (Date.now() >= Date.parse(current.start_time)) {
        throw new BadRequestError("开赛后不能改变关联班级");
      }
      await setContestClassrooms(
        tx,
        access.domain.id,
        current.id,
        actorId,
        input.classroom_ids,
      );
    }
    if (current.revision !== revision) {
      throw new ConflictError("比赛已修改，请重新读取");
    }
    if (
      Date.now() >= Date.parse(current.start_time) &&
      [
        input.type,
        input.config,
        input.problems,
        input.start_time,
        input.end_time,
        input.freeze_start_time,
        input.freeze_duration_seconds,
        input.secrecy_enabled,
      ].some((v) => v !== undefined)
    ) {
      throw new ConflictError("开赛后不能修改赛制、题目、受理窗口或封榜规则");
    }
    const updated = await updateContest(
      current.id,
      { ...input, affect_global_ranking: false },
      true,
      {
        executor: tx,
        domainId: access.domain.id,
        versions: selected?.versions,
        bindings: selected?.bindingIds,
      },
    );
    await tx.update(contests).set({ revision: current.revision + 1 }).where(
      eq(contests.id, current.id),
    );
    await workspaceAudit(tx, actorId, access.domain.id, "domain.update", {
      operation: "contest.update",
      contest_id: current.id,
      revision: current.revision + 1,
    });
    return {
      ...updated,
      domain_id: access.domain.id,
      revision: current.revision + 1,
      can_manage: true,
    };
  });
}

/**
 * 域比赛的统一报名。
 *
 * 比赛不再有密码或邀请码：能否报名只由本域访问权（`contest:participate`）决定。
 * 报名不会把未入域的账号提升为域成员。
 */
export async function registerForDomainContest(
  slug: string,
  reference: string,
  actorId: string,
) {
  await getDb().transaction(async (tx) => {
    const access = await loadDomainContest(slug, reference, actorId, {
      executor: tx,
      write: true,
      lock: true,
      joining: true,
    });
    assertWorkspacePermission(access.context, "contest:participate");
    await registerForContest(access.contest.id, actorId, tx);
  });
}

/** 组织者批量加入只接受当前活跃域成员，不创建账号或暗中加入其他域。 */
export async function addDomainContestParticipants(
  slug: string,
  reference: string,
  actorId: string,
  userIds: string[],
) {
  if (
    !Array.isArray(userIds) || !userIds.length || userIds.length > 500 ||
    userIds.some((id) => typeof id !== "string" || !id)
  ) throw new BadRequestError("请选择 1–500 名域成员");
  return await getDb().transaction(async (tx) => {
    const access = await loadDomainContest(slug, reference, actorId, {
      executor: tx,
      write: true,
      manage: true,
      lock: true,
    });
    const ids = [...new Set(userIds)];
    const members = await tx.select({ id: users.id }).from(domainMemberships)
      .innerJoin(users, eq(users.id, domainMemberships.user_id)).where(and(
        eq(domainMemberships.domain_id, access.domain.id),
        eq(domainMemberships.status, "active"),
        inArray(users.id, ids),
      ));
    if (members.length !== ids.length) {
      throw new BadRequestError("名单包含非当前域成员或停用账号");
    }
    for (const member of members) {
      await assertActiveInstanceAccount(member.id, tx);
    }
    if (Date.now() >= Date.parse(access.contest.end_time)) {
      throw new ForbiddenError("比赛已结束，无法添加参赛者");
    }
    const inserted = await tx.insert(contestParticipants).values(
      ids.map((id) => ({
        contest_id: access.contest.id,
        user_id: id,
        registered_at: new Date().toISOString(),
      })),
    ).onConflictDoNothing().returning({ id: contestParticipants.user_id });
    await workspaceAudit(tx, actorId, access.domain.id, "domain.update", {
      operation: "contest.add_participants",
      contest_id: access.contest.id,
      user_ids: ids,
    });
    return inserted.length;
  });
}

/** 管理成员列表仅在组织端开放。 */
export async function listDomainContestParticipants(
  slug: string,
  reference: string,
  actorId: string,
) {
  const access = await loadDomainContest(slug, reference, actorId, {
    manage: true,
  });
  return await getDb().select({
    user_id: users.id,
    username: users.username,
    avatar_url: users.avatar_url,
    registered_at: contestParticipants.registered_at,
  }).from(contestParticipants)
    .innerJoin(users, eq(users.id, contestParticipants.user_id)).where(
      eq(contestParticipants.contest_id, access.contest.id),
    ).orderBy(contestParticipants.registered_at, users.id);
}

/** 移除参赛关系保留历史提交、正式成绩与审计。 */
export async function removeDomainContestParticipant(
  slug: string,
  reference: string,
  actorId: string,
  userId: string,
) {
  await getDb().transaction(async (tx) => {
    const access = await loadDomainContest(slug, reference, actorId, {
      executor: tx,
      write: true,
      manage: true,
      lock: true,
    });
    await tx.delete(contestParticipants).where(
      and(
        eq(contestParticipants.contest_id, access.contest.id),
        eq(contestParticipants.user_id, userId),
      ),
    );
    await workspaceAudit(tx, actorId, access.domain.id, "domain.update", {
      operation: "contest.remove_participant",
      contest_id: access.contest.id,
      user_id: userId,
    });
  });
}
