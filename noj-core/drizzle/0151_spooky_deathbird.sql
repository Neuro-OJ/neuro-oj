CREATE INDEX "idx_background_tasks_pending_claim" ON "background_tasks" USING btree ("available_at","id") WHERE "background_tasks"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_background_tasks_leased_expiry" ON "background_tasks" USING btree ("lease_expiry") WHERE "background_tasks"."status" = 'leased';--> statement-breakpoint
CREATE INDEX "idx_community_comments_post_published" ON "community_comments" USING btree ("post_id") WHERE "community_comments"."status" = 'published';--> statement-breakpoint
CREATE INDEX "idx_objective_submissions_domain_created" ON "objective_submissions" USING btree ("domain_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_objective_submissions_contest_created" ON "objective_submissions" USING btree ("contest_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_problem_tags_tag_problem" ON "problem_tags" USING btree ("tag_id","problem_id");--> statement-breakpoint
CREATE INDEX "idx_sse_events_created_at" ON "sse_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_submissions_domain_created" ON "submissions" USING btree ("domain_id","created_at" DESC NULLS LAST);