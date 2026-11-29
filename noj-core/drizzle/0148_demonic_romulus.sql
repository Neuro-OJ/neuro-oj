CREATE TABLE "domain_judge_policies" (
	"domain_id" text PRIMARY KEY NOT NULL,
	"routing_mode" text DEFAULT 'prefer_dedicated' NOT NULL,
	"fallback_wait_timeout_sec" integer DEFAULT 30 NOT NULL,
	"allow_global_external_nodes" boolean DEFAULT true NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "domain_judge_policies_routing_mode_check" CHECK ("domain_judge_policies"."routing_mode" IN ('prefer_dedicated', 'dedicated_only', 'platform_only')),
	CONSTRAINT "domain_judge_policies_fallback_timeout_check" CHECK ("domain_judge_policies"."fallback_wait_timeout_sec" >= 0 AND "domain_judge_policies"."fallback_wait_timeout_sec" <= 3600)
);
--> statement-breakpoint
CREATE TABLE "judge_node_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"node_id" text NOT NULL,
	"domain_id" text NOT NULL,
	"grant_status" text DEFAULT 'active' NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"allowed_pools" jsonb DEFAULT '["oi-native","ai"]'::jsonb NOT NULL,
	"granted_by" text,
	"accepted_by" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "judge_node_grants_node_domain_unique" UNIQUE("node_id","domain_id"),
	CONSTRAINT "judge_node_grants_status_check" CHECK ("judge_node_grants"."grant_status" IN ('pending_domain', 'active', 'revoked')),
	CONSTRAINT "judge_node_grants_priority_check" CHECK ("judge_node_grants"."priority" >= 0 AND "judge_node_grants"."priority" <= 10000)
);
--> statement-breakpoint
CREATE TABLE "judge_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"owner_type" text NOT NULL,
	"owner_domain_id" text,
	"created_by" text,
	"scope" text DEFAULT 'domains' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"reported_capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"runtime_overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"judge_version" text,
	"last_ip" text,
	"last_seen_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "judge_nodes_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "judge_nodes_owner_type_check" CHECK ("judge_nodes"."owner_type" IN ('platform', 'domain')),
	CONSTRAINT "judge_nodes_scope_check" CHECK ("judge_nodes"."scope" IN ('domains', 'global')),
	CONSTRAINT "judge_nodes_status_check" CHECK ("judge_nodes"."status" IN ('pending', 'active', 'draining', 'disabled', 'revoked'))
);
--> statement-breakpoint
CREATE TABLE "judge_task_leases" (
	"id" text PRIMARY KEY NOT NULL,
	"domain_id" text NOT NULL,
	"task_kind" text NOT NULL,
	"submission_id" text NOT NULL,
	"run_id" text NOT NULL,
	"user_id" text NOT NULL,
	"resource_pool" text NOT NULL,
	"required_images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requires_llm_network" boolean DEFAULT false NOT NULL,
	"priority_rank" integer DEFAULT 2 NOT NULL,
	"routing_mode" text DEFAULT 'prefer_dedicated' NOT NULL,
	"allow_global_external_nodes" boolean DEFAULT true NOT NULL,
	"fallback_after_at" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"node_id" text,
	"lease_token_hash" text,
	"lease_expires_at" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"support_storage_url" text,
	"artifact_storage_url" text,
	"task_payload" jsonb NOT NULL,
	"created_at" text NOT NULL,
	"leased_at" text,
	"finished_at" text,
	CONSTRAINT "judge_task_leases_task_kind_check" CHECK ("judge_task_leases"."task_kind" IN ('submission', 'self_test')),
	CONSTRAINT "judge_task_leases_pool_check" CHECK ("judge_task_leases"."resource_pool" IN ('oi-native', 'ai')),
	CONSTRAINT "judge_task_leases_status_check" CHECK ("judge_task_leases"."status" IN ('queued', 'leased', 'completed', 'cancelled', 'expired')),
	CONSTRAINT "judge_task_leases_priority_check" CHECK ("judge_task_leases"."priority_rank" IN (1, 2, 3))
);
--> statement-breakpoint
ALTER TABLE "evaluation_attempts" ADD COLUMN "judge_node_id" text;--> statement-breakpoint
ALTER TABLE "domain_judge_policies" ADD CONSTRAINT "domain_judge_policies_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_node_grants" ADD CONSTRAINT "judge_node_grants_node_id_judge_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "judge_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_node_grants" ADD CONSTRAINT "judge_node_grants_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_node_grants" ADD CONSTRAINT "judge_node_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_node_grants" ADD CONSTRAINT "judge_node_grants_accepted_by_users_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_nodes" ADD CONSTRAINT "judge_nodes_owner_domain_id_domains_id_fk" FOREIGN KEY ("owner_domain_id") REFERENCES "domains"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_nodes" ADD CONSTRAINT "judge_nodes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_task_leases" ADD CONSTRAINT "judge_task_leases_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judge_task_leases" ADD CONSTRAINT "judge_task_leases_node_id_judge_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "judge_nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_judge_node_grants_domain_status" ON "judge_node_grants" USING btree ("domain_id","grant_status","priority");--> statement-breakpoint
CREATE INDEX "idx_judge_nodes_owner_domain" ON "judge_nodes" USING btree ("owner_domain_id");--> statement-breakpoint
CREATE INDEX "idx_judge_nodes_scope_status" ON "judge_nodes" USING btree ("scope","status");--> statement-breakpoint
CREATE INDEX "idx_judge_task_leases_poll" ON "judge_task_leases" USING btree ("status","priority_rank","created_at");--> statement-breakpoint
CREATE INDEX "idx_judge_task_leases_node_status" ON "judge_task_leases" USING btree ("node_id","status");--> statement-breakpoint
CREATE INDEX "idx_judge_task_leases_user_active" ON "judge_task_leases" USING btree ("user_id","resource_pool","task_kind","status");--> statement-breakpoint
CREATE INDEX "idx_judge_task_leases_run_id" ON "judge_task_leases" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "evaluation_attempts" ADD CONSTRAINT "evaluation_attempts_judge_node_id_judge_nodes_id_fk" FOREIGN KEY ("judge_node_id") REFERENCES "judge_nodes"("id") ON DELETE set null ON UPDATE no action;