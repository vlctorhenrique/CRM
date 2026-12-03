ALTER TABLE "cadence_enrollments" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "cadence_enrollments" ADD CONSTRAINT "cadence_enrollments_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "cadence_enrollments" AS e
SET "conversation_id" = latest."id"
FROM (
  SELECT DISTINCT ON ("lead_id") "id", "lead_id"
  FROM "conversations"
  ORDER BY "lead_id", COALESCE("last_inbound_at", "last_message_at", "created_at") DESC
) AS latest
WHERE latest."lead_id" = e."lead_id"
  AND e."conversation_id" IS NULL;
