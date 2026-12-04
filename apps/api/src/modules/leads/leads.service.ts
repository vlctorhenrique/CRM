import { randomUUID } from 'node:crypto'
import {
  type AuthUser,
  type ConsentLeadInput,
  type ConversationView,
  type CreateLeadInput,
  isValidPhone,
  type LeadDetail,
  type LeadDetailResponse,
  type LeadListItem,
  type LeadListResponse,
  type LeadStatus,
  type MessageView,
  normalizePhone,
  type SendMessageInput,
  type UpdateLeadInput,
} from '@crm/shared'
import { and, count, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import { conversations, leads, messages, users, whatsappAccounts } from '../../db/schema/index.js'
import { recordAudit } from '../../lib/audit.js'
import { type ConsentEvent, recordConsentEvent } from '../../lib/consent.js'
import { AppError, forbidden, notFound } from '../../lib/errors.js'
import { can } from '../../lib/permissions.js'
import { sendWhatsAppText } from '../whatsapp/whatsapp.client.js'

export interface AuditMetadata {
  ip: string | null
  userAgent: string | null
}

export interface LeadListFilters {
  search?: string | undefined
  status?: LeadStatus | undefined
  assignment?: 'all' | 'mine' | 'unassigned' | undefined
  whatsappAccountId?: string | undefined
  limit: number
  offset: number
}

interface LeadAccessContext {
  user: AuthUser
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  )
}

function canManageAssignment(user: AuthUser): boolean {
  return can(user, 'leads:assign')
}

function leadIsVisible(user: AuthUser, _ownerUserId: string | null): boolean {
  return can(user, 'leads:view_all')
}

function canModifyLead(user: AuthUser, ownerUserId: string | null): boolean {
  return can(user, 'leads:assign') || ownerUserId === user.id
}

async function assertOwnerExists(
  db: AppDatabase,
  tenantId: string,
  ownerUserId: string,
): Promise<void> {
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, ownerUserId), eq(users.tenantId, tenantId), eq(users.status, 'active')))
    .limit(1)

  if (!owner) {
    throw new AppError(
      422,
      'INVALID_OWNER',
      'O responsável informado não está ativo nesta clínica.',
    )
  }
}

async function findLeadRow(db: AppDatabase, tenantId: string, leadId: string) {
  const [row] = await db
    .select({
      lead: leads,
      ownerName: users.name,
      firstWhatsappAccountLabel: whatsappAccounts.label,
      firstWhatsappAccountDisplayPhone: whatsappAccounts.displayPhoneNumber,
    })
    .from(leads)
    .leftJoin(users, eq(leads.ownerUserId, users.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))
    .limit(1)

  return row ?? null
}

interface LeadRow {
  lead: typeof leads.$inferSelect
  ownerName: string | null
  firstWhatsappAccountLabel?: string | null
  firstWhatsappAccountDisplayPhone?: string | null
}

function toLeadDetail(
  row: LeadRow,
  conversation: { id: string; unreadCount: number } | null,
): LeadDetail {
  const lead = row.lead

  return {
    id: lead.id,
    name: lead.name,
    phone: lead.phoneNormalized,
    phoneRaw: lead.phoneRaw,
    status: lead.status,
    source: lead.source,
    ownerUserId: lead.ownerUserId,
    ownerName: row.ownerName,
    interestProcedure: lead.interestProcedure,
    objective: lead.objective,
    bodyRegion: lead.bodyRegion,
    previousTreatment: lead.previousTreatment,
    notes: lead.notes,
    consentStatus: lead.consentStatus,
    consentEvidence: lead.consentEvidence,
    consentAt: toIso(lead.consentAt),
    consentTextVersion: lead.consentTextVersion,
    optOutAt: toIso(lead.optOutAt),
    lastContactAt: toIso(lead.lastContactAt),
    initialMessageSentAt: toIso(lead.initialMessageSentAt),
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
    conversationId: conversation?.id ?? null,
    unreadCount: conversation?.unreadCount ?? 0,
    firstWhatsappAccountId: lead.firstWhatsappAccountId,
    firstWhatsappAccountLabel: row.firstWhatsappAccountLabel ?? null,
    firstWhatsappAccountDisplayPhone: row.firstWhatsappAccountDisplayPhone ?? null,
  }
}

