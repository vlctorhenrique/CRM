ALTER TABLE "message_templates" ADD COLUMN "variable_order" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "message_templates" SET "variable_order" = "variables";--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "meta_template_name" text;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "meta_language" text DEFAULT 'pt_BR' NOT NULL;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "meta_synced_at" timestamp with time zone;