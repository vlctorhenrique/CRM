import { randomUUID } from 'node:crypto'
import type {
  CreateWhatsAppAccountInput,
  UpdateWhatsAppAccountInput,
  WhatsAppAccountView,
} from '@crm/shared'
import { and, asc, count, eq, gte, inArray, lt, ne } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import {
  messages,
  tenants,
  type WhatsAppAccountRecord,
  whatsappAccounts,
} from '../../db/schema/index.js'
import { recordAudit } from '../../lib/audit.js'
import { AppError, notFound } from '../../lib/errors.js'
import { encryptSecret, last4 } from '../../lib/secret-box.js'
import { getZonedDayBounds } from '../cadences/business-hours.js'

interface AuditMetadata {
  ip: string | null
  userAgent: string | null
}

function toView(
  account: WhatsAppAccountRecord,
  config: AppConfig,
  sentToday = 0,
): WhatsAppAccountView {
  return {
    id: account.id,
    label: account.label,
    productLine: account.productLine,
    agency: account.agency,
    phoneNumberId: account.phoneNumberId,
    wabaId: account.wabaId,
    displayPhoneNumber: account.displayPhoneNumber,
    status: account.status,
    isActive: account.isActive,
    dailySendLimit: account.dailySendLimit,
    sentToday,
    initialMessage: account.initialMessage,
    aiEnabled: account.aiEnabled,
    mode: config.whatsappMode,
    credentialsConfigured: Boolean(account.accessTokenEncrypted || config.whatsappAccessToken),
    hasAccessToken: Boolean(account.accessTokenEncrypted),
    accessTokenLast4: account.accessTokenLast4,
    updatedAt: account.updatedAt.toISOString(),
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error

  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return false
    }

    if ('code' in current && (current as { code?: string }).code === '23505') {
      return true
    }

    current = (current as { cause?: unknown }).cause
  }

  return false
}

async function tenantTimezone(db: AppDatabase, tenantId: string): Promise<string> {
  const [tenant] = await db
    .select({ timezone: tenants.timezone })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1)

  if (!tenant) {
    throw notFound('Clínica não encontrada.')
  }

  return tenant.timezone
}

export async function countSentTodayByAccount(
  db: AppDatabase,
  tenantId: string,
  accountIds: string[],
  timezone: string,
  now = new Date(),
): Promise<Map<string, number>> {
  const result = new Map<string, number>()

  if (accountIds.length === 0) {
    return result
  }

  const { start, end } = getZonedDayBounds(now, timezone)
  const rows = await db
    .select({ accountId: messages.whatsappAccountId, total: count() })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.direction, 'outbound'),
        gte(messages.createdAt, start),
        lt(messages.createdAt, end),
        inArray(messages.whatsappAccountId, accountIds),
      ),
    )
    .groupBy(messages.whatsappAccountId)

  for (const row of rows) {
    result.set(row.accountId, Number(row.total))
  }

  return result
}

async function sentTodayFor(
  db: AppDatabase,
  tenantId: string,
  accountId: string,
  now = new Date(),
): Promise<number> {
  const timezone = await tenantTimezone(db, tenantId)
  const counts = await countSentTodayByAccount(db, tenantId, [accountId], timezone, now)
  return counts.get(accountId) ?? 0
}

async function findPrimaryAccount(
  db: AppDatabase,
  tenantId: string,
): Promise<WhatsAppAccountRecord | null> {
  const [account] = await db
    .select()
    .from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.isActive, true)))
    .orderBy(asc(whatsappAccounts.createdAt))
    .limit(1)

  return account ?? null
}

function buildUpdateValues(
  input: UpdateWhatsAppAccountInput,
  config: AppConfig,
): Partial<typeof whatsappAccounts.$inferInsert> {
  const values: Partial<typeof whatsappAccounts.$inferInsert> = {
    updatedAt: new Date(),
  }

  if (input.label !== undefined) values.label = input.label
  if (input.productLine !== undefined) values.productLine = input.productLine
  if (input.agency !== undefined) values.agency = input.agency
  if (input.phoneNumberId !== undefined) values.phoneNumberId = input.phoneNumberId
  if (input.wabaId !== undefined) values.wabaId = input.wabaId
  if (input.displayPhoneNumber !== undefined) {
    values.displayPhoneNumber = input.displayPhoneNumber
  }
  if (input.initialMessage !== undefined) values.initialMessage = input.initialMessage
  if (input.dailySendLimit !== undefined) values.dailySendLimit = input.dailySendLimit
  if (input.aiEnabled !== undefined) values.aiEnabled = input.aiEnabled
  if (input.status !== undefined) values.status = input.status

  if (input.accessToken !== undefined) {
    if (!config.whatsappCredentialsKey) {
      throw new AppError(
        503,
        'WHATSAPP_CREDENTIALS_KEY_MISSING',
        'Configure WHATSAPP_CREDENTIALS_KEY para armazenar tokens por número.',
      )
    }

    values.accessTokenEncrypted = encryptSecret(input.accessToken, config.whatsappCredentialsKey)
    values.accessTokenLast4 = last4(input.accessToken)
  }

  return values
}