interface ConversationRow {
  id: string
  leadId: string
  leadName: string | null
  phone: string
  status: 'open' | 'closed'
  humanTakeover: boolean
  aiEnabled: boolean
  unreadCount: number
  lastMessagePreview: string | null
  lastMessageAt: Date | null
  lastInboundAt: Date | null
  assignedUserId: string | null
  assignedUserName: string | null
  accountId: string | null
  accountLabel: string | null
  accountDisplayPhone: string | null
  accountStatus: 'connected' | 'disconnected' | 'error' | null
  accountIsActive: boolean | null
}

function toConversationView(row: ConversationRow): ConversationView {
  return {
    id: row.id,
    leadId: row.leadId,
    leadName: row.leadName,
    phone: row.phone,
    status: row.status,
    humanTakeover: row.humanTakeover,
    aiEnabled: row.aiEnabled,
    unreadCount: row.unreadCount,
    lastMessagePreview: row.lastMessagePreview,
    lastMessageAt: toIso(row.lastMessageAt),
    lastInboundAt: toIso(row.lastInboundAt),
    assignedUserId: row.assignedUserId,
    assignedUserName: row.assignedUserName,
    whatsappAccountId: row.accountId,
    whatsappAccountLabel: row.accountLabel,
    whatsappAccountDisplayPhone: row.accountDisplayPhone,
  }
}

async function queryConversationRows(
  db: AppDatabase,
  tenantId: string,
  leadId: string,
  conversationId?: string,
): Promise<ConversationRow[]> {
  return db
    .select({
      id: conversations.id,
      leadId: conversations.leadId,
      leadName: leads.name,
      phone: leads.phoneNormalized,
      status: conversations.status,
      humanTakeover: conversations.humanTakeover,
      aiEnabled: conversations.aiEnabled,
      unreadCount: conversations.unreadCount,
      lastMessagePreview: conversations.lastMessagePreview,
      lastMessageAt: conversations.lastMessageAt,
      lastInboundAt: conversations.lastInboundAt,
      assignedUserId: leads.ownerUserId,
      assignedUserName: users.name,
      accountId: whatsappAccounts.id,
      accountLabel: whatsappAccounts.label,
      accountDisplayPhone: whatsappAccounts.displayPhoneNumber,
      accountStatus: whatsappAccounts.status,
      accountIsActive: whatsappAccounts.isActive,
    })
    .from(conversations)
    .innerJoin(leads, eq(conversations.leadId, leads.id))
    .leftJoin(users, eq(leads.ownerUserId, users.id))
    .leftJoin(whatsappAccounts, eq(conversations.whatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(conversations.tenantId, tenantId),
        eq(conversations.leadId, leadId),
        ...(conversationId ? [eq(conversations.id, conversationId)] : []),
      ),
    )
    .orderBy(sql`${conversations.lastMessageAt} desc nulls last`, desc(conversations.createdAt))
}

async function findConversationRow(
  db: AppDatabase,
  tenantId: string,
  leadId: string,
  conversationId?: string,
): Promise<ConversationRow | null> {
  const rows = await queryConversationRows(db, tenantId, leadId, conversationId)
  return rows[0] ?? null
}

function toMessageView(row: {
  message: typeof messages.$inferSelect
  senderName: string | null
}): MessageView {
  return {
    id: row.message.id,
    direction: row.message.direction,
    type: row.message.type as MessageView['type'],
    status: row.message.status,
    body: row.message.body,
    providerMessageId: row.message.providerMessageId,
    senderName: row.senderName,
    errorCode: row.message.errorCode,
    errorMessage: row.message.errorMessage,
    providerTimestamp: toIso(row.message.providerTimestamp),
    createdAt: row.message.createdAt.toISOString(),
  }
}

