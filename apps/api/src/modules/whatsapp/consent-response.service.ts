import { randomUUID } from 'node:crypto'
import { and, desc, eq, gt, gte, isNotNull, isNull, ne } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import {
  type ConsentPromptRecord,
  consentPrompts,
  conversations,
  type LeadRecord,
  leads,
  messages,
  notifications,
  tenants,
  users,
  type WhatsAppAccountRecord,
} from '../../db/schema/index.js'
import { recordConsentEvent } from '../../lib/consent.js'
import { can } from '../../lib/permissions.js'
import { CONSENT_PROMPT_TTL_MS } from './consent-prompt.service.js'
import { sendWhatsAppText } from './whatsapp.client.js'

const CONSENT_YES_BUTTON_ID = 'consent_yes'
const CONSENT_NO_BUTTON_ID = 'consent_no'

const ACCEPT_CONFIRMATION_TEXT = 'Obrigado! Vamos manter contato por aqui.'
const DECLINE_CONFIRMATION_TEXT = 'Tudo bem, não enviaremos mensagens automáticas.'

const ACCEPT_TEXTS = new Set([
  'sim',
  'aceito',
  'aceito sim',
  'pode',
  'pode sim',
  'pode enviar',
  'quero',
  'quero sim',
  'claro',
  'autorizo',
])

const DECLINE_TEXTS = new Set(['nao', 'nao obrigado', 'agora nao'])

type ConsentDecision = 'accepted' | 'declined'
type Resolution = ConsentDecision | 'ignored_optout'

class OptOutRaceError extends Error {}

export interface ConsentResponseInput {
  tenantId: string
  lead: LeadRecord
  conversationId: string
  account: WhatsAppAccountRecord
  messageId: string
  text: string | null
  buttonId: string | null
  buttonTitle: string | null
  contextMessageId: string | null
  now: Date
}

export function normalizeConsentReplyText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isOptedOut(lead: Pick<LeadRecord, 'optOutAt' | 'status'>): boolean {
  return Boolean(lead.optOutAt) || lead.status === 'opt_out'
}

function buttonDecision(buttonId: string | null): ConsentDecision | null {
  if (buttonId === CONSENT_YES_BUTTON_ID) {
    return 'accepted'
  }

  if (buttonId === CONSENT_NO_BUTTON_ID) {
    return 'declined'
  }

  return null
}

function textDecision(text: string | null): ConsentDecision | null {
  if (!text) {
    return null
  }

  const normalized = normalizeConsentReplyText(text)

  if (ACCEPT_TEXTS.has(normalized)) {
    return 'accepted'
  }

  if (DECLINE_TEXTS.has(normalized)) {
    return 'declined'
  }

  return null
}

function replyEvidence(input: ConsentResponseInput): string | null {
  if (input.buttonId) {
    return input.buttonTitle
      ? `Botão ${input.buttonId}: ${input.buttonTitle}`
      : `Botão ${input.buttonId}`
  }

  return input.text
}

async function findPendingPromptByMessage(
  db: AppDatabase,
  input: ConsentResponseInput,
  providerMessageId: string,
): Promise<ConsentPromptRecord | null> {
  const cutoff = new Date(input.now.getTime() - CONSENT_PROMPT_TTL_MS)
  const [prompt] = await db
    .select()
    .from(consentPrompts)
    .where(
      and(
        eq(consentPrompts.tenantId, input.tenantId),
        eq(consentPrompts.leadId, input.lead.id),
        eq(consentPrompts.providerMessageId, providerMessageId),
        eq(consentPrompts.status, 'pending'),
        gte(consentPrompts.sentAt, cutoff),
      ),
    )
    .limit(1)

  return prompt ?? null
}

async function findPendingPromptForText(
  db: AppDatabase,
  input: ConsentResponseInput,
): Promise<ConsentPromptRecord | null> {
  const cutoff = new Date(input.now.getTime() - CONSENT_PROMPT_TTL_MS)
  const [prompt] = await db
    .select()
    .from(consentPrompts)
    .where(
      and(
        eq(consentPrompts.tenantId, input.tenantId),
        eq(consentPrompts.leadId, input.lead.id),
        eq(consentPrompts.conversationId, input.conversationId),
        eq(consentPrompts.status, 'pending'),
        gte(consentPrompts.sentAt, cutoff),
      ),
    )
    .orderBy(desc(consentPrompts.sentAt))
    .limit(1)

  return prompt ?? null
}