export async function listWhatsAppAccounts(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
): Promise<WhatsAppAccountView[]> {
  const accounts = await db
    .select()
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.tenantId, tenantId))
    .orderBy(asc(whatsappAccounts.createdAt))
  const timezone = await tenantTimezone(db, tenantId)
  const sent = await countSentTodayByAccount(
    db,
    tenantId,
    accounts.map((account) => account.id),
    timezone,
  )

  return accounts.map((account) => toView(account, config, sent.get(account.id) ?? 0))
}

export async function getWhatsAppAccount(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
): Promise<WhatsAppAccountView | null> {
  const account = await findPrimaryAccount(db, tenantId)

  if (!account) {
    return null
  }

  return toView(account, config, await sentTodayFor(db, tenantId, account.id))
}

export async function createWhatsAppAccount(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
  actorUserId: string,
  input: CreateWhatsAppAccountInput,
  metadata: AuditMetadata,
): Promise<WhatsAppAccountView> {
  const [phoneInUse] = await db
    .select({ id: whatsappAccounts.id })
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.phoneNumberId, input.phoneNumberId))
    .limit(1)

  if (phoneInUse) {
    throw new AppError(
      409,
      'PHONE_NUMBER_ID_IN_USE',
      'Este phone number ID já está vinculado a outra clínica.',
    )
  }

  const now = new Date()
  const values = buildUpdateValues(input, config)

  try {
    const [created] = await db
      .insert(whatsappAccounts)
      .values({
        id: randomUUID(),
        tenantId,
        label: input.label,
        productLine: input.productLine ?? null,
        agency: input.agency ?? null,
        phoneNumberId: input.phoneNumberId,
        wabaId: input.wabaId ?? null,
        displayPhoneNumber: input.displayPhoneNumber,
        status: input.status ?? 'disconnected',
        isActive: true,
        dailySendLimit: input.dailySendLimit ?? null,
        accessTokenEncrypted: values.accessTokenEncrypted ?? null,
        accessTokenLast4: values.accessTokenLast4 ?? null,
        initialMessage: input.initialMessage ?? null,
        aiEnabled: input.aiEnabled ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    if (!created) {
      throw new Error('Falha ao criar número de WhatsApp.')
    }

    await recordAudit(db, {
      tenantId,
      actorUserId,
      action: 'whatsapp.account_created',
      entityType: 'whatsapp_account',
      entityId: created.id,
      metadata: {
        label: created.label,
        phoneNumberId: created.phoneNumberId,
        hasAccessToken: Boolean(created.accessTokenEncrypted),
      },
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    })

    return toView(created, config, 0)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(
        409,
        'PHONE_NUMBER_ID_IN_USE',
        'Este phone number ID já está vinculado a outra clínica.',
      )
    }

    throw error
  }
}

