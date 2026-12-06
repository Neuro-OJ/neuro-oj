/**
 * 赛后复盘时间轴功能切片对外出口（`defineFeature` 自声明）。
 *
 * 提供基于 `receipt_sequence` 的赛后提交时间轴端点与纯函数构建逻辑，
 * 严格遵循赛后门控、榜单可见性与跨赛事赛题保密策略。
 */
import { defineFeature } from "../../shared/feature.ts";
import { contestReplayRouter } from "./routes.ts";

export const feature = defineFeature({
  name: "contest-replay",
  router: contestReplayRouter,
});

export {
  buildContestTimeline,
  DEFAULT_TIMELINE_LIMIT,
  MAX_TIMELINE_LIMIT,
  normalizeTimelineProblemKind,
  parseTimelineLimit,
  weightedTimelineScore,
} from "./replay.ts";
export {
  type ContestFinalRankingServiceDeps,
  getDomainContestFinalRanking,
  parseOfficialRankingVersion,
} from "./final-ranking.ts";
export {
  type ContestReplayServiceDeps,
  getDomainContestTimeline,
} from "./service.ts";
export {
  contestReplayRouter,
  type ContestReplayRouterDeps,
  createContestReplayRouter,
} from "./routes.ts";
export type {
  ContestReplayContestType,
  ContestTimelineEvent,
  ContestTimelineParticipant,
  ContestTimelineProblem,
  ContestTimelineProblemKind,
  ContestTimelineResponse,
  RawContestTimelineSubmission,
} from "./types.ts";