async function loadMessages(
  db: AppDatabase,
  tenantId: string,
  conversationId: string,
): Promise<MessageView[]> {
  const rows = await db
    .select({
      message: messages,
      senderName: users.name,
    })
    .from(messages)
    .leftJoin(users, eq(messages.senderUserId, users.id))
    .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId)))
    .orderBy(desc(messages.createdAt))
    .limit(100)

  return rows.reverse().map(toMessageView)
}

export async function listLeads(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  filters: LeadListFilters,
): Promise<LeadListResponse> {
  const conditions = [eq(leads.tenantId, tenantId)]
  const assignment = filters.assignment ?? 'all'

  if (assignment === 'mine') {
    conditions.push(eq(leads.ownerUserId, context.user.id))
  } else if (assignment === 'unassigned') {
    conditions.push(isNull(leads.ownerUserId))
  } else if (!can(context.user, 'leads:view_all')) {
    conditions.push(eq(leads.ownerUserId, context.user.id))
  }

  if (filters.status) {
    conditions.push(eq(leads.status, filters.status))
  }

  if (filters.whatsappAccountId) {
    conditions.push(eq(leads.firstWhatsappAccountId, filters.whatsappAccountId))
  }

  if (filters.search) {
    const pattern = `%${filters.search}%`
    const searchCondition = or(
      ilike(leads.name, pattern),
      ilike(leads.phoneNormalized, pattern),
      ilike(leads.phoneRaw, pattern),
      ilike(leads.interestProcedure, pattern),
    )

    if (searchCondition) {
      conditions.push(searchCondition)
    }
  }

  const where = and(...conditions)

  const [totalRow] = await db.select({ total: count() }).from(leads).where(where)

  const rows = await db
    .select({
      lead: leads,
      ownerName: users.name,
      firstWhatsappAccountLabel: whatsappAccounts.label,
      firstWhatsappAccountDisplayPhone: whatsappAccounts.displayPhoneNumber,
    })
    .from(leads)
    .leftJoin(users, eq(leads.ownerUserId, users.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(where)
    .orderBy(desc(leads.lastContactAt), desc(leads.createdAt))
    .limit(filters.limit)
    .offset(filters.offset)

  const leadIds = rows.map((row) => row.lead.id)
  const conversationMap = new Map<
    string,
    { unreadCount: number; lastMessagePreview: string | null; lastMessageAt: Date | null }
  >()

  if (leadIds.length > 0) {
    const conversationRows = await db
      .select({
        leadId: conversations.leadId,
        unreadCount: conversations.unreadCount,
        lastMessagePreview: conversations.lastMessagePreview,
        lastMessageAt: conversations.lastMessageAt,
      })
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), inArray(conversations.leadId, leadIds)))
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))

    for (const conversation of conversationRows) {
      if (!conversationMap.has(conversation.leadId)) {
        conversationMap.set(conversation.leadId, {
          unreadCount: conversation.unreadCount,
          lastMessagePreview: conversation.lastMessagePreview,
          lastMessageAt: conversation.lastMessageAt,
        })
      }
    }
  }

  const items: LeadListItem[] = rows.map(
    ({ lead, ownerName, firstWhatsappAccountLabel, firstWhatsappAccountDisplayPhone }) => {
      const conversation = conversationMap.get(lead.id)

      return {
        id: lead.id,
        name: lead.name,
        phone: lead.phoneNormalized,
        status: lead.status,
        source: lead.source,
        ownerUserId: lead.ownerUserId,
        ownerName,
        interestProcedure: lead.interestProcedure,
        consentStatus: lead.consentStatus,
        optOutAt: toIso(lead.optOutAt),
        lastContactAt: toIso(lead.lastContactAt),
        createdAt: lead.createdAt.toISOString(),
        unreadCount: conversation?.unreadCount ?? 0,
        lastMessagePreview: conversation?.lastMessagePreview ?? null,
        lastMessageAt: toIso(conversation?.lastMessageAt),
        firstWhatsappAccountId: lead.firstWhatsappAccountId,
        firstWhatsappAccountLabel,
        firstWhatsappAccountDisplayPhone,
      }
    },
  )

  return { items, total: Number(totalRow?.total ?? 0) }
}

