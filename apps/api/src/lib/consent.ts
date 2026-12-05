import { randomUUID } from 'node:crypto'
import type { ConsentStatus, LeadStatus } from '@crm/shared'
import type { AppDatabase } from '../db/client.js'
import { consentEvents } from '../db/schema/index.js'

export const CONSENT_EVENTS = [
  'prompt_sent',
  'granted_button',
  'granted_text',
  'granted_manual',
  'declined',
  'expired',
  'revoked_opt_out',
  'revoked_manual',
  'possible_accept_review',
  'consent_reply_ignored_optout',
  'reset_manual',
] as const

export type ConsentEvent = (typeof CONSENT_EVENTS)[number]

export type ConsentEventSource = 'whatsapp' | 'manual' | 'system'

type ConsentDb = Pick<AppDatabase, 'insert'>

export interface ConsentEventInput {
  tenantId: string
  leadId: string
  event: ConsentEvent
  source: ConsentEventSource
  evidence?: string | null
  textVersion?: string | null
  promptId?: string | null
  messageId?: string | null
  whatsappAccountId?: string | null
  actorUserId?: string | null
  createdAt?: Date
}

export async function recordConsentEvent(db: ConsentDb, input: ConsentEventInput): Promise<void> {
  await db.insert(consentEvents).values({
    id: randomUUID(),
    tenantId: input.tenantId,
    leadId: input.leadId,
    event: input.event,
    source: input.source,
    evidence: input.evidence ?? null,
    textVersion: input.textVersion ?? null,
    promptId: input.promptId ?? null,
    messageId: input.messageId ?? null,
    whatsappAccountId: input.whatsappAccountId ?? null,
    actorUserId: input.actorUserId ?? null,
    createdAt: input.createdAt ?? new Date(),
  })
}

export interface ConsentLeadSnapshot {
  consentStatus: ConsentStatus
  optOutAt: Date | null
  status: LeadStatus
}

export type CadenceEligibilityReason =
  | 'ok'
  | 'not_asked'
  | 'pending'
  | 'declined'
  | 'revoked'
  | 'opt_out'

export interface CadenceEligibility {
  eligible: boolean
  reason: CadenceEligibilityReason
}

export function getCadenceEligibility(lead: ConsentLeadSnapshot): CadenceEligibility {
  if (lead.optOutAt || lead.status === 'opt_out') {
    return { eligible: false, reason: 'opt_out' }
  }

  if (lead.consentStatus === 'granted') {
    return { eligible: true, reason: 'ok' }
  }

  if (lead.consentStatus === 'revoked') {
    return { eligible: false, reason: 'revoked' }
  }

  return { eligible: false, reason: 'not_asked' }
}

export function describeEligibilityReason(reason: CadenceEligibilityReason): string | null {
  switch (reason) {
    case 'ok':
      return null
    case 'not_asked':
      return 'Consentimento não registrado'
    case 'pending':
      return 'Consentimento pendente'
    case 'declined':
      return 'Consentimento recusado'
    case 'revoked':
      return 'Consentimento revogado'
    case 'opt_out':
      return 'Opt-out registrado'
  }
}
