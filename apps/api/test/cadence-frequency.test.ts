import { randomUUID } from 'node:crypto'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  cadenceEnrollments,
  cadenceTasks,
  conversations,
  messages,
  tenants,
} from '../src/db/schema/index.js'
import { formatZonedDateKey } from '../src/modules/cadences/business-hours.js'
import { processCadenceDueTasks } from '../src/modules/cadences/cadence.worker.js'
import {
  approveTemplate,
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  type TestContext,
  testConfig,
} from './helpers.js'

describe('frequencia de mensagens por lead', () => {
  let context: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let sdr: UserRecord
  let cookie: string
  let accountId: string
  let templateId: string

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'cadence-frequency' })
    admin = await seedUser(context.db, { tenantId: tenant.id, role: 'admin' })
    sdr = await seedUser(context.db, { tenantId: tenant.id, role: 'sdr' })
    cookie = (await loginAs(context.app, admin.email)).cookie

    const account = await seedWhatsAppAccount(context.db, { tenantId: tenant.id })
    accountId = account.id

    await context.db
      .update(tenants)
      .set({
        businessHours: {
          days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            weekday,
            enabled: true,
            start: '00:00',
            end: '23:59',
          })),
          holidays: [],
        },
      })
      .where(eq(tenants.id, tenant.id))

    const template = await context.app.inject({
      method: 'POST',
      url: '/v1/templates',
      headers: { cookie },
      payload: { name: 'Frequencia', body: 'Ola {{nome}}, tudo bem?' },
    })
    expect(template.statusCode).toBe(201)
    templateId = template.json().template.id as string
    await approveTemplate(context.db, templateId)
  })

  afterAll(async () => {
    await context.close()
  })

  async function resetFrequency(minHours: number, maxTemplates: number) {
    await context.db
      .update(tenants)
      .set({
        minHoursBetweenAutomaticMessages: minHours,
        maxTemplateMessagesPerLeadPerDay: maxTemplates,
      })
      .where(eq(tenants.id, tenant.id))
  }

  async function createLead(name: string, phone: string) {
    const created = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie },
      payload: { name, phone, ownerUserId: admin.id },
    })
    expect(created.statusCode).toBe(201)
    const leadId = created.json().lead.id as string

    const consent = await context.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status: 'granted', evidence: 'Contato telefonico', textVersion: 'v1' },
    })
    expect(consent.statusCode).toBe(200)

    return leadId
  }

  async function createConversation(leadId: string, lastInboundAt: Date | null = null) {
    const conversationId = randomUUID()

    await context.db.insert(conversations).values({
      id: conversationId,
      tenantId: tenant.id,
      leadId,
      whatsappAccountId: accountId,
      status: 'open',
      humanTakeover: false,
      unreadCount: 0,
      lastInboundAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    return conversationId
  }

  async function createCadence(name: string, stepCount: number) {
    const created = await context.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie },
      payload: {
        name,
        steps: Array.from({ length: stepCount }, () => ({ templateId, delayHours: 0 })),
      },
    })
    expect(created.statusCode).toBe(201)
    const cadenceId = created.json().cadence.id as string

    const activated = await context.app.inject({
      method: 'PATCH',
      url: `/v1/cadences/${cadenceId}`,
      headers: { cookie },
      payload: { status: 'active' },
    })
    expect(activated.statusCode).toBe(200)

    return cadenceId
  }

  async function enroll(cadenceId: string, leadId: string, conversationId: string) {
    const response = await context.app.inject({
      method: 'POST',
      url: `/v1/cadences/${cadenceId}/enroll`,
      headers: { cookie },
      payload: { leadId, conversationId },
    })
    expect(response.statusCode).toBe(201)
  }

  async function tasksForLead(leadId: string) {
    return context.db
      .select()
      .from(cadenceTasks)
      .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
      .orderBy(asc(cadenceTasks.scheduledAt))
  }

  it('permite configurar os limites apenas como admin', async () => {
    const sdrLogin = await loginAs(context.app, sdr.email)
    const forbidden = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie: sdrLogin.cookie },
      payload: { maxTemplateMessagesPerLeadPerDay: 2 },
    })
    expect(forbidden.statusCode).toBe(403)

    const updated = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie },
      payload: {
        maxTemplateMessagesPerLeadPerDay: 2,
        minHoursBetweenAutomaticMessages: 12,
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().tenant.maxTemplateMessagesPerLeadPerDay).toBe(2)
    expect(updated.json().tenant.minHoursBetweenAutomaticMessages).toBe(12)

    await resetFrequency(24, 1)
  })

  it('envia dois passos do mesmo dia em dias separados', async () => {
    await resetFrequency(24, 1)
    const leadId = await createLead('Lead Frequencia', '11986660001')
    const conversationId = await createConversation(leadId)
    const cadenceId = await createCadence('Cadencia dois passos', 2)
    await enroll(cadenceId, leadId, conversationId)

    const now = new Date()
    const first = await processCadenceDueTasks(context.db, testConfig(), now)
    expect(first.sent).toBe(1)

    let tasks = await tasksForLead(leadId)
    expect(tasks).toHaveLength(2)
    expect(tasks.filter((task) => task.status === 'sent')).toHaveLength(1)
    const deferred = tasks.find((task) => task.status === 'pending')
    expect(deferred?.attempts).toBe(0)
    expect(deferred?.scheduledAt.getTime()).toBeGreaterThanOrEqual(
      now.getTime() + 24 * 60 * 60 * 1000,
    )

    const nextDay = new Date(now.getTime() + 25 * 60 * 60 * 1000)
    const second = await processCadenceDueTasks(context.db, testConfig(), nextDay)
    expect(second.sent).toBe(1)

    tasks = await tasksForLead(leadId)
    expect(tasks.every((task) => task.status === 'sent')).toBe(true)
    const [firstTask, secondTask] = tasks
    if (!firstTask?.sentAt || !secondTask?.sentAt) {
      throw new Error('Tarefas enviadas sem data de envio')
    }
    expect(formatZonedDateKey(firstTask.sentAt, tenant.timezone)).not.toBe(
      formatZonedDateKey(secondTask.sentAt, tenant.timezone),
    )

    const [enrollment] = await context.db
      .select()
      .from(cadenceEnrollments)
      .where(eq(cadenceEnrollments.leadId, leadId))
      .limit(1)
    expect(enrollment?.status).toBe('completed')
  })

  it('nao bloqueia a cadencia por mensagem manual da SDR', async () => {
    await resetFrequency(24, 1)
    const leadId = await createLead('Lead Manual', '11986660002')
    const conversationId = await createConversation(leadId)
    const cadenceId = await createCadence('Cadencia manual', 1)
    await enroll(cadenceId, leadId, conversationId)

    const now = new Date()
    await context.db.insert(messages).values({
      id: randomUUID(),
      tenantId: tenant.id,
      conversationId,
      leadId,
      whatsappAccountId: accountId,
      direction: 'outbound',
      type: 'text',
      status: 'sent',
      providerMessageId: 'wamid.manual',
      body: 'Mensagem manual',
      senderUserId: admin.id,
      createdAt: now,
      updatedAt: now,
    })

    const result = await processCadenceDueTasks(context.db, testConfig(), now)
    expect(result.sent).toBe(1)

    const tasks = await tasksForLead(leadId)
    expect(tasks[0]?.status).toBe('sent')
  })

  it('reagenda sem contar tentativa quando ja houve mensagem automatica no intervalo', async () => {
    await resetFrequency(24, 1)
    const leadId = await createLead('Lead Intervalo', '11986660003')
    const conversationId = await createConversation(leadId)
    const cadenceId = await createCadence('Cadencia intervalo', 1)
    await enroll(cadenceId, leadId, conversationId)

    const now = new Date()
    const lastAutomaticAt = new Date(now.getTime() - 60 * 60 * 1000)
    await context.db.insert(messages).values({
      id: randomUUID(),
      tenantId: tenant.id,
      conversationId,
      leadId,
      whatsappAccountId: accountId,
      direction: 'outbound',
      type: 'text',
      status: 'sent',
      providerMessageId: 'wamid.auto',
      body: 'Mensagem automatica anterior',
      senderUserId: null,
      createdAt: lastAutomaticAt,
      updatedAt: lastAutomaticAt,
    })

    const result = await processCadenceDueTasks(context.db, testConfig(), now)
    expect(result.sent).toBe(0)

    const tasks = await tasksForLead(leadId)
    expect(tasks[0]?.status).toBe('pending')
    expect(tasks[0]?.attempts).toBe(0)
    expect(tasks[0]?.scheduledAt.getTime()).toBeGreaterThanOrEqual(
      lastAutomaticAt.getTime() + 24 * 60 * 60 * 1000,
    )
  })

  it('respeita o maximo diario de templates automaticos por lead', async () => {
    await resetFrequency(0, 1)
    const leadId = await createLead('Lead Maximo', '11986660004')
    const conversationId = await createConversation(leadId)
    const cadenceId = await createCadence('Cadencia maximo', 1)
    await enroll(cadenceId, leadId, conversationId)

    const now = new Date()
    await context.db.insert(messages).values({
      id: randomUUID(),
      tenantId: tenant.id,
      conversationId,
      leadId,
      whatsappAccountId: accountId,
      direction: 'outbound',
      type: 'template',
      status: 'sent',
      providerMessageId: 'wamid.template',
      body: 'Template anterior',
      senderUserId: null,
      createdAt: now,
      updatedAt: now,
    })

    const result = await processCadenceDueTasks(context.db, testConfig(), now)
    expect(result.sent).toBe(0)

    const tasks = await tasksForLead(leadId)
    const task = tasks[0]
    expect(task?.status).toBe('pending')
    expect(task?.attempts).toBe(0)
    if (!task) {
      throw new Error('Tarefa nao encontrada')
    }
    expect(formatZonedDateKey(task.scheduledAt, tenant.timezone)).not.toBe(
      formatZonedDateKey(now, tenant.timezone),
    )
  })
})