export async function getLeadDetails(
  db: AppDatabase,
  config: AppConfig,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
): Promise<LeadDetailResponse> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !leadIsVisible(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  const conversationRows = await queryConversationRows(db, tenantId, leadId)
  const conversationRow = conversationRows[0] ?? null
  const conversations = conversationRows.map(toConversationView)
  const conversation = conversationRow ? toConversationView(conversationRow) : null
  const messageItems = conversationRow ? await loadMessages(db, tenantId, conversationRow.id) : []

  const windowExpiresAt = conversationRow?.lastInboundAt
    ? new Date(conversationRow.lastInboundAt.getTime() + 24 * 60 * 60 * 1000)
    : null

  return {
    lead: toLeadDetail(row, conversationRow),
    conversation,
    conversations,
    messages: messageItems,
    whatsapp: conversationRow?.accountId
      ? {
          displayPhoneNumber: conversationRow.accountDisplayPhone ?? '',
          status: conversationRow.accountStatus ?? 'disconnected',
          mode: config.whatsappMode,
          windowOpen: windowExpiresAt ? windowExpiresAt.getTime() > Date.now() : false,
          windowExpiresAt: toIso(windowExpiresAt),
        }
      : null,
  }
}

export async function createLead(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  input: CreateLeadInput,
  metadata: AuditMetadata,
): Promise<LeadDetail> {
  const phone = normalizePhone(input.phone)

  if (!isValidPhone(phone)) {
    throw new AppError(422, 'INVALID_PHONE', 'Informe um telefone válido com DDD e país.')
  }

  let ownerUserId = input.ownerUserId ?? null

  if (!can(context.user, 'leads:assign')) {
    ownerUserId = context.user.id
  } else if (ownerUserId) {
    await assertOwnerExists(db, tenantId, ownerUserId)
  }

  const [existing] = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.tenantId, tenantId), eq(leads.phoneNormalized, phone)))
    .limit(1)

  if (existing) {
    throw new AppError(409, 'LEAD_ALREADY_EXISTS', 'Já existe um lead com este telefone.', {
      leadId: existing.id,
    })
  }

  const now = new Date()

  try {
    const [created] = await db
      .insert(leads)
      .values({
        id: randomUUID(),
        tenantId,
        name: input.name,
        phoneNormalized: phone,
        phoneRaw: input.phone,
        source: input.source,
        status: 'new',
        ownerUserId,
        interestProcedure: input.interestProcedure || null,
        objective: input.objective || null,
        bodyRegion: input.bodyRegion || null,
        previousTreatment: input.previousTreatment || null,
        notes: input.notes || null,
        consentStatus: 'unknown',
        consentEvidence: 'Cadastro manual realizado pela equipe',
        lastContactAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    if (!created) {
      throw new Error('Falha ao criar lead.')
    }

    await recordAudit(db, {
      tenantId,
      actorUserId: context.user.id,
      action: 'lead.created',
      entityType: 'lead',
      entityId: created.id,
      metadata: { phone, source: input.source },
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    })

    const owner = ownerUserId
      ? await db.select({ name: users.name }).from(users).where(eq(users.id, ownerUserId)).limit(1)
      : []

    return toLeadDetail(
      {
        lead: created,
        ownerName: owner[0]?.name ?? null,
      },
      null,
    )
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'LEAD_ALREADY_EXISTS', 'Já existe um lead com este telefone.')
    }

    throw error
  }
}

