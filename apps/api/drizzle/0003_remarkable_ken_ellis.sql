ALTER TABLE "leads" ADD COLUMN "first_whatsapp_account_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "product_line" text;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "agency" text;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "is_active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "daily_send_limit" integer;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "access_token_encrypted" text;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "access_token_last4" text;--> statement-breakpoint
UPDATE "whatsapp_accounts" SET "label" = 'Principal' WHERE "label" IS NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ALTER COLUMN "label" SET NOT NULL;--> statement-breakpoint
UPDATE "leads" AS l
SET "first_whatsapp_account_id" = c."whatsapp_account_id"
FROM (
  SELECT DISTINCT ON ("lead_id") "lead_id", "whatsapp_account_id"
  FROM "conversations"
  ORDER BY "lead_id", "created_at" ASC
) AS c
WHERE c."lead_id" = l."id" AND l."first_whatsapp_account_id" IS NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_first_whatsapp_account_id_whatsapp_accounts_id_fk" FOREIGN KEY ("first_whatsapp_account_id") REFERENCES "public"."whatsapp_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leads_first_whatsapp_account_idx" ON "leads" USING btree ("first_whatsapp_account_id");--> statement-breakpoint
CREATE INDEX "whatsapp_accounts_tenant_active_idx" ON "whatsapp_accounts" USING btree ("tenant_id","is_active");
