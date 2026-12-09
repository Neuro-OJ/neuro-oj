import type {
  EducationWorkbenchAssignment,
  EducationWorkbenchData,
  EducationWorkbenchHelpRequest,
} from '../../generated/education-community-contracts.ts';

export type EducationDashboardTask = EducationWorkbenchAssignment;
export type EducationDashboardData = EducationWorkbenchData;
export type { EducationWorkbenchAssignment, EducationWorkbenchData, EducationWorkbenchHelpRequest };

/** 更新中的成绩不作未达标诊断，资源失效始终需要教师处理。 */
export function teachingNeedsAttention(task: EducationDashboardTask) {
  return task.summary.unavailable_items > 0 ||
    (!task.summary.updating && (task.summary.below_target_students ?? 0) > 0);
}
