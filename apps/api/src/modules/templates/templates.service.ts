import { randomUUID } from 'node:crypto'
import type {
  AuthUser,
  CreateTemplateInput,
  MessageTemplateView,
  TemplateListResponse,
  TemplateStatus,
  TemplateSyncResult,
  UpdateTemplateInput,
} from '@crm/shared'
import { and, asc, count, eq, ilike, inArray } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import { messageTemplates, whatsappAccounts } from '../../db/schema/index.js'
import { recordAudit } from '../../lib/audit.js'
import { AppError } from '../../lib/errors.js'
import { extractTemplateVariables, TEMPLATE_VARIABLES } from '../cadences/template-render.js'
import { listMetaTemplates } from './meta-templates.client.js'

interface TemplateContext {
  user: AuthUser
}

const META_STATUS_MAP: Record<string, TemplateStatus> = {
  APPROVED: 'approved',
  PENDING: 'pending',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  DISABLED: 'paused',
}

const VARIABLE_AT_START = /^\s*\{\{[^{}]+\}\}/
const VARIABLE_AT_END = /\{\{[^{}]+\}\}\s*$/

function templateBodyWarnings(body: string): string[] {
  const warnings: string[] = []

  if (VARIABLE_AT_START.test(body)) {
    warnings.push('O corpo começa com uma variável; a Meta pode rejeitar o template.')
  }

  if (VARIABLE_AT_END.test(body)) {
    warnings.push('O corpo termina com uma variável; a Meta pode rejeitar o template.')
  }

  return warnings
}

function toView(row: typeof messageTemplates.$inferSelect): MessageTemplateView {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    language: row.language,
    body: row.body,
    variables: row.variables,
    variableOrder: row.variableOrder,
    warnings: templateBodyWarnings(row.body),
    status: row.status,
    metaTemplateId: row.metaTemplateId,
    metaTemplateName: row.metaTemplateName,
    metaLanguage: row.metaLanguage,
    metaSyncedAt: row.metaSyncedAt?.toISOString() ?? null,
    rejectionReason: row.rejectionReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function validateVariables(body: string): string[] {
  const variables = extractTemplateVariables(body)
  const unknown = variables.filter(
    (variable) => !(TEMPLATE_VARIABLES as readonly string[]).includes(variable),
  )

  if (unknown.length > 0) {
    throw new AppError(
      422,
      'UNKNOWN_TEMPLATE_VARIABLE',
      `Variáveis não suportadas: ${unknown.join(', ')}`,
    )
  }

  return variables
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }

  const candidate = error as { code?: unknown; cause?: unknown }

  if (candidate.code === '23505') {
    return true
  }

  return isUniqueViolation(candidate.cause)
}

export async function listTemplates(
  db: AppDatabase,
  tenantId: string,
  filters: {
    status?: TemplateStatus | undefined
    search?: string | undefined
    limit: number
    offset: number
  },
): Promise<TemplateListResponse> {
  const conditions = [eq(messageTemplates.tenantId, tenantId)]

  if (filters.status) {
    conditions.push(eq(messageTemplates.status, filters.status))
  }

  if (filters.search) {
    conditions.push(ilike(messageTemplates.name, `%${filters.search}%`))
  }

  const where = and(...conditions)
  const [totalRow] = await db.select({ total: count() }).from(messageTemplates).where(where)
  const rows = await db
    .select()
    .from(messageTemplates)
    .where(where)
    .orderBy(messageTemplates.name)
    .limit(filters.limit)
    .offset(filters.offset)

  return { items: rows.map(toView), total: Number(totalRow?.total ?? 0) }
}

export async function getTemplate(
  db: AppDatabase,
  tenantId: string,
  templateId: string,
): Promise<MessageTemplateView> {
  const [row] = await db
    .select()
    .from(messageTemplates)
    .where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.tenantId, tenantId)))
    .limit(1)

  if (!row) {
    throw new AppError(404, 'TEMPLATE_NOT_FOUND', 'Template não encontrado.')
  }

  return toView(row)
}