export async function updateLead(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
  input: UpdateLeadInput,
  metadata: AuditMetadata,
): Promise<LeadDetail> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !leadIsVisible(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  if (input.ownerUserId !== undefined && !canManageAssignment(context.user)) {
    throw forbidden('Apenas administradores e gerentes podem alterar o responsável.')
  }

  if (input.ownerUserId) {
    await assertOwnerExists(db, tenantId, input.ownerUserId)
  }

  const now = new Date()
  const values: Partial<typeof leads.$inferInsert> = { updatedAt: now }

  if (input.name !== undefined) values.name = input.name
  if (input.status !== undefined) values.status = input.status
  if (input.ownerUserId !== undefined) values.ownerUserId = input.ownerUserId
  if (input.interestProcedure !== undefined) values.interestProcedure = input.interestProcedure
  if (input.objective !== undefined) values.objective = input.objective
  if (input.bodyRegion !== undefined) values.bodyRegion = input.bodyRegion
  if (input.previousTreatment !== undefined) values.previousTreatment = input.previousTreatment
  if (input.notes !== undefined) values.notes = input.notes
  if (input.consentTextVersion !== undefined) {
    values.consentTextVersion = input.consentTextVersion
  }

  if (input.consentStatus !== undefined) {
    values.consentStatus = input.consentStatus
    values.consentAt = input.consentStatus === 'unknown' ? null : now

    if (input.consentStatus === 'granted') {
      values.consentEvidence = 'Consentimento registrado manualmente pela equipe'
    } else if (input.consentStatus === 'revoked') {
      values.consentEvidence = row.lead.consentEvidence
    } else {
      values.consentEvidence = null
    }
  }

  const isOptOutTransition = input.status === 'opt_out' && !row.lead.optOutAt

  if (input.status === 'opt_out') {
    values.optOutAt = row.lead.optOutAt ?? now
    values.consentStatus = 'revoked'
    values.consentAt = row.lead.consentAt ?? now
  }

  let consentEvent: ConsentEvent | null = null
  let consentEventEvidence: string | null = null

  if (isOptOutTransition) {
    consentEvent = 'revoked_manual'
    consentEventEvidence = 'Lead marcado como opt-out pela equipe'
  } else if (input.consentStatus !== undefined && input.consentStatus !== row.lead.consentStatus) {
    consentEvent =
      input.consentStatus === 'granted'
        ? 'granted_manual'
        : input.consentStatus === 'revoked'
          ? 'revoked_manual'
          : 'reset_manual'
    consentEventEvidence =
      values.consentEvidence ?? 'Atualização manual de consentimento pela equipe'
  }

  if (consentEvent) {
    const event = consentEvent

    await db.transaction(async (tx) => {
      await tx
        .update(leads)
        .set(values)
        .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))

      await recordConsentEvent(tx, {
        tenantId,
        leadId,
        event,
        source: 'manual',
        evidence: consentEventEvidence,
        textVersion: values.consentTextVersion ?? row.lead.consentTextVersion,
        actorUserId: context.user.id,
        createdAt: now,
      })
    })
  } else {
    await db
      .update(leads)
      .set(values)
      .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))
  }

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: 'lead.updated',
    entityType: 'lead',
    entityId: leadId,
    metadata: { fields: Object.keys(input) },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  const updated = await findLeadRow(db, tenantId, leadId)
  const conversation = await findConversationRow(db, tenantId, leadId)

  if (!updated) {
    throw notFound('Lead não encontrado.')
  }

  return toLeadDetail(updated, conversation)
}

export async function claimLead(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
  metadata: AuditMetadata,
): Promise<LeadDetail> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row) {
    throw notFound('Lead não encontrado.')
  }

  if (row.lead.ownerUserId === context.user.id) {
    return toLeadDetail(row, await findConversationRow(db, tenantId, leadId))
  }

  if (row.lead.ownerUserId !== null) {
    throw new AppError(409, 'LEAD_ALREADY_CLAIMED', 'Este lead já possui um responsável.')
  }

  const now = new Date()
  await db
    .update(leads)
    .set({ ownerUserId: context.user.id, updatedAt: now })
    .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: 'lead.claimed',
    entityType: 'lead',
    entityId: leadId,
    metadata: { previousOwnerId: null },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  const updated = await findLeadRow(db, tenantId, leadId)

  if (!updated) {
    throw notFound('Lead não encontrado.')
  }

  return toLeadDetail(updated, await findConversationRow(db, tenantId, leadId))
}

