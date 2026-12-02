ALTER TABLE "conversations" ADD COLUMN "initial_message_sent_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "conversations" AS c
SET "initial_message_sent_at" = l."initial_message_sent_at"
FROM "leads" AS l
WHERE l."id" = c."lead_id"
  AND l."initial_message_sent_at" IS NOT NULL;
