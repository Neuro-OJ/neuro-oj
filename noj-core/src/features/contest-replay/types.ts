export type {
  ContestReplayContestType,
  ContestTimelineEvent,
  ContestTimelineParticipant,
  ContestTimelineProblem,
  ContestTimelineProblemKind,
  ContestTimelineResponse,
} from "../../shared/api-contracts/features.ts";

/** 从数据库读取的赛内提交原始记录（进入纯函数时间轴构建前）。 */
export interface RawContestTimelineSubmission {
  id: string;
  user_id: string;
  problem_id: string;
  received_at: string;
  receipt_sequence: string;
  state: "graded" | "pending" | "platform_error";
  raw_score: number | null;
  accepted: boolean;
  verdict: string | null;
}
