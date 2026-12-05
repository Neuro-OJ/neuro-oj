CREATE TABLE "support_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"message_id" text,
	"user_id" text NOT NULL,
	"rating" text NOT NULL,
	"reason" text,
	"created_at" text NOT NULL,
	CONSTRAINT "support_feedback_rating_check" CHECK ("support_feedback"."rating" IN ('helpful', 'unhelpful'))
);
--> statement-breakpoint
CREATE TABLE "support_kb_articles" (
	"id" text PRIMARY KEY NOT NULL,
	"domain_id" text,
	"source" text DEFAULT 'custom_faq' NOT NULL,
	"source_key" text NOT NULL,
	"title" text NOT NULL,
	"doc_url" text,
	"content" text NOT NULL,
	"audience" text DEFAULT 'all' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "support_kb_articles_source_check" CHECK ("support_kb_articles"."source" IN ('noj_docs', 'custom_faq')),
	CONSTRAINT "support_kb_articles_audience_check" CHECK ("support_kb_articles"."audience" IN ('all', 'student', 'problemsetter', 'operator'))
);
--> statement-breakpoint
CREATE TABLE "support_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"sender_type" text NOT NULL,
	"sender_id" text,
	"visibility" text DEFAULT 'public' NOT NULL,
	"content" text NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"suggested_actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"llm_request_id" text,
	"created_at" text NOT NULL,
	CONSTRAINT "support_messages_sender_type_check" CHECK ("support_messages"."sender_type" IN ('user', 'ai', 'admin', 'system')),
	CONSTRAINT "support_messages_visibility_check" CHECK ("support_messages"."visibility" IN ('public', 'internal_note'))
);
--> statement-breakpoint
CREATE TABLE "support_tickets" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_no" text NOT NULL,
	"domain_id" text NOT NULL,
	"user_id" text,
	"category" text DEFAULT 'general' NOT NULL,
	"status" text DEFAULT 'ai_handling' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"subject" text NOT NULL,
	"ai_summary" text,
	"context_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"linked_ban_id" text,
	"assigned_admin_id" text,
	"ai_turn_count" integer DEFAULT 0 NOT NULL,
	"user_unread_count" integer DEFAULT 0 NOT NULL,
	"admin_unread_count" integer DEFAULT 0 NOT NULL,
	"escalated_at" text,
	"resolved_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "support_tickets_ticket_no_unique" UNIQUE("ticket_no"),
	CONSTRAINT "support_tickets_category_check" CHECK ("support_tickets"."category" IN ('general', 'judge_issue', 'byok_llm', 'ban_appeal', 'anti_cheat_appeal', 'bug_report', 'other')),
	CONSTRAINT "support_tickets_status_check" CHECK ("support_tickets"."status" IN ('ai_handling', 'open', 'in_progress', 'waiting_user', 'resolved', 'closed')),
	CONSTRAINT "support_tickets_priority_check" CHECK ("support_tickets"."priority" IN ('low', 'normal', 'high', 'urgent')),
	CONSTRAINT "support_tickets_counters_check" CHECK ("support_tickets"."ai_turn_count" >= 0 AND "support_tickets"."user_unread_count" >= 0 AND "support_tickets"."admin_unread_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "support_feedback" ADD CONSTRAINT "support_feedback_ticket_id_support_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_feedback" ADD CONSTRAINT "support_feedback_message_id_support_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "support_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_feedback" ADD CONSTRAINT "support_feedback_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_kb_articles" ADD CONSTRAINT "support_kb_articles_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_support_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_linked_ban_id_user_bans_id_fk" FOREIGN KEY ("linked_ban_id") REFERENCES "user_bans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assigned_admin_id_users_id_fk" FOREIGN KEY ("assigned_admin_id") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "support_feedback_message_user_uidx" ON "support_feedback" USING btree ("message_id","user_id") WHERE "support_feedback"."message_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_feedback_ticket_user_uidx" ON "support_feedback" USING btree ("ticket_id","user_id") WHERE "support_feedback"."message_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_support_feedback_ticket" ON "support_feedback" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "support_kb_articles_global_source_uidx" ON "support_kb_articles" USING btree ("source","source_key") WHERE "support_kb_articles"."domain_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_kb_articles_domain_source_uidx" ON "support_kb_articles" USING btree ("domain_id","source","source_key") WHERE "support_kb_articles"."domain_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_support_kb_articles_domain_enabled" ON "support_kb_articles" USING btree ("domain_id","enabled");--> statement-breakpoint
CREATE INDEX "idx_support_messages_ticket_created" ON "support_messages" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_support_tickets_user_updated" ON "support_tickets" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_support_tickets_domain_status_updated" ON "support_tickets" USING btree ("domain_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "idx_support_tickets_assigned_status" ON "support_tickets" USING btree ("assigned_admin_id","status");--> statement-breakpoint
CREATE INDEX "idx_support_tickets_linked_ban" ON "support_tickets" USING btree ("linked_ban_id");