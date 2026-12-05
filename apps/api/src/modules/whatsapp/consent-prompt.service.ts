import { randomUUID } from 'node:crypto'
import { renderConsentPromptText } from '@crm/shared'
import { and, eq } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import {
  consentPrompts,
  conversations,
  leads,
  messages,
  notifications,
  tenants,
  users,
  type WhatsAppAccountRecord,
} from '../../db/schema/index.js'
import { recordConsentEvent } from '../../lib/consent.js'
import { can } from '../../lib/permissions.js'
import { sendWhatsAppInteractiveButtons } from './whatsapp.client.js'

const CONSENT_YES_BUTTON_ID = 'consent_yes'
const CONSENT_NO_BUTTON_ID = 'consent_no'

export async function sendConsentPromptIfNeeded(
  db: AppDatabase,
  config: AppConfig,
  input: {
    tenantId: string
    leadId: string
    conversationId: string
    account: WhatsAppAccountRecord
    phone: string
    now: Date
  },
): Promise<void> {
  const [tenant] = await db
    .select({
      name: tenants.name,
      consentFlowEnabled: tenants.consentFlowEnabled,
      consentPromptText: tenants.consentPromptText,
      consentYesLabel: tenants.consentYesLabel,
      consentNoLabel: tenants.consentNoLabel,
      consentTextVersion: tenants.consentTextVersion,
    })
    .from(tenants)
    .where(eq(tenants.id, input.tenantId))
    .limit(1)

  if (!tenant?.consentFlowEnabled) {
    return
  }

  const [lead] = await db
    .select({
      name: leads.name,
      consentStatus: leads.consentStatus,
      optOutAt: leads.optOutAt,
      status: leads.status,
    })
    .from(leads)
    .where(and(eq(leads.id, input.leadId), eq(leads.tenantId, input.tenantId)))
    .limit(1)

  if (lead?.consentStatus !== 'unknown' || lead.optOutAt || lead.status === 'opt_out') {
    return
  }

  const promptId = randomUUID()
  const [created] = await db
    .insert(consentPrompts)
    .values({
      id: promptId,
      tenantId: input.tenantId,
      leadId: input.leadId,
      conversationId: input.conversationId,
      whatsappAccountId: input.account.id,
      providerMessageId: null,
      textVersion: tenant.consentTextVersion,
      status: 'pending',
      sentAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoNothing({ target: [consentPrompts.tenantId, consentPrompts.leadId] })
    .returning({ id: consentPrompts.id })

  if (!created) {
    return
  }

  const body = renderConsentPromptText(tenant.consentPromptText, tenant.name)
  const result = await sendWhatsAppInteractiveButtons(config, input.account, input.phone, {
    body,
    buttons: [
      { id: CONSENT_YES_BUTTON_ID, title: tenant.consentYesLabel },
      { id: CONSENT_NO_BUTTON_ID, title: tenant.consentNoLabel },
    ],
  })

  const [message] = await db
    .insert(messages)
    .values({
      id: randomUUID(),
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      leadId: input.leadId,
      whatsappAccountId: input.account.id,
      direction: 'outbound',
      type: 'interactive',
      status: result.status,
      providerMessageId: result.providerMessageId,
      body,
      senderUserId: null,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      providerTimestamp: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning({ id: messages.id })

  if (result.status !== 'sent') {
    await db
      .update(consentPrompts)
      .set({ status: 'failed', resolvedAt: input.now, updatedAt: input.now })
      .where(eq(consentPrompts.id, promptId))

    await notifyConsentPromptFailure(db, {
      tenantId: input.tenantId,
      leadId: input.leadId,
      leadName: lead.name,
      now: input.now,
    })

    return
  }

  await db
    .update(consentPrompts)
    .set({ providerMessageId: result.providerMessageId, updatedAt: input.now })
    .where(eq(consentPrompts.id, promptId))

  await db
    .update(conversations)
    .set({
      lastMessagePreview: body.slice(0, 240),
      lastMessageAt: input.now,
      updatedAt: input.now,
    })
    .where(eq(conversations.id, input.conversationId))

  await recordConsentEvent(db, {
    tenantId: input.tenantId,
    leadId: input.leadId,
    event: 'prompt_sent',
    source: 'system',
    evidence: body,
    textVersion: tenant.consentTextVersion,
    promptId,
    messageId: message?.id ?? null,
    whatsappAccountId: input.account.id,
    createdAt: input.now,
  })
}

async function notifyConsentPromptFailure(
  db: AppDatabase,
  input: {
    tenantId: string
    leadId: string
    leadName: string | null
    now: Date
  },
): Promise<void> {
  const tenantUsers = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(eq(users.tenantId, input.tenantId), eq(users.status, 'active')))
  const recipients = tenantUsers.filter((user) => can(user, 'leads:view_all'))

  if (recipients.length === 0) {
    return
  }

  const leadLabel = input.leadName?.trim() || 'um lead'

  await db.insert(notifications).values(
    recipients.map((user) => ({
      id: randomUUID(),
      tenantId: input.tenantId,
      userId: user.id,
      type: 'system',
      title: 'Convite de consentimento não enviado',
      body: `Não foi possível enviar o convite de consentimento para ${leadLabel}. Verifique o WhatsApp e envie o convite manualmente.`,
      entityType: 'lead',
      entityId: input.leadId,
      createdAt: input.now,
    })),
  )
}
