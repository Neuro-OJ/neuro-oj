import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import {
  getContestRankingSnapshotByVersion,
  getLatestContestRankingSnapshot,
  type KaggleRankingRow,
  listContestRankingSnapshots,
  loadDomainContest,
  partitionClassroomRanking,
} from "../../modules/contests/index.ts";

export interface ContestFinalRankingServiceDeps {
  loadContest?: typeof loadDomainContest;
  getLatestSnapshot?: (
    contestId: string,
  ) => Promise<
    | Awaited<ReturnType<typeof getLatestContestRankingSnapshot>>
    | null
    | undefined
  >;
  getSnapshotByVersion?: typeof getContestRankingSnapshotByVersion;
  listSnapshots?: typeof listContestRankingSnapshots;
  partitionClassroom?: typeof partitionClassroomRanking;
}

const MAX_PG_INT4 = 2_147_483_647;

/** 解析正式成绩版本查询参数 `version`，缺省返回 `undefined`（读取最新版本）。 */
export function parseOfficialRankingVersion(
  raw: string | undefined,
): number | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new BadRequestError("正式成绩版本号必须是正整数");
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PG_INT4) {
    throw new BadRequestError("正式成绩版本号必须是合法范围内的正整数");
  }
  return parsed;
}

/** 正式快照读取遵循比赛榜单可见性，支持按版本号切换，后续重测不改写已发布版本。 */
export async function getDomainContestFinalRanking(
  slug: string,
  reference: string,
  actorId: string | null,
  classroomId?: string,
  version?: number,
  deps: ContestFinalRankingServiceDeps = {},
) {
  const loadContest = deps.loadContest ?? loadDomainContest;
  const getLatest = deps.getLatestSnapshot ?? getLatestContestRankingSnapshot;
  const getByVersion = deps.getSnapshotByVersion ??
    getContestRankingSnapshotByVersion;
  const listSnapshots = deps.listSnapshots ?? listContestRankingSnapshots;
  const partition = deps.partitionClassroom ?? partitionClassroomRanking;

  const access = await loadContest(slug, reference, actorId);
  if (!access.organizer && access.contest.ranking_visibility === "hidden") {
    throw new NotFoundError("竞赛排名不可见");
  }
  if (
    !access.organizer && access.contest.ranking_visibility === "participants" &&
    !access.registered
  ) {
    throw new ForbiddenError("仅参赛者可查看正式成绩");
  }

  const [snapshot, allSnapshots] = await Promise.all([
    version === undefined
      ? getLatest(access.contest.id)
      : getByVersion(access.contest.id, version),
    listSnapshots(access.contest.id),
  ]);
  if (!snapshot) {
    throw new NotFoundError(
      version === undefined
        ? "尚未发布正式成绩"
        : `正式成绩第 ${version} 版不存在`,
    );
  }

  return {
    data: snapshot.rows as KaggleRankingRow[],
    ...await partition(
      access.contest.id,
      snapshot.rows as KaggleRankingRow[],
      classroomId,
    ),
    result_type: "official" as const,
    snapshot: {
      version: snapshot.version,
      note: snapshot.note,
      created_at: snapshot.created_at,
    },
    snapshots: allSnapshots.map((item) => ({
      version: item.version,
      note: item.note,
      created_at: item.created_at,
    })),
  };
}
