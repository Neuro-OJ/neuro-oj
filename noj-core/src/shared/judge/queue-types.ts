/** 队列条目关联的执行评测机归属信息（用于在队列中展示 `[评测机 slug] @ [来源]`）。 */
export interface QueueItemJudgeNode {
  id: string;
  /** 评测机短标识（严格 ASCII 可打印标识符，便于展示与排查）。 */
  slug: string;
  name: string;
  owner_type: "platform" | "domain";
  owner_domain_slug: string | null;
  owner_domain_name: string | null;
}