export async function releaseLead(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
  metadata: AuditMetadata,
): Promise<LeadDetail> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !leadIsVisible(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  if (row.lead.ownerUserId === null) {
    return toLeadDetail(row, await findConversationRow(db, tenantId, leadId))
  }

  if (!can(context.user, 'leads:assign') && row.lead.ownerUserId !== context.user.id) {
    throw forbidden('Apenas o responsável ou a gestão podem liberar este lead.')
  }

  const now = new Date()
  await db
    .update(leads)
    .set({ ownerUserId: null, updatedAt: now })
    .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: 'lead.released',
    entityType: 'lead',
    entityId: leadId,
    metadata: { previousOwnerId: row.lead.ownerUserId },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  const updated = await findLeadRow(db, tenantId, leadId)

  if (!updated) {
    throw notFound('Lead não encontrado.')
  }

  return toLeadDetail(updated, await findConversationRow(db, tenantId, leadId))
}

export async function recordLeadConsent(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
  input: ConsentLeadInput,
  metadata: AuditMetadata,
): Promise<LeadDetail> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !canModifyLead(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  const now = new Date()
  const values: Partial<typeof leads.$inferInsert> = {
    consentStatus: input.status,
    consentEvidence: input.evidence,
    consentTextVersion: input.textVersion,
    consentAt: now,
    updatedAt: now,
  }

  if (input.status === 'revoked') {
    values.optOutAt = row.lead.optOutAt ?? now
  }

  const event: ConsentEvent = input.status === 'granted' ? 'granted_manual' : 'revoked_manual'

  await db.transaction(async (tx) => {
    await tx
      .update(leads)
      .set(values)
      .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))

    await recordConsentEvent(tx, {
      tenantId,
      leadId,
      event,
      source: 'manual',
      evidence: input.evidence,
      textVersion: input.textVersion,
      actorUserId: context.user.id,
      createdAt: now,
    })
  })

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: 'lead.consent_recorded',
    entityType: 'lead',
    entityId: leadId,
    metadata: { status: input.status, textVersion: input.textVersion },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  const updated = await findLeadRow(db, tenantId, leadId)

  if (!updated) {
    throw notFound('Lead não encontrado.')
  }

  return toLeadDetail(updated, await findConversationRow(db, tenantId, leadId))
}

export async function markConversationRead(
  db: AppDatabase,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
): Promise<void> {
  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !leadIsVisible(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  await db
    .update(conversations)
    .set({ unreadCount: 0, updatedAt: new Date() })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.leadId, leadId)))
}