export async function createTemplate(
  db: AppDatabase,
  context: TemplateContext,
  tenantId: string,
  input: CreateTemplateInput,
): Promise<MessageTemplateView> {
  const variables = validateVariables(input.body)

  try {
    const [row] = await db
      .insert(messageTemplates)
      .values({
        id: randomUUID(),
        tenantId,
        name: input.name,
        category: input.category,
        language: input.language,
        body: input.body,
        variables,
        variableOrder: variables,
        status: 'draft',
        metaTemplateName: input.metaTemplateName ?? null,
        metaLanguage: input.metaLanguage ?? input.language,
        createdByUserId: context.user.id,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()

    if (!row) {
      throw new AppError(500, 'TEMPLATE_CREATE_FAILED', 'Não foi possível criar o template.')
    }

    return toView(row)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'TEMPLATE_ALREADY_EXISTS', 'Já existe um template com este nome.')
    }

    throw error
  }
}

export async function updateTemplate(
  db: AppDatabase,
  tenantId: string,
  templateId: string,
  input: UpdateTemplateInput,
): Promise<MessageTemplateView> {
  const [current] = await db
    .select()
    .from(messageTemplates)
    .where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.tenantId, tenantId)))
    .limit(1)

  if (!current) {
    throw new AppError(404, 'TEMPLATE_NOT_FOUND', 'Template não encontrado.')
  }

  if (input.body !== undefined && current.status === 'approved') {
    throw new AppError(
      409,
      'APPROVED_TEMPLATE_LOCKED',
      'O corpo de um template aprovado é somente leitura. Sincronize e edite na Meta.',
    )
  }

  const values: Partial<typeof messageTemplates.$inferInsert> = { updatedAt: new Date() }

  if (input.name !== undefined) values.name = input.name
  if (input.category !== undefined) values.category = input.category
  if (input.language !== undefined) values.language = input.language
  if (input.metaTemplateName !== undefined) {
    values.metaTemplateName = input.metaTemplateName ?? null
  }
  if (input.metaLanguage !== undefined) values.metaLanguage = input.metaLanguage
  if (input.body !== undefined) {
    const variables = validateVariables(input.body)
    values.body = input.body
    values.variables = variables
    values.variableOrder = variables
  }

  try {
    const [row] = await db
      .update(messageTemplates)
      .set(values)
      .where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.tenantId, tenantId)))
      .returning()

    if (!row) {
      throw new AppError(404, 'TEMPLATE_NOT_FOUND', 'Template não encontrado.')
    }

    return toView(row)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'TEMPLATE_ALREADY_EXISTS', 'Já existe um template com este nome.')
    }

    throw error
  }
}

