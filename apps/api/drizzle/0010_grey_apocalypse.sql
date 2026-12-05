CREATE TYPE "public"."consent_prompt_status" AS ENUM('pending', 'accepted', 'declined', 'expired', 'failed');--> statement-breakpoint
CREATE TABLE "consent_prompts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"whatsapp_account_id" uuid NOT NULL,
	"provider_message_id" text,
	"text_version" text NOT NULL,
	"status" "consent_prompt_status" DEFAULT 'pending' NOT NULL,
	"sent_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolved_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "consent_prompt_text" text DEFAULT 'A {{clinica}} pode te enviar mensagens sobre seu atendimento e nossos tratamentos por este WhatsApp? Você pode parar quando quiser, é só responder PARAR.' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "consent_yes_label" text DEFAULT 'Sim, pode enviar' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "consent_no_label" text DEFAULT 'Não, obrigado' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "consent_text_version" text DEFAULT '2026-11-v1' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "consent_flow_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_prompts" ADD CONSTRAINT "consent_prompts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consent_prompts" ADD CONSTRAINT "consent_prompts_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consent_prompts" ADD CONSTRAINT "consent_prompts_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consent_prompts" ADD CONSTRAINT "consent_prompts_whatsapp_account_id_whatsapp_accounts_id_fk" FOREIGN KEY ("whatsapp_account_id") REFERENCES "public"."whatsapp_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "consent_prompts_tenant_lead_unique" ON "consent_prompts" USING btree ("tenant_id","lead_id");--> statement-breakpoint
CREATE INDEX "consent_prompts_tenant_status_sent_idx" ON "consent_prompts" USING btree ("tenant_id","status","sent_at");--> statement-breakpoint
CREATE INDEX "consent_prompts_provider_message_idx" ON "consent_prompts" USING btree ("provider_message_id");