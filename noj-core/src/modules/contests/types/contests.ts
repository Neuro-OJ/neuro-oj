import {
  COMMUNITY_SILENCE_MODES,
  type CommunitySilenceMode,
  CONTEST_STATUSES,
  CONTEST_TYPES,
  type ContestConfig,
  type ContestProblemInput,
  type ContestProblemResponse,
  type ContestProblemUserStatus,
  type ContestResponse,
  type ContestStatus,
  type ContestType,
  type CreateContestInput,
  type KaggleContestConfig,
  type KaggleProblemScore,
  type KaggleRankingRow,
  RANKING_VISIBILITIES,
  type RankingVisibility,
  type UpdateContestInput,
} from "../../../shared/api-contracts/core-domains.ts";

export {
  COMMUNITY_SILENCE_MODES,
  type CommunitySilenceMode,
  CONTEST_STATUSES,
  CONTEST_TYPES,
  type ContestConfig,
  type ContestProblemInput,
  type ContestProblemResponse,
  type ContestProblemUserStatus,
  type ContestResponse,
  type ContestStatus,
  type ContestType,
  type CreateContestInput,
  type KaggleContestConfig,
  type KaggleProblemScore,
  type KaggleRankingRow,
  RANKING_VISIBILITIES,
  type RankingVisibility,
  type UpdateContestInput,
};

export function isValidContestType(value: string): value is ContestType {
  return CONTEST_TYPES.includes(value as ContestType);
}

export function isValidRankingVisibility(
  value: string,
): value is RankingVisibility {
  return RANKING_VISIBILITIES.includes(value as RankingVisibility);
}

export function isValidContestConfig(
  _type: ContestType,
  config: unknown,
): config is ContestConfig {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return false;
  }

  const values = config as Record<string, unknown>;
  if (
    values.penalty_minutes !== undefined && (
      _type !== "acm" || !Number.isInteger(values.penalty_minutes) ||
      (values.penalty_minutes as number) < 0 ||
      (values.penalty_minutes as number) > 1440
    )
  ) return false;
  if (
    values.scoreboard_scope !== undefined &&
    (_type !== "kaggle" ||
      !["self", "full"].includes(values.scoreboard_scope as string))
  ) return false;
  if (
    values.community_silence_mode !== undefined &&
    !COMMUNITY_SILENCE_MODES.includes(
      values.community_silence_mode as CommunitySilenceMode,
    )
  ) return false;
  if (values.submission_limits !== undefined) {
    if (
      typeof values.submission_limits !== "object" ||
      values.submission_limits === null ||
      Array.isArray(values.submission_limits)
    ) {
      return false;
    }
    for (
      const v of Object.values(
        values.submission_limits as Record<string, unknown>,
      )
    ) {
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        return false;
      }
    }
  }
  return true;
}

// ContestProblemInput / CreateContestInput / UpdateContestInput / ContestResponse /
// ContestProblemUserStatus / ContestProblemResponse / KaggleProblemScore / KaggleRankingRow
// 统一由 shared/api-contracts/core-domains.ts 导出（上方已 re-export）。
