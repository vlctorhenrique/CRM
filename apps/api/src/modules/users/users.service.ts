import { randomUUID } from 'node:crypto'
import type { AuthUser, CreateUserInput, UpdateUserInput, UserRole } from '@crm/shared'
import { and, asc, eq, isNull, ne } from 'drizzle-orm'
import type { AppDatabase } from '../../db/client.js'
import { refreshTokens, users } from '../../db/schema/index.js'
import { recordAudit } from '../../lib/audit.js'
import { hashPassword } from '../../lib/crypto.js'
import { AppError, notFound } from '../../lib/errors.js'
import { toAuthUser } from '../../lib/session.js'

export interface AuditMetadata {
  ip: string | null
  userAgent: string | null
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  )
}

export async function listUsers(db: AppDatabase, tenantId: string): Promise<AuthUser[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.tenantId, tenantId))
    .orderBy(asc(users.name))

  return rows.map(toAuthUser)
}

export async function createUser(
  db: AppDatabase,
  tenantId: string,
  actorUserId: string,
  actorRole: UserRole,
  input: CreateUserInput,
  metadata: AuditMetadata,
): Promise<AuthUser> {
  if (actorRole !== 'admin' && actorRole !== 'manager') {
    throw new AppError(403, 'FORBIDDEN', 'Você não tem permissão para criar usuários.')
  }

  if (actorRole === 'manager' && input.role !== 'sdr') {
    throw new AppError(403, 'FORBIDDEN', 'Gerentes só podem criar usuários SDR.')
  }

  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.email, input.email)))
    .limit(1)

  if (existing) {
    throw new AppError(409, 'EMAIL_IN_USE', 'Já existe um usuário com este e-mail nesta clínica.')
  }

  const now = new Date()
  const passwordHash = await hashPassword(input.password)

  try {
    const [created] = await db
      .insert(users)
      .values({
        id: randomUUID(),
        tenantId,
        name: input.name,
        email: input.email,
        passwordHash,
        role: input.role,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        status: users.status,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
      })

    if (!created) {
      throw new Error('Falha ao criar usuário.')
    }

    await recordAudit(db, {
      tenantId,
      actorUserId,
      action: 'user.created',
      entityType: 'user',
      entityId: created.id,
      metadata: { email: created.email, role: created.role },
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    })

    return toAuthUser(created)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'EMAIL_IN_USE', 'Já existe um usuário com este e-mail nesta clínica.')
    }

    throw error
  }
}

export async function updateUser(
  db: AppDatabase,
  tenantId: string,
  actorUserId: string,
  actorRole: UserRole,
  userId: string,
  input: UpdateUserInput,
  metadata: AuditMetadata,
): Promise<AuthUser> {
  if (actorRole !== 'admin' && actorRole !== 'manager') {
    throw new AppError(403, 'FORBIDDEN', 'Você não tem permissão para editar usuários.')
  }

  const [target] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, userId), eq(users.tenantId, tenantId)))
    .limit(1)

  if (!target) {
    throw notFound('Usuário não encontrado.')
  }

  if (actorRole === 'manager') {
    if (target.role !== 'sdr') {
      throw new AppError(403, 'FORBIDDEN', 'Gerentes só podem ativar ou desativar usuários SDR.')
    }

    if (Object.keys(input).some((field) => field !== 'status')) {
      throw new AppError(403, 'FORBIDDEN', 'Gerentes só podem ativar ou desativar usuários SDR.')
    }
  }

  if (target.id === actorUserId && input.status === 'disabled') {
    throw new AppError(
      400,
      'SELF_DISABLE_NOT_ALLOWED',
      'Você não pode desativar seu próprio usuário.',
    )
  }

  if (target.id === actorUserId && input.role && input.role !== target.role) {
    throw new AppError(
      400,
      'SELF_ROLE_CHANGE_NOT_ALLOWED',
      'Você não pode alterar seu próprio perfil.',
    )
  }

  const removesActiveAdmin =
    target.role === 'admin' &&
    target.status === 'active' &&
    ((input.role !== undefined && input.role !== 'admin') || input.status === 'disabled')

  if (removesActiveAdmin) {
    const activeAdmins = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.role, 'admin'), eq(users.status, 'active')))

    if (activeAdmins.length <= 1) {
      throw new AppError(
        400,
        'LAST_ADMIN_NOT_ALLOWED',
        'A clínica precisa manter ao menos um administrador ativo.',
      )
    }
  }

  if (input.email && input.email !== target.email) {
    const [conflict] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.tenantId, tenantId), eq(users.email, input.email), ne(users.id, target.id)),
      )
      .limit(1)

    if (conflict) {
      throw new AppError(409, 'EMAIL_IN_USE', 'Já existe um usuário com este e-mail nesta clínica.')
    }
  }

  const now = new Date()
  const changes: Partial<typeof users.$inferInsert> = {
    updatedAt: now,
  }

  if (input.name !== undefined) {
    changes.name = input.name
  }

  if (input.role !== undefined) {
    changes.role = input.role
  }

  if (input.status !== undefined) {
    changes.status = input.status
  }

  if (input.password !== undefined) {
    changes.passwordHash = await hashPassword(input.password)
  }

  const [updated] = await db
    .update(users)
    .set(changes)
    .where(and(eq(users.id, target.id), eq(users.tenantId, tenantId)))
    .returning({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })

  if (!updated) {
    throw notFound('Usuário não encontrado.')
  }

  if (input.status === 'disabled' || input.password !== undefined) {
    await db
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(refreshTokens.tenantId, tenantId),
          eq(refreshTokens.userId, updated.id),
          isNull(refreshTokens.revokedAt),
        ),
      )
  }

  const changedFields = Object.keys(input).filter((field) => field !== 'password')

  await recordAudit(db, {
    tenantId,
    actorUserId,
    action: 'user.updated',
    entityType: 'user',
    entityId: updated.id,
    metadata: {
      fields: changedFields,
      passwordReset: input.password !== undefined,
    },
    ip: metadata.ip,
    userAgent: metadata.userAgent,
  })

  return toAuthUser(updated)
}
