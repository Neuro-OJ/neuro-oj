import { and, eq, ne } from "drizzle-orm";
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { getDb } from "../../shared/db/connection.ts";
import {
  assignments,
  trainingProblems,
  trainings,
} from "../../shared/db/schema.ts";
import { generatePublicId } from "../../shared/security/public-id.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import { workspaceAudit } from "../../modules/access/index.ts";
import { resolveDomainProblemsInWorkspace } from "../../modules/problems/index.ts";

import type { DomainTrainingInput } from "../../shared/api-contracts/features.ts";
export type { DomainTrainingInput };

function validate(input: DomainTrainingInput) {
  if (
    input.state !== undefined &&
      !["draft", "published"].includes(input.state) ||
    typeof input.title !== "string" || !input.title.trim() ||
    input.title.length > 100 ||
    input.description !== undefined &&
      (typeof input.description !== "string" ||
        input.description.length > 30000) ||
    !Array.isArray(input.problems) || input.problems.length > 200 ||
    input.problems.some((ref) => typeof ref !== "string") ||
    new Set(input.problems).size !== input.problems.length
  ) {
    throw new BadRequestError(
      "题单标题、发布状态或题目列表格式错误（最多 200 道题）",
    );
  }
}

/** 创建及编辑只作用于 URL 所属域，使用班级以外的独立资源编辑权限。 */
export async function saveDomainTraining(
  slug: string,
  actorId: string,
  input: DomainTrainingInput,
  existing?: { id: string; revision: number | null },
) {
  validate(input);
  const state = input.state ??
    (input.visibility === "public" || input.visibility === "unlisted"
      ? "published"
      : "draft");
  return await getDb().transaction(async (tx) => {
    const access = await loadWorkspace(slug, actorId, {
      executor: tx,
      write: true,
      lock: true,
    });
    const [previous] = existing
      ? await tx.select().from(trainings).where(and(
        eq(trainings.id, existing.id),
        eq(trainings.domain_id, access.domain.id),
      )).for("update")
      : [];
    if (existing && !previous) throw new NotFoundError("题单不在此域");
    assertWorkspacePermission(
      access.context,
      previous ? "training:write_any" : "training:create",
    );
    if (state === "published") {
      assertWorkspacePermission(access.context, "training:publish");
    }
    if (existing) {
      if (
        existing.revision === null ||
        !Number.isSafeInteger(existing.revision) || existing.revision < 0
      ) {
        throw new AppError("需要题单 revision", 428, "REVISION_REQUIRED");
      }
      if (existing.revision !== previous.revision) {
        throw new ConflictError("题单已变化，请重新读取");
      }
    }
    const resources = await resolveDomainProblemsInWorkspace(
      access,
      input.problems,
      { executor: tx },
    );
    if (
      new Set(resources.map((resource) => resource.problem.id)).size !==
        resources.length
    ) {
      throw new BadRequestError("同一道源题不能重复加入题单");
    }
    const now = new Date().toISOString(),
      id = previous?.id ?? crypto.randomUUID();
    const values = {
      title: input.title.trim(),
      description: input.description?.trim() ?? "",
      state,
      visibility: state === "published" ? "public" : "private",
      revision: previous ? previous.revision + 1 : 0,
      updated_at: now,
    };
    const [saved] = previous
      ? await tx.update(trainings).set(values).where(eq(trainings.id, id))
        .returning()
      : await tx.insert(trainings).values({
        id,
        domain_id: access.domain.id,
        public_id: generatePublicId("tr"),
        created_by: actorId,
        created_at: now,
        ...values,
      }).returning();
    await tx.delete(trainingProblems).where(
      eq(trainingProblems.training_id, id),
    );
    if (resources.length) {
      await tx.insert(trainingProblems).values(
        resources.map((resource, position) => ({
          training_id: id,
          problem_id: resource.problem.id,
          position,
        })),
      );
    }
    await workspaceAudit(tx, actorId, access.domain.id, "domain.update", {
      operation: "training.save",
      training_id: id,
      revision: saved.revision,
    });
    return saved;
  });
}

/** 删除本域自有题单；存在跨域引用时拒绝，避免历史题单链接失效。 */
export async function deleteDomainTraining(
  slug: string,
  actorId: string,
  trainingId: string,
): Promise<void> {
  await getDb().transaction(async (tx) => {
    const workspace = await loadWorkspace(slug, actorId, {
      executor: tx,
      write: true,
      lock: true,
    });
    const [training] = await tx.select().from(trainings).where(and(
      eq(trainings.id, trainingId),
      eq(trainings.domain_id, workspace.domain.id),
    )).for("update");
    if (!training) throw new NotFoundError("题单不在此域");
    assertWorkspacePermission(workspace.context, "training:delete_any");
    // 仍处于草稿态的作业在发布时依赖 source_training_id 展开题目，需先解除或删除草稿作业；
    // 已发布/已归档作业已固化 assignment_items，删除题单时将其来源引用置空，避免触发外键 500。
    const [draftRef] = await tx.select({ id: assignments.id })
      .from(assignments)
      .where(and(
        eq(assignments.source_training_id, trainingId),
        eq(assignments.state, "draft"),
      ))
      .limit(1);
    if (draftRef) {
      throw new ConflictError(
        "存在引用此题单的草稿作业，请先修改或删除相关作业后再删除题单",
        "TRAINING_IN_USE",
      );
    }
    await tx.update(assignments)
      .set({ source_training_id: null })
      .where(and(
        eq(assignments.source_training_id, trainingId),
        ne(assignments.state, "draft"),
      ));
    await tx.delete(trainingProblems).where(
      eq(trainingProblems.training_id, trainingId),
    );
    await tx.delete(trainings).where(eq(trainings.id, trainingId));
    await workspaceAudit(tx, actorId, workspace.domain.id, "domain.update", {
      operation: "training.delete",
      training_id: trainingId,
    });
  });
}