export async function syncMetaTemplates(
  db: AppDatabase,
  config: AppConfig,
  context: TemplateContext,
  tenantId: string,
  input: { whatsappAccountId?: string | undefined },
): Promise<TemplateSyncResult> {
  const conditions = [eq(whatsappAccounts.tenantId, tenantId)]

  if (input.whatsappAccountId) {
    conditions.push(eq(whatsappAccounts.id, input.whatsappAccountId))
  }

  const accounts = await db
    .select()
    .from(whatsappAccounts)
    .where(and(...conditions))
    .orderBy(asc(whatsappAccounts.createdAt))

  const account = input.whatsappAccountId
    ? accounts[0]
    : (accounts.find((candidate) => candidate.wabaId) ?? accounts[0])

  if (!account) {
    throw new AppError(
      404,
      'WHATSAPP_ACCOUNT_NOT_FOUND',
      'Conta de WhatsApp não encontrada para este tenant.',
    )
  }

  const metaTemplates = await listMetaTemplates(config, account)
  const rows = await db
    .select()
    .from(messageTemplates)
    .where(eq(messageTemplates.tenantId, tenantId))

  const localByMetaKey = new Map<string, (typeof rows)[number]>()

  for (const row of rows) {
    if (row.metaTemplateName) {
      localByMetaKey.set(`${row.metaTemplateName}\u0000${row.metaLanguage}`, row)
    }
  }

  const syncedAt = new Date()
  const unlinked: TemplateSyncResult['unlinked'] = []
  let synced = 0

  for (const metaTemplate of metaTemplates) {
    const key = `${metaTemplate.name}\u0000${metaTemplate.language}`
    const local = localByMetaKey.get(key)

    if (!local) {
      unlinked.push({
        metaTemplateId: metaTemplate.id,
        name: metaTemplate.name,
        language: metaTemplate.language,
        status: metaTemplate.status,
        category: metaTemplate.category,
        rejectedReason: metaTemplate.rejected_reason ?? null,
      })
      continue
    }

    const status = META_STATUS_MAP[metaTemplate.status]

    if (!status) {
      continue
    }

    await db
      .update(messageTemplates)
      .set({
        status,
        metaTemplateId: metaTemplate.id,
        metaSyncedAt: syncedAt,
        rejectionReason: metaTemplate.rejected_reason ?? null,
        updatedAt: syncedAt,
      })
      .where(and(eq(messageTemplates.id, local.id), eq(messageTemplates.tenantId, tenantId)))

    synced += 1
  }

  await recordAudit(db, {
    tenantId,
    actorUserId: context.user.id,
    action: 'templates.meta_sync',
    entityType: 'whatsapp_account',
    entityId: account.id,
    metadata: { synced, unlinked: unlinked.length },
  })

  return { synced, unlinked }
}

export interface TemplateReadinessIssue {
  templateId: string
  name: string | null
  status: TemplateStatus | null
  reason: 'missing' | 'not_approved' | 'not_linked'
}

async function findTemplateReadinessIssues(
  db: AppDatabase,
  tenantId: string,
  templateIds: string[],
  requireMetaLink: boolean,
): Promise<TemplateReadinessIssue[]> {
  const uniqueIds = [...new Set(templateIds)]

  if (uniqueIds.length === 0) {
    return []
  }

  const rows = await db
    .select({
      id: messageTemplates.id,
      name: messageTemplates.name,
      status: messageTemplates.status,
      metaTemplateName: messageTemplates.metaTemplateName,
    })
    .from(messageTemplates)
    .where(and(eq(messageTemplates.tenantId, tenantId), inArray(messageTemplates.id, uniqueIds)))
  const byId = new Map(rows.map((row) => [row.id, row]))
  const issues: TemplateReadinessIssue[] = []

  for (const templateId of uniqueIds) {
    const row = byId.get(templateId)

    if (!row) {
      issues.push({ templateId, name: null, status: null, reason: 'missing' })
      continue
    }

    if (row.status !== 'approved') {
      issues.push({
        templateId,
        name: row.name,
        status: row.status,
        reason: 'not_approved',
      })
      continue
    }

    if (requireMetaLink && !row.metaTemplateName) {
      issues.push({
        templateId,
        name: row.name,
        status: row.status,
        reason: 'not_linked',
      })
    }
  }

  return issues
}

export async function assertApprovedTemplates(
  db: AppDatabase,
  tenantId: string,
  templateIds: string[],
): Promise<void> {
  const issues = await findTemplateReadinessIssues(db, tenantId, templateIds, false)

  if (issues.length > 0) {
    throw new AppError(
      409,
      'TEMPLATE_NOT_APPROVED',
      'Todos os passos da cadência exigem templates aprovados existentes.',
    )
  }
}

export async function assertEnrollmentTemplates(
  db: AppDatabase,
  tenantId: string,
  templateIds: string[],
): Promise<void> {
  const issues = await findTemplateReadinessIssues(db, tenantId, templateIds, true)

  if (issues.length > 0) {
    throw new AppError(
      422,
      'TEMPLATE_NOT_APPROVED',
      'Todos os passos da cadência exigem templates aprovados e vinculados à Meta.',
      { templates: issues },
    )
  }
}
