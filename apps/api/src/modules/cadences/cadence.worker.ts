import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm'
import type { AppConfig } from '../../config/env.js'
import type { AppDatabase } from '../../db/client.js'
import {
  cadenceEnrollments,
  cadenceSteps,
  cadenceTasks,
  conversations,
  leads,
  messages,
  messageTemplates,
  notifications,
  tenants,
  whatsappAccounts,
} from '../../db/schema/index.js'
import { describeEligibilityReason, getCadenceEligibility } from '../../lib/consent.js'
import { expireStaleConsentPrompts } from '../whatsapp/consent-prompt.service.js'
import {
  applyPermanentFailure,
  classifyWhatsAppError,
  describeWhatsAppFailure,
  nextDayRetryAt,
  notifyAccountFailureSpike,
  rescheduleTask,
} from '../whatsapp/failure.service.js'
import { sendWhatsAppTemplate, sendWhatsAppText } from '../whatsapp/whatsapp.client.js'
import { countSentTodayByAccount } from '../whatsapp/whatsapp.service.js'
import {
  formatZonedDateKey,
  getZonedDateParts,
  getZonedDayBounds,
  isWithinBusinessHours,
  nextAllowedTime,
} from './business-hours.js'
import { extractTemplateVariables, renderTemplate, type TemplateValues } from './template-render.js'

const LOCK_TIMEOUT_MS = 60_000
const BACKOFF_MINUTES = [5, 15, 60]

export interface CadenceRunResult {
  processed: number
  sent: number
  failed: number
}

async function notify(
  db: AppDatabase,
  tenantId: string,
  userId: string | null,
  type: 'cadence_completed' | 'cadence_failed',
  title: string,
  body: string,
  enrollmentId: string,
): Promise<void> {
  if (!userId) {
    return
  }

  await db.insert(notifications).values({
    id: randomUUID(),
    tenantId,
    userId,
    type,
    title,
    body,
    entityType: 'cadence_enrollment',
    entityId: enrollmentId,
    createdAt: new Date(),
  })
}

async function markTaskCancelled(
  db: AppDatabase,
  taskId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await db
    .update(cadenceTasks)
    .set({ status: 'cancelled', error: reason, lockedAt: null, updatedAt: now })
    .where(eq(cadenceTasks.id, taskId))
}

async function deferTask(
  db: AppDatabase,
  taskId: string,
  scheduledAt: Date,
  now: Date,
): Promise<void> {
  await db
    .update(cadenceTasks)
    .set({ status: 'pending', scheduledAt, lockedAt: null, updatedAt: now })
    .where(eq(cadenceTasks.id, taskId))
}

async function advanceEnrollment(
  db: AppDatabase,
  tenantId: string,
  enrollmentId: string,
): Promise<void> {
  const pending = await db
    .select({
      position: cadenceSteps.position,
      scheduledAt: cadenceTasks.scheduledAt,
    })
    .from(cadenceTasks)
    .innerJoin(cadenceSteps, eq(cadenceTasks.stepId, cadenceSteps.id))
    .where(
      and(
        eq(cadenceTasks.tenantId, tenantId),
        eq(cadenceTasks.enrollmentId, enrollmentId),
        eq(cadenceTasks.status, 'pending'),
      ),
    )
    .orderBy(cadenceSteps.position)

  if (pending.length === 0) {
    await db
      .update(cadenceEnrollments)
      .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
      .where(eq(cadenceEnrollments.id, enrollmentId))
    return
  }

  await db
    .update(cadenceEnrollments)
    .set({
      currentStep: pending[0]?.position ?? 0,
      nextSendAt: pending[0]?.scheduledAt ?? null,
      updatedAt: new Date(),
    })
    .where(eq(cadenceEnrollments.id, enrollmentId))
}

async function failTask(
  db: AppDatabase,
  task: typeof cadenceTasks.$inferSelect,
  message: string,
  attempts: number,
  now: Date,
): Promise<boolean> {
  const final = attempts >= task.maxAttempts
  const backoff = BACKOFF_MINUTES[Math.min(Math.max(attempts - 1, 0), BACKOFF_MINUTES.length - 1)]
  const nextAttemptAt = final ? null : new Date(now.getTime() + (backoff ?? 5) * 60_000)

  await db
    .update(cadenceTasks)
    .set({
      status: final ? 'failed' : 'pending',
      attempts,
      error: message.slice(0, 500),
      lockedAt: null,
      nextAttemptAt,
      updatedAt: now,
    })
    .where(eq(cadenceTasks.id, task.id))

  if (final) {
    await notify(
      db,
      task.tenantId,
      null,
      'cadence_failed',
      'Falha na cadência',
      'Um passo da cadência falhou após todas as tentativas.',
      task.enrollmentId,
    )
  }

  return final
}

async function failTaskPermanently(
  db: AppDatabase,
  task: typeof cadenceTasks.$inferSelect,
  message: string,
  now: Date,
  userId: string | null,
): Promise<void> {
  await db
    .update(cadenceTasks)
    .set({
      status: 'failed',
      attempts: task.attempts + 1,
      error: message.slice(0, 500),
      lockedAt: null,
      nextAttemptAt: null,
      updatedAt: now,
    })
    .where(eq(cadenceTasks.id, task.id))

  await notify(
    db,
    task.tenantId,
    userId,
    'cadence_failed',
    'Falha na cadência',
    message,
    task.enrollmentId,
  )
}

export async function processCadenceDueTasks(
  db: AppDatabase,
  config: AppConfig,
  now = new Date(),
): Promise<CadenceRunResult> {
  const result: CadenceRunResult = { processed: 0, sent: 0, failed: 0 }
  const lockBefore = new Date(now.getTime() - LOCK_TIMEOUT_MS)

  const due = await db
    .select()
    .from(cadenceTasks)
    .where(
      and(
        eq(cadenceTasks.status, 'pending'),
        lte(cadenceTasks.scheduledAt, now),
        or(isNull(cadenceTasks.nextAttemptAt), lte(cadenceTasks.nextAttemptAt, now)),
        or(isNull(cadenceTasks.lockedAt), lt(cadenceTasks.lockedAt, lockBefore)),
      ),
    )
    .limit(20)

  for (const task of due) {
    const [locked] = await db
      .update(cadenceTasks)
      .set({ status: 'processing', lockedAt: now, updatedAt: now })
      .where(
        and(
          eq(cadenceTasks.id, task.id),
          eq(cadenceTasks.tenantId, task.tenantId),
          eq(cadenceTasks.status, 'pending'),
        ),
      )
      .returning()

    if (!locked) {
      continue
    }

    result.processed += 1

    const [enrollment] = await db
      .select()
      .from(cadenceEnrollments)
      .where(
        and(
          eq(cadenceEnrollments.id, locked.enrollmentId),
          eq(cadenceEnrollments.tenantId, locked.tenantId),
        ),
      )
      .limit(1)

    if (enrollment?.status !== 'active') {
      await markTaskCancelled(db, locked.id, 'Inscrição não está ativa', now)
      continue
    }

    const [lead] = await db
      .select()
      .from(leads)
      .where(and(eq(leads.id, locked.leadId), eq(leads.tenantId, locked.tenantId)))
      .limit(1)

    if (!lead) {
      await markTaskCancelled(db, locked.id, 'Lead não encontrado', now)
      await db
        .update(cadenceEnrollments)
        .set({ status: 'cancelled', cancelReason: 'Lead inelegível', updatedAt: now })
        .where(eq(cadenceEnrollments.id, enrollment.id))
      continue
    }

    const eligibility = getCadenceEligibility(lead)

    if (!eligibility.eligible) {
      const reason = describeEligibilityReason(eligibility.reason)
      await markTaskCancelled(db, locked.id, reason ?? 'Lead sem consentimento ou com opt-out', now)
      await db
        .update(cadenceEnrollments)
        .set({ status: 'cancelled', cancelReason: 'Lead inelegível', updatedAt: now })
        .where(eq(cadenceEnrollments.id, enrollment.id))
      continue
    }

    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, locked.tenantId)).limit(1)
    const [step] = await db
      .select()
      .from(cadenceSteps)
      .where(and(eq(cadenceSteps.id, locked.stepId), eq(cadenceSteps.tenantId, locked.tenantId)))
      .limit(1)
    const [template] = step
      ? await db
          .select()
          .from(messageTemplates)
          .where(
            and(
              eq(messageTemplates.id, step.templateId),
              eq(messageTemplates.tenantId, locked.tenantId),
            ),
          )
          .limit(1)
      : []
    const [conversationRow] = enrollment.conversationId
      ? await db
          .select({ conversation: conversations, account: whatsappAccounts })
          .from(conversations)
          .innerJoin(whatsappAccounts, eq(conversations.whatsappAccountId, whatsappAccounts.id))
          .where(
            and(
              eq(conversations.id, enrollment.conversationId),
              eq(conversations.tenantId, locked.tenantId),
              eq(conversations.leadId, locked.leadId),
              eq(whatsappAccounts.tenantId, locked.tenantId),
            ),
          )
          .limit(1)
      : []
    const conversation = conversationRow?.conversation
    const account = conversationRow?.account

    if (!tenant || !conversation || !account) {
      if (
        await failTask(
          db,
          locked,
          'Cadência sem conversa de WhatsApp vinculada',
          locked.attempts + 1,
          now,
        )
      ) {
        result.failed += 1
      }
      continue
    }

    if (!template) {
      await failTaskPermanently(
        db,
        locked,
        'Template não aprovado',
        now,
        enrollment.createdByUserId ?? lead.ownerUserId,
      )
      result.failed += 1
      continue
    }

    const templateName = template.metaTemplateName

    if (template.status !== 'approved' || !templateName) {
      await failTaskPermanently(
        db,
        locked,
        'Template não aprovado',
        now,
        enrollment.createdByUserId ?? lead.ownerUserId,
      )
      result.failed += 1
      continue
    }

    if (!account.isActive) {
      if (
        await failTask(
          db,
          locked,
          'Número de WhatsApp inativo para esta cadência',
          locked.attempts + 1,
          now,
        )
      ) {
        result.failed += 1
      }
      continue
    }

    if (!isWithinBusinessHours(now, tenant.businessHours, tenant.timezone)) {
      const nextAt = nextAllowedTime(now, tenant.businessHours, tenant.timezone)
      await deferTask(db, locked.id, nextAt, now)
      continue
    }

    const [lastAutomatic] = await db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, locked.tenantId),
          eq(messages.leadId, locked.leadId),
          eq(messages.direction, 'outbound'),
          isNull(messages.senderUserId),
          inArray(messages.status, ['sent', 'delivered', 'read']),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1)

    let nextFrequencyAt: Date | null = null

    if (tenant.minHoursBetweenAutomaticMessages > 0 && lastAutomatic) {
      const earliest = new Date(
        lastAutomatic.createdAt.getTime() +
          tenant.minHoursBetweenAutomaticMessages * 60 * 60 * 1000,
      )

      if (earliest.getTime() > now.getTime()) {
        nextFrequencyAt = nextAllowedTime(earliest, tenant.businessHours, tenant.timezone)
      }
    }

    const { start: dayStart, end: dayEnd } = getZonedDayBounds(now, tenant.timezone)
    const [automatedTemplates] = await db
      .select({ total: count() })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, locked.tenantId),
          eq(messages.leadId, locked.leadId),
          eq(messages.direction, 'outbound'),
          eq(messages.type, 'template'),
          isNull(messages.senderUserId),
          inArray(messages.status, ['sent', 'delivered', 'read']),
          gte(messages.createdAt, dayStart),
          lt(messages.createdAt, dayEnd),
        ),
      )

    if (Number(automatedTemplates?.total ?? 0) >= tenant.maxTemplateMessagesPerLeadPerDay) {
      const nextDayAt = nextAllowedTime(
        new Date(dayEnd.getTime() + 1000),
        tenant.businessHours,
        tenant.timezone,
      )

      if (!nextFrequencyAt || nextDayAt.getTime() > nextFrequencyAt.getTime()) {
        nextFrequencyAt = nextDayAt
      }
    }

    if (nextFrequencyAt) {
      await deferTask(db, locked.id, nextFrequencyAt, now)
      continue
    }

    if (account.dailySendLimit !== null) {
      const sentToday = await countSentTodayByAccount(
        db,
        locked.tenantId,
        [account.id],
        tenant.timezone,
        now,
      )

      if ((sentToday.get(account.id) ?? 0) >= account.dailySendLimit) {
        const day = getZonedDayBounds(now, tenant.timezone)
        const nextAt = nextAllowedTime(
          new Date(day.end.getTime() + 1000),
          tenant.businessHours,
          tenant.timezone,
        )
        await db
          .update(cadenceTasks)
          .set({ status: 'pending', scheduledAt: nextAt, lockedAt: null, updatedAt: now })
          .where(eq(cadenceTasks.id, locked.id))
        continue
      }
    }

    const parts = getZonedDateParts(locked.scheduledAt, tenant.timezone)
    const values: TemplateValues = {
      nome: lead.name ?? 'cliente',
      procedimento: lead.interestProcedure ?? 'tratamento',
      clinica: tenant.name,
      data: formatZonedDateKey(locked.scheduledAt, tenant.timezone),
      horario: `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`,
    }
    const rendered = renderTemplate(template.body, values)

    if (rendered.errors.length > 0) {
      if (await failTask(db, locked, 'Template inválido', locked.attempts + 1, now)) {
        result.failed += 1
      }
      continue
    }

    const withinWindow =
      conversation.lastInboundAt !== null &&
      conversation.lastInboundAt.getTime() >= now.getTime() - 24 * 60 * 60 * 1000
    const variableOrder =
      template.variableOrder.length > 0
        ? template.variableOrder
        : template.variables.length > 0
          ? template.variables
          : extractTemplateVariables(template.body)
    const parameters = variableOrder.map(
      (variable) => values[variable as keyof TemplateValues] ?? '',
    )
    const sent = withinWindow
      ? await sendWhatsAppText(config, account, lead.phoneNormalized, rendered.text)
      : await sendWhatsAppTemplate(config, account, lead.phoneNormalized, {
          name: templateName,
          language: template.metaLanguage,
          parameters,
        })

    await db.insert(messages).values({
      id: randomUUID(),
      tenantId: locked.tenantId,
      conversationId: conversation.id,
      leadId: lead.id,
      whatsappAccountId: account.id,
      direction: 'outbound',
      type: withinWindow ? 'text' : 'template',
      status: sent.status === 'sent' ? 'sent' : 'failed',
      providerMessageId: sent.providerMessageId,
      body: rendered.text,
      errorCode: sent.errorCode,
      errorMessage: sent.errorMessage,
      providerTimestamp: sent.status === 'sent' ? now : null,
      createdAt: now,
      updatedAt: now,
    })

    if (sent.status === 'sent') {
      await db
        .update(cadenceTasks)
        .set({
          status: 'sent',
          sentAt: now,
          providerMessageId: sent.providerMessageId,
          lockedAt: null,
          error: null,
          updatedAt: now,
        })
        .where(eq(cadenceTasks.id, locked.id))
      result.sent += 1
      await advanceEnrollment(db, locked.tenantId, locked.enrollmentId)
    } else {
      const reason = describeWhatsAppFailure(sent.errorCode, sent.errorMessage)
      const failureKind = classifyWhatsAppError(sent.errorCode)

      if (failureKind === 'permanent') {
        await applyPermanentFailure(db, {
          tenantId: locked.tenantId,
          enrollmentId: locked.enrollmentId,
          leadId: lead.id,
          taskId: locked.id,
          attempts: locked.attempts + 1,
          reason,
          now,
        })
        await notify(
          db,
          locked.tenantId,
          enrollment.createdByUserId ?? lead.ownerUserId,
          'cadence_failed',
          'Falha na cadência',
          reason,
          locked.enrollmentId,
        )
        await notifyAccountFailureSpike(db, account, now)
        result.failed += 1
      } else if (failureKind === 'throttled') {
        await rescheduleTask(db, {
          tenantId: locked.tenantId,
          taskId: locked.id,
          nextAttemptAt: nextDayRetryAt(now),
          error: reason,
          now,
        })
        result.failed += 1
      } else if (await failTask(db, locked, reason, locked.attempts + 1, now)) {
        result.failed += 1
      }
    }
  }

  return result
}

export function startCadenceWorker(options: {
  db: AppDatabase
  config: AppConfig
  log: {
    info: (value: object, message: string) => void
    error: (value: object, message: string) => void
  }
}): { stop: () => Promise<void> } {
  if (!options.config.cadenceWorkerEnabled) {
    return { stop: async () => {} }
  }

  let running = false

  const tick = async (): Promise<void> => {
    if (running) {
      return
    }

    running = true

    try {
      const expiredConsentPrompts = await expireStaleConsentPrompts(options.db)
      const result = await processCadenceDueTasks(options.db, options.config)
      options.log.info(
        { ...result, expiredConsentPrompts },
        'Worker de cadências concluiu execução',
      )
    } catch (error) {
      options.log.error({ error: String(error) }, 'Falha no worker de cadências')
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, options.config.cadenceWorkerIntervalMs)

  return {
    stop: async () => {
      clearInterval(timer)
    },
  }
}
