/**
 * 知识图谱全站 Rating 与真实排名百分位查询（直读数据库，天然多副本一致）。
 */
import { gt } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import { userKnowledgeMastery } from "../../shared/db/schema.ts";
import {
  computeSiteRatingPercentile,
  computeUserAbilityRating,
  type MasteryState,
  type UserRatingNodeInput,
  type UserRatingSummary,
} from "./ability.ts";

export type { UserRatingSummary } from "./ability.ts";

/**
 * 读取指定用户的综合 Elo Rating 与全站真实排名百分位（`TOP XX%`）。
 *
 * 仅扫描 `ability_score > 0` 的真实作答行，按 `user_id` 聚合后与单用户读时衰减保持完全一致的口径。
 */
export async function readUserRatingSummary(
  userId: string,
  db: DbRoot = getDb(),
  now: Date = new Date(),
): Promise<UserRatingSummary> {
  const rows = await db
    .select({
      user_id: userKnowledgeMastery.user_id,
      ability_score: userKnowledgeMastery.ability_score,
      state: userKnowledgeMastery.state,
      evidence_weight: userKnowledgeMastery.evidence_weight,
      last_passed_at: userKnowledgeMastery.last_passed_at,
    })
    .from(userKnowledgeMastery)
    .where(gt(userKnowledgeMastery.ability_score, 0));

  const byUser = new Map<string, UserRatingNodeInput[]>();
  for (const row of rows) {
    const list = byUser.get(row.user_id) ?? [];
    list.push({
      ability_score: row.ability_score,
      state: row.state as MasteryState,
      evidence_weight: row.evidence_weight,
      last_passed_at: row.last_passed_at,
    });
    byUser.set(row.user_id, list);
  }

  const allRatings: number[] = [];
  let myCore = {
    rating: null as number | null,
    ability_index: 0,
    assessed_nodes: 0,
  };

  for (const [uid, userNodes] of byUser) {
    const core = computeUserAbilityRating(userNodes, now);
    if (core.rating !== null) {
      allRatings.push(core.rating);
    }
    if (uid === userId) {
      myCore = core;
    }
  }

  const percentile = computeSiteRatingPercentile(myCore.rating, allRatings);
  return {
    ...myCore,
    ...percentile,
  };
}