export async function sendLeadMessage(
  db: AppDatabase,
  config: AppConfig,
  context: LeadAccessContext,
  tenantId: string,
  leadId: string,
  input: SendMessageInput,
  metadata: AuditMetadata,
): Promise<MessageView> {
  if (config.whatsappMode === 'disabled') {
    throw new AppError(
      503,
      'WHATSAPP_DISABLED',
      'O envio pelo WhatsApp está desabilitado neste ambiente.',
    )
  }

  const row = await findLeadRow(db, tenantId, leadId)

  if (!row || !leadIsVisible(context.user, row.lead.ownerUserId)) {
    throw notFound('Lead não encontrado.')
  }

  if (row.lead.optOutAt) {
    throw new AppError(
      409,
      'LEAD_OPT_OUT',
      'Este contato solicitou o descadastramento e não pode receber mensagens.',
    )
  }

  const conversationOptions = await db
    .select({
      id: conversations.id,
      label: whatsappAccounts.label,
      displayPhoneNumber: whatsappAccounts.displayPhoneNumber,
    })
    .from(conversations)
    .leftJoin(whatsappAccounts, eq(conversations.whatsappAccountId, whatsappAccounts.id))
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.leadId, leadId)))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))

  if (conversationOptions.length === 0) {
    throw new AppError(
      409,
      'NO_WHATSAPP_CONVERSATION',
      'Este lead ainda não possui conversa no WhatsApp.',
    )
  }

  if (input.conversationId) {
    const found = conversationOptions.some((option) => option.id === input.conversationId)

    if (!found) {
      throw new AppError(
        409,
        'CONVERSATION_NOT_FOUND',
        'A conversa informada não pertence a este lead.',
      )
    }
  } else if (conversationOptions.length > 1) {
    throw new AppError(
      409,
      'CONVERSATION_REQUIRED',
      'Este lead possui mais de uma conversa. Escolha por qual número enviar.',
      {
        conversations: conversationOptions.map((option) => ({
          id: option.id,
          label: option.label,
          displayPhoneNumber: option.displayPhoneNumber,
        })),
      },
    )
  }

  const conversationRow = await findConversationRow(db, tenantId, leadId, input.conversationId)

  if (!conversationRow?.accountId) {
    throw new AppError(
      409,
      'NO_WHATSAPP_CONVERSATION',
      'Este lead ainda não possui conversa no WhatsApp.',
    )
  }

  const [account] = await db
    .select()
    .from(whatsappAccounts)
    .where(
      and(
        eq(whatsappAccounts.id, conversationRow.accountId),
        eq(whatsappAccounts.tenantId, tenantId),
      ),
    )
    .limit(1)

  if (!account) {
    throw new AppError(409, 'WHATSAPP_ACCOUNT_NOT_FOUND', 'Número de WhatsApp não configurado.')
  }

  if (!account.isActive) {
    throw new AppError(
      409,
      'WHATSAPP_ACCOUNT_INACTIVE',
      'O número de WhatsApp desta conversa está inativo.',
    )
  }

  const windowExpiresAt = conversationRow.lastInboundAt
    ? new Date(conversationRow.lastInboundAt.getTime() + 24 * 60 * 60 * 1000)
    : null

  if (!windowExpiresAt || windowExpiresAt.getTime() <= Date.now()) {
    throw new AppError(
      422,
      'OUTSIDE_SERVICE_WINDOW',
      'A janela de 24 horas expirou. Use um template aprovado para retomar o contato.',
    )
  }

  const now = new Date()
  const result = await sendWhatsAppText(config, account, row.lead.phoneNormalized, input.body)

  const [stored] = await db
    .insert(messages)
    .values({
      id: randomUUID(),
      tenantId,
      conversationId: conversationRow.id,
      leadId,
      whatsappAccountId: account.id,
      direction: 'outbound',
      type: 'text',
      status: result.status,
      providerMessageId: result.providerMessageId,
      body: input.body,
      senderUserId: context.user.id,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      providerTimestamp: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()

  await db
    .update(conversations)
    .set({
      lastMessagePreview: input.body.slice(0, 240),
      lastMessageAt: now,
      unreadCount: 0,
      humanTakeover: true,
      updatedAt: now,
    })
    .where(eq(conversations.id, conversationRow.id))

  const statusesToHumanService: LeadStatus[] = ['new', 'first_contact', 'qualifying', 'waiting_sdr']

  if (statusesToHumanService.includes(row.lead.status)) {
    await db
      .update(leads)
      .set({ status: 'human_service', updatedAt: now })
      .where(and(eq(leads.id, leadId), eq(leads.tenantId, tenantId)))
  }

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: result.status === 'sent' ? 'lead.message_sent' : 'lead.message_failed',
    entityType: 'lead',
    entityId: leadId,
    metadata: { messageId: stored?.id, dryRun: result.dryRun, error: result.errorMessage },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  if (result.status === 'failed' || !stored) {
    throw new AppError(
      502,
      'WHATSAPP_SEND_FAILED',
      result.errorMessage ?? 'Não foi possível enviar a mensagem pelo WhatsApp.',
    )
  }

  return toMessageView({ message: stored, senderName: context.user.name })
}