async function hasHumanMessageAfterPrompt(
  db: AppDatabase,
  input: ConsentResponseInput,
  prompt: ConsentPromptRecord,
): Promise<boolean> {
  const sentAt = prompt.sentAt ?? prompt.createdAt
  const [humanMessage] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, input.tenantId),
        eq(messages.conversationId, input.conversationId),
        eq(messages.direction, 'outbound'),
        isNotNull(messages.senderUserId),
        gt(messages.createdAt, sentAt),
      ),
    )
    .limit(1)

  return Boolean(humanMessage)
}

async function recordIgnoredOptOut(
  db: Pick<AppDatabase, 'insert'>,
  input: ConsentResponseInput,
  prompt: ConsentPromptRecord,
  evidence: string | null,
): Promise<void> {
  await recordConsentEvent(db, {
    tenantId: input.tenantId,
    leadId: input.lead.id,
    event: 'consent_reply_ignored_optout',
    source: 'whatsapp',
    evidence,
    textVersion: prompt.textVersion,
    promptId: prompt.id,
    messageId: input.messageId,
    whatsappAccountId: input.account.id,
    createdAt: input.now,
  })
}

async function applyDecision(
  db: AppDatabase,
  input: ConsentResponseInput,
  prompt: ConsentPromptRecord,
  decision: ConsentDecision,
  source: 'button' | 'text',
  evidence: string | null,
): Promise<Resolution | null> {
  const event =
    decision === 'accepted' ? (source === 'button' ? 'granted_button' : 'granted_text') : 'declined'
  let resolution: Resolution | null = null

  try {
    await db.transaction(async (tx) => {
      const [currentLead] = await tx
        .select({ optOutAt: leads.optOutAt, status: leads.status })
        .from(leads)
        .where(and(eq(leads.id, input.lead.id), eq(leads.tenantId, input.tenantId)))
        .limit(1)

      if (!currentLead) {
        return
      }

      if (isOptedOut(currentLead)) {
        await recordIgnoredOptOut(tx, input, prompt, evidence)
        resolution = 'ignored_optout'
        return
      }

      const [resolvedPrompt] = await tx
        .update(consentPrompts)
        .set({
          status: decision,
          resolvedAt: input.now,
          resolvedMessageId: input.messageId,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(consentPrompts.id, prompt.id),
            eq(consentPrompts.tenantId, input.tenantId),
            eq(consentPrompts.status, 'pending'),
          ),
        )
        .returning({ id: consentPrompts.id })

      if (!resolvedPrompt) {
        return
      }

      const [updatedLead] = await tx
        .update(leads)
        .set({
          consentStatus: decision === 'accepted' ? 'granted' : 'revoked',
          consentAt: input.now,
          consentEvidence: evidence,
          consentTextVersion: prompt.textVersion,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(leads.id, input.lead.id),
            eq(leads.tenantId, input.tenantId),
            isNull(leads.optOutAt),
            ne(leads.status, 'opt_out'),
          ),
        )
        .returning({ id: leads.id })

      if (!updatedLead) {
        throw new OptOutRaceError()
      }

      await recordConsentEvent(tx, {
        tenantId: input.tenantId,
        leadId: input.lead.id,
        event,
        source: 'whatsapp',
        evidence,
        textVersion: prompt.textVersion,
        promptId: prompt.id,
        messageId: input.messageId,
        whatsappAccountId: input.account.id,
        createdAt: input.now,
      })

      resolution = decision
    })
  } catch (error) {
    if (error instanceof OptOutRaceError) {
      await recordIgnoredOptOut(db, input, prompt, evidence)
      return 'ignored_optout'
    }

    throw error
  }

  return resolution
}