export async function updateWhatsAppAccountById(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
  actorUserId: string,
  accountId: string,
  input: UpdateWhatsAppAccountInput,
  metadata: AuditMetadata,
): Promise<WhatsAppAccountView> {
  const [account] = await db
    .select()
    .from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.id, accountId), eq(whatsappAccounts.tenantId, tenantId)))
    .limit(1)

  if (!account) {
    throw notFound('Número de WhatsApp não encontrado.')
  }

  if (input.phoneNumberId) {
    const [phoneInUse] = await db
      .select({ id: whatsappAccounts.id })
      .from(whatsappAccounts)
      .where(
        and(
          eq(whatsappAccounts.phoneNumberId, input.phoneNumberId),
          ne(whatsappAccounts.id, accountId),
        ),
      )
      .limit(1)

    if (phoneInUse) {
      throw new AppError(
        409,
        'PHONE_NUMBER_ID_IN_USE',
        'Este phone number ID já está vinculado a outra clínica.',
      )
    }
  }

  const values = buildUpdateValues(input, config)

  try {
    const [updated] = await db
      .update(whatsappAccounts)
      .set(values)
      .where(and(eq(whatsappAccounts.id, accountId), eq(whatsappAccounts.tenantId, tenantId)))
      .returning()

    if (!updated) {
      throw notFound('Número de WhatsApp não encontrado.')
    }

    await recordAudit(db, {
      tenantId,
      actorUserId,
      action: 'whatsapp.account_updated',
      entityType: 'whatsapp_account',
      entityId: updated.id,
      metadata: {
        fields: Object.keys(input),
        hasAccessToken: Boolean(updated.accessTokenEncrypted),
      },
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    })

    return toView(updated, config, await sentTodayFor(db, tenantId, updated.id))
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(
        409,
        'PHONE_NUMBER_ID_IN_USE',
        'Este phone number ID já está vinculado a outra clínica.',
      )
    }

    throw error
  }
}

export async function updateWhatsAppAccount(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
  actorUserId: string,
  input: UpdateWhatsAppAccountInput,
  metadata: AuditMetadata,
): Promise<WhatsAppAccountView> {
  const account = await findPrimaryAccount(db, tenantId)

  if (!account) {
    throw notFound('Número de WhatsApp não configurado para esta clínica.')
  }

  return updateWhatsAppAccountById(
    db,
    config,
    tenantId,
    actorUserId,
    account.id,
    input,
    metadata,
  )
}

export async function deactivateWhatsAppAccount(
  db: AppDatabase,
  config: AppConfig,
  tenantId: string,
  actorUserId: string,
  accountId: string,
  metadata: AuditMetadata,
): Promise<WhatsAppAccountView> {
  const [account] = await db
    .select()
    .from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.id, accountId), eq(whatsappAccounts.tenantId, tenantId)))
    .limit(1)

  if (!account) {
    throw notFound('Número de WhatsApp não encontrado.')
  }

  if (!account.isActive) {
    throw new AppError(409, 'ACCOUNT_ALREADY_INACTIVE', 'Este número já está desativado.')
  }

  const [activeRow] = await db
    .select({ total: count() })
    .from(whatsappAccounts)
    .where(
      and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.isActive, true)),
    )

  if (Number(activeRow?.total ?? 0) <= 1) {
    throw new AppError(
      409,
      'LAST_ACTIVE_ACCOUNT',
      'Não é possível desativar o último número ativo da clínica.',
    )
  }

  const now = new Date()
  const [updated] = await db
    .update(whatsappAccounts)
    .set({ isActive: false, status: 'disconnected', updatedAt: now })
    .where(and(eq(whatsappAccounts.id, accountId), eq(whatsappAccounts.tenantId, tenantId)))
    .returning()

  if (!updated) {
    throw notFound('Número de WhatsApp não encontrado.')
  }

  await recordAudit(db, {
    tenantId,
    actorUserId,
    action: 'whatsapp.account_deactivated',
    entityType: 'whatsapp_account',
    entityId: updated.id,
    metadata: { label: updated.label },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  return toView(updated, config, 0)
}

export async function ensureWhatsAppAccount(
  db: AppDatabase,
  tenantId: string,
  input: {
    phoneNumberId: string
    displayPhoneNumber: string
    label?: string
    status?: 'connected' | 'disconnected' | 'error'
    initialMessage: string
  },
): Promise<WhatsAppAccountRecord> {
  const [existing] = await db
    .select()
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.tenantId, tenantId))
    .orderBy(asc(whatsappAccounts.createdAt))
    .limit(1)

  if (existing) {
    return existing
  }

  const now = new Date()
  const [account] = await db
    .insert(whatsappAccounts)
    .values({
      id: randomUUID(),
      tenantId,
      phoneNumberId: input.phoneNumberId,
      displayPhoneNumber: input.displayPhoneNumber,
      label: input.label ?? 'Principal',
      status: input.status ?? 'disconnected',
      initialMessage: input.initialMessage,
      aiEnabled: false,
      createdAt: now,
      updatedAt: now,
    })
    .returning()

  if (!account) {
    throw new Error('Falha ao configurar o número de WhatsApp.')
  }

  return account
}
