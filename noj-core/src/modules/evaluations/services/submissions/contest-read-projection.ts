import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../../../../shared/db/connection.ts";
import {
  contestParticipants,
  contests,
  domains,
} from "../../../../shared/db/schema.ts";
import { loadWorkspace } from "../../../access/contracts/cross-module/workspace_services_access.ts";
import type { ContestType } from "../../../contests/types/contests.ts";
import { applySubmissionProjection } from "./submission-projection.ts";

/** 批量读取当前赛制与参赛关系，列表、详情共用，避免逐条查询比赛。 */
export async function projectContestSubmissionReads<
  T extends {
    contest_id: string | null;
    user_id: string;
    id: string;
    problem_id: string;
  },
>(
  rows: readonly T[],
  viewerId: string | null,
  platformAdmin = false,
): Promise<T[]> {
  const ids = [
    ...new Set(rows.flatMap((r) => r.contest_id ? [r.contest_id] : [])),
  ];
  if (platformAdmin || !ids.length) return [...rows];
  const db = getDb();
  const contestRows = await db.select().from(contests).where(
    inArray(contests.id, ids),
  );
  const now = Date.now();
  const isRunning = (c: typeof contestRows[number]) =>
    Date.parse(c.start_time) <= now && now < Date.parse(c.end_time);
  const runningContests = contestRows.filter(isRunning);
  const hasEndedOwnerRow = viewerId !== null &&
    rows.some((row) =>
      row.contest_id !== null && row.user_id === viewerId &&
      contestRows.some((c) => c.id === row.contest_id && !isRunning(c))
    );
  // 若既无进行中比赛，也无查看者本人已结束比赛提交，则无需查询参赛关系与域权限。
  if (runningContests.length === 0 && !hasEndedOwnerRow) return [...rows];

  const relevantContests = contestRows.filter((c) =>
    isRunning(c) ||
    (viewerId !== null &&
      rows.some((r) => r.contest_id === c.id && r.user_id === viewerId))
  );
  const runningIds = runningContests.map((c) => c.id);
  const domainIds = [
    ...new Set(
      relevantContests.flatMap((c) => c.domain_id ? [c.domain_id] : []),
    ),
  ];
  const [memberships, domainRows] = await Promise.all([
    viewerId && runningIds.length
      ? db.select({ id: contestParticipants.contest_id })
        .from(contestParticipants).where(
          and(
            inArray(contestParticipants.contest_id, runningIds),
            eq(contestParticipants.user_id, viewerId),
          ),
        )
      : Promise.resolve([]),
    domainIds.length
      ? db.select({ id: domains.id, slug: domains.slug }).from(domains)
        .where(inArray(domains.id, domainIds))
      : Promise.resolve([]),
  ]);
  const joined = new Set(memberships.map((r) => r.id));
  const byId = new Map(relevantContests.map((c) => [c.id, c]));
  const workspaces = new Map(
    await Promise.all(
      domainRows.map(async (domain) =>
        [domain.id, await loadWorkspace(domain.slug, viewerId)] as const
      ),
    ),
  );
  return rows.map((row) => {
    const contest = row.contest_id ? byId.get(row.contest_id) : null;
    if (!contest) return row;
    const running = isRunning(contest);
    const organizer = contest.domain_id
      ? (() => {
        const workspace = workspaces.get(contest.domain_id!);
        return !!workspace &&
          (workspace.platformAdmin ||
            workspace.context.domainPermissions.has("contest:manage") ||
            viewerId === contest.created_by &&
              workspace.context.domainPermissions.has(
                "contest:manage_own",
              ));
      })()
      : viewerId !== null && contest.created_by === viewerId;
    // 已结束比赛只对提交者本人（非组织者）做竞赛投影，剥离隐藏用例与原始评测输出；
    // 赛后列表等非提交者读路径维持公开元信息。
    if (!running && (organizer || row.user_id !== viewerId)) {
      return row;
    }
    return applySubmissionProjection(
      row as unknown as Record<string, unknown>,
      {
        viewerId,
        isAdmin: false,
        isOwner: row.user_id === viewerId,
        contest: {
          running,
          participant: running ? joined.has(contest.id) : true,
          organizer,
          type: contest.type as ContestType,
        },
      },
    ) as unknown as T;
  });
}