async function notifyPossibleAcceptReview(
  db: AppDatabase,
  input: ConsentResponseInput,
): Promise<void> {
  let recipients: Array<{ id: string }> = []

  if (input.lead.ownerUserId) {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, input.lead.ownerUserId),
          eq(users.tenantId, input.tenantId),
          eq(users.status, 'active'),
        ),
      )
      .limit(1)

    if (owner) {
      recipients = [owner]
    }
  }

  if (recipients.length === 0) {
    const tenantUsers = await db
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(and(eq(users.tenantId, input.tenantId), eq(users.status, 'active')))
    recipients = tenantUsers.filter((user) => can(user, 'leads:view_all'))
  }

  if (recipients.length === 0) {
    return
  }

  const leadLabel = input.lead.name?.trim() || 'um lead'
  const reply = input.text ?? 'uma mensagem'

  await db.insert(notifications).values(
    recipients.map((user) => ({
      id: randomUUID(),
      tenantId: input.tenantId,
      userId: user.id,
      type: 'system',
      title: 'Possível aceite de consentimento, confirme com o lead',
      body: `O lead ${leadLabel} respondeu "${reply}" após uma conversa humana. Confirme o consentimento antes de continuar.`,
      entityType: 'lead',
      entityId: input.lead.id,
      createdAt: input.now,
    })),
  )
}

async function recordPossibleAcceptReview(
  db: AppDatabase,
  input: ConsentResponseInput,
  prompt: ConsentPromptRecord,
): Promise<void> {
  await recordConsentEvent(db, {
    tenantId: input.tenantId,
    leadId: input.lead.id,
    event: 'possible_accept_review',
    source: 'whatsapp',
    evidence: input.text,
    textVersion: prompt.textVersion,
    promptId: prompt.id,
    messageId: input.messageId,
    whatsappAccountId: input.account.id,
    createdAt: input.now,
  })

  await notifyPossibleAcceptReview(db, input)
}

async function sendConsentConfirmation(
  db: AppDatabase,
  config: AppConfig,
  input: ConsentResponseInput,
  decision: ConsentDecision,
): Promise<void> {
  const [tenant] = await db
    .select({ consentConfirmationEnabled: tenants.consentConfirmationEnabled })
    .from(tenants)
    .where(eq(tenants.id, input.tenantId))
    .limit(1)

  if (tenant?.consentConfirmationEnabled === false) {
    return
  }

  const body = decision === 'accepted' ? ACCEPT_CONFIRMATION_TEXT : DECLINE_CONFIRMATION_TEXT
  const result = await sendWhatsAppText(config, input.account, input.lead.phoneNormalized, body)

  await db.insert(messages).values({
    id: randomUUID(),
    tenantId: input.tenantId,
    conversationId: input.conversationId,
    leadId: input.lead.id,
    whatsappAccountId: input.account.id,
    direction: 'outbound',
    type: 'text',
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

  if (result.status !== 'sent') {
    return
  }

  await db
    .update(conversations)
    .set({
      lastMessagePreview: body.slice(0, 240),
      lastMessageAt: input.now,
      updatedAt: input.now,
    })
    .where(eq(conversations.id, input.conversationId))
}

export async function handleInboundConsentResponse(
  db: AppDatabase,
  config: AppConfig,
  input: ConsentResponseInput,
): Promise<void> {
  const button = buttonDecision(input.buttonId)

  if (button) {
    if (!input.contextMessageId) {
      return
    }

    const prompt = await findPendingPromptByMessage(db, input, input.contextMessageId)

    if (!prompt) {
      return
    }

    const resolution = await applyDecision(
      db,
      input,
      prompt,
      button,
      'button',
      replyEvidence(input),
    )

    if (resolution === 'accepted' || resolution === 'declined') {
      await sendConsentConfirmation(db, config, input, resolution)
    }

    return
  }

  const text = textDecision(input.text)

  if (!text) {
    return
  }

  const prompt = await findPendingPromptForText(db, input)

  if (!prompt) {
    return
  }

  if (isOptedOut(input.lead)) {
    await recordIgnoredOptOut(db, input, prompt, input.text)
    return
  }

  if (await hasHumanMessageAfterPrompt(db, input, prompt)) {
    if (text === 'accepted') {
      await recordPossibleAcceptReview(db, input, prompt)
    }

    return
  }

  const resolution = await applyDecision(db, input, prompt, text, 'text', input.text)

  if (resolution === 'accepted' || resolution === 'declined') {
    await sendConsentConfirmation(db, config, input, resolution)
  }
}
