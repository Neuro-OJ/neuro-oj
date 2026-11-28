ALTER TABLE "judge_nodes" ADD COLUMN "slug" text;--> statement-breakpoint
UPDATE "judge_nodes"
SET "slug" = CASE
  WHEN "id" = 'builtin-official-judge' THEN 'official-builtin'
  ELSE 'judge-' || substr(replace("id", '-', ''), 1, 8)
END
WHERE "slug" IS NULL;--> statement-breakpoint
ALTER TABLE "judge_nodes" ALTER COLUMN "slug" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "judge_nodes" ADD CONSTRAINT "judge_nodes_slug_ascii_check" CHECK ("judge_nodes"."slug" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$');
