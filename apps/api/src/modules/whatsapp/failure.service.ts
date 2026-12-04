import { randomUUID } from 'node:crypto'
import { and, desc, eq, gte, ne } from 'drizzle-orm'
import type { AppDatabase } from '../../db/client.js'
import {
  cadenceEnrollments,
  cadenceTasks,
  leads,
  messages,
  notifications,
  users,
  type WhatsAppAccountRecord,
} from '../../db/schema/index.js'
import { can } from '../../lib/permissions.js'

export type WhatsAppFailureKind = 'permanent' | 'transient' | 'throttled'

export const PERMANENT_FAILURE_ALERT_THRESHOLD = 3

const PERMANENT_ERROR_CODES = new Set([
  131021, 131026, 131045, 131047, 132000, 132001, 132012, 132015, 132016,
])
const THROTTLED_ERROR_CODES = new Set([131048, 131049, 131056, 131064])

export function classifyWhatsAppError(code: number | null | undefined): WhatsAppFailureKind {
  if (code === null || code === undefined) {
    return 'transient'
  }

  if (PERMANENT_ERROR_CODES.has(code)) {
    return 'permanent'
  }

  if (THROTTLED_ERROR_CODES.has(code)) {
    return 'throttled'
  }

  return 'transient'
}

export function describeWhatsAppFailure(
  code: number | null | undefined,
  message: string | null | undefined,
): string {
  const reason = message?.trim() || 'falha no envio pelo WhatsApp'
  return code !== null && code !== undefined ? `Código ${code}: ${reason}` : reason
}

export function nextDayRetryAt(now: Date): Date {
  return new Date(now.getTime() + 24 * 60 * 60 * 1000)
}

export async function applyPermanentFailure(
  db: AppDatabase,
  input: {
    tenantId: string
    leadId: string
    enrollmentId?: string | null
    taskId?: string | null
    attempts?: number
    reason: string
    now: Date
  },
): Promise<void> {
  const error = input.reason.slice(0, 500)

  if (input.taskId) {
    const values: Partial<typeof cadenceTasks.$inferInsert> = {
      status: 'failed',
      error,
      lockedAt: null,
      nextAttemptAt: null,
      updatedAt: input.now,
    }

    if (input.attempts !== undefined) {
      values.attempts = input.attempts
    }

    await db
      .update(cadenceTasks)
      .set(values)
      .where(and(eq(cadenceTasks.id, input.taskId), eq(cadenceTasks.tenantId, input.tenantId)))
  }

  if (input.enrollmentId) {
    await db
      .update(cadenceEnrollments)
      .set({
        status: 'cancelled',
        cancelReason: error,
        cancelledAt: input.now,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(cadenceEnrollments.id, input.enrollmentId),
          eq(cadenceEnrollments.tenantId, input.tenantId),
        ),
      )

    await db
      .update(cadenceTasks)
      .set({ status: 'cancelled', error, lockedAt: null, updatedAt: input.now })
      .where(
        and(
          eq(cadenceTasks.enrollmentId, input.enrollmentId),
          eq(cadenceTasks.tenantId, input.tenantId),
          eq(cadenceTasks.status, 'pending'),
        ),
      )
  }

  await db
    .update(leads)
    .set({ status: 'lost', updatedAt: input.now })
    .where(
      and(
        eq(leads.id, input.leadId),
        eq(leads.tenantId, input.tenantId),
        ne(leads.status, 'opt_out'),
      ),
    )
}

export async function rescheduleTask(
  db: AppDatabase,
  input: {
    tenantId: string
    taskId: string
    nextAttemptAt: Date
    error: string
    now: Date
    attempts?: number
  },
): Promise<void> {
  const values: Partial<typeof cadenceTasks.$inferInsert> = {
    status: 'pending',
    nextAttemptAt: input.nextAttemptAt,
    error: input.error.slice(0, 500),
    lockedAt: null,
    updatedAt: input.now,
  }

  if (input.attempts !== undefined) {
    values.attempts = input.attempts
  }

  await db
    .update(cadenceTasks)
    .set(values)
    .where(and(eq(cadenceTasks.id, input.taskId), eq(cadenceTasks.tenantId, input.tenantId)))
}

export async function notifyAccountFailureSpike(
  db: AppDatabase,
  account: WhatsAppAccountRecord,
  now: Date,
): Promise<void> {
  const recent = await db
    .select({ status: messages.status, errorCode: messages.errorCode })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, account.tenantId),
        eq(messages.whatsappAccountId, account.id),
        eq(messages.direction, 'outbound'),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(PERMANENT_FAILURE_ALERT_THRESHOLD)

  let consecutive = 0

  for (const row of recent) {
    if (row.status !== 'failed' || classifyWhatsAppError(row.errorCode) !== 'permanent') {
      break
    }

    consecutive += 1
  }

  if (consecutive < PERMANENT_FAILURE_ALERT_THRESHOLD) {
    return
  }

  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const [existing] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.tenantId, account.tenantId),
        eq(notifications.type, 'system'),
        eq(notifications.entityType, 'whatsapp_account'),
        eq(notifications.entityId, account.id),
        gte(notifications.createdAt, since),
      ),
    )
    .limit(1)

  if (existing) {
    return
  }

  const tenantUsers = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(eq(users.tenantId, account.tenantId), eq(users.status, 'active')))
  const recipients = tenantUsers.filter((user) => can(user, 'cadences:manage'))

  if (recipients.length === 0) {
    return
  }

  await db.insert(notifications).values(
    recipients.map((user) => ({
      id: randomUUID(),
      tenantId: account.tenantId,
      userId: user.id,
      type: 'system',
      title: 'Falhas permanentes no WhatsApp',
      body: `O número ${account.label} acumulou ${consecutive} falhas permanentes consecutivas. Verifique a qualidade do número e dos templates.`,
      entityType: 'whatsapp_account',
      entityId: account.id,
      createdAt: now,
    })),
  )
}
