import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../src/config/env.js'
import type { TenantRecord, UserRecord, WhatsAppAccountRecord } from '../src/db/schema/index.js'
import {
  cadenceEnrollments,
  cadenceTasks,
  conversations,
  leads,
  messages,
  notifications,
  tenants,
} from '../src/db/schema/index.js'
import { processCadenceDueTasks } from '../src/modules/cadences/cadence.worker.js'
import {
  classifyWhatsAppError,
  nextDayRetryAt,
  notifyAccountFailureSpike,
} from '../src/modules/whatsapp/failure.service.js'
import {
  parseWebhookPayload,
  processWebhookPayload,
} from '../src/modules/whatsapp/webhook.service.js'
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

describe('falhas de envio do WhatsApp', () => {
  let context: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let cookie: string
  let account: WhatsAppAccountRecord
  let secondAccount: WhatsAppAccountRecord
  let liveConfig: AppConfig
  let cadenceId: string

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'whatsapp-errors' })
    admin = await seedUser(context.db, { tenantId: tenant.id, role: 'admin' })
    cookie = (await loginAs(context.app, admin.email)).cookie
    account = await seedWhatsAppAccount(context.db, { tenantId: tenant.id })
    secondAccount = await seedWhatsAppAccount(context.db, {
      tenantId: tenant.id,
      phoneNumberId: 'second-phone-number-id',
    })
    liveConfig = { ...testConfig(), whatsappMode: 'live', whatsappAccessToken: 'meta-token' }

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
      payload: { name: 'Falhas', body: 'Ola {{nome}}, tudo bem?' },
    })
    expect(template.statusCode).toBe(201)
    const templateId = template.json().template.id as string
    await approveTemplate(context.db, templateId)

    const cadence = await context.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie },
      payload: { name: 'Cadencia de falhas', steps: [{ templateId, delayHours: 0 }] },
    })
    expect(cadence.statusCode).toBe(201)
    cadenceId = cadence.json().cadence.id as string

    const activated = await context.app.inject({
      method: 'PATCH',
      url: `/v1/cadences/${cadenceId}`,
      headers: { cookie },
      payload: { status: 'active' },
    })
    expect(activated.statusCode).toBe(200)
  })

  afterAll(async () => {
    await context.close()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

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

  async function createConversation(
    leadId: string,
    whatsappAccountId = account.id,
    lastInboundAt: Date | null = new Date(),
  ) {
    const conversationId = randomUUID()

    await context.db.insert(conversations).values({
      id: conversationId,
      tenantId: tenant.id,
      leadId,
      whatsappAccountId,
      status: 'open',
      humanTakeover: false,
      unreadCount: 0,
      lastInboundAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    return conversationId
  }

  async function enroll(leadId: string, conversationId: string) {
    const response = await context.app.inject({
      method: 'POST',
      url: `/v1/cadences/${cadenceId}/enroll`,
      headers: { cookie },
      payload: { leadId, conversationId },
    })
    expect(response.statusCode).toBe(201)
  }

  async function taskForLead(leadId: string) {
    const [task] = await context.db
      .select()
      .from(cadenceTasks)
      .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
      .limit(1)
    return task
  }

  it('classifica codigos permanentes, throttled e transitorios', () => {
    expect(classifyWhatsAppError(131047)).toBe('permanent')
    expect(classifyWhatsAppError(131049)).toBe('throttled')
    expect(classifyWhatsAppError(130429)).toBe('transient')
    expect(classifyWhatsAppError(null)).toBe('transient')
    expect(nextDayRetryAt(new Date('2026-01-01T12:00:00.000Z')).toISOString()).toBe(
      '2026-01-02T12:00:00.000Z',
    )
  })

  it('aplica tratamento por classe de erro no worker', async () => {
    const permanentLead = await createLead('Lead Permanente', '11987770001')
    const throttledLead = await createLead('Lead Throttled', '11987770002')
    const transientLead = await createLead('Lead Transitorio', '11987770003')

    for (const leadId of [permanentLead, throttledLead, transientLead]) {
      const conversationId = await createConversation(leadId)
      await enroll(leadId, conversationId)
    }

    const codesByPhoneSuffix = new Map([
      ['0001', 131047],
      ['0002', 131049],
      ['0003', 130429],
    ])

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { to: string }
        const code = codesByPhoneSuffix.get(payload.to.slice(-4))
        return new Response(
          JSON.stringify({ error: { code, message: `Falha simulada ${code}` } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }),
    )

    const result = await processCadenceDueTasks(context.db, liveConfig)
    expect(result.failed).toBe(2)

    const permanentTask = await taskForLead(permanentLead)
    expect(permanentTask?.status).toBe('failed')
    expect(permanentTask?.attempts).toBe(1)
    expect(permanentTask?.nextAttemptAt).toBeNull()
    expect(permanentTask?.error).toContain('131047')

    const throttledTask = await taskForLead(throttledLead)
    expect(throttledTask?.status).toBe('pending')
    expect(throttledTask?.attempts).toBe(0)
    expect(throttledTask?.nextAttemptAt?.getTime()).toBeGreaterThan(
      Date.now() + 23 * 60 * 60 * 1000,
    )

    const transientTask = await taskForLead(transientLead)
    expect(transientTask?.status).toBe('pending')
    expect(transientTask?.attempts).toBe(1)
    expect(transientTask?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60 * 1000)

    const [permanentEnrollment] = await context.db
      .select()
      .from(cadenceEnrollments)
      .where(eq(cadenceEnrollments.leadId, permanentLead))
      .limit(1)
    expect(permanentEnrollment?.status).toBe('cancelled')

    const [permanentLeadRow] = await context.db
      .select()
      .from(leads)
      .where(eq(leads.id, permanentLead))
      .limit(1)
    expect(permanentLeadRow?.status).toBe('lost')

    const outbound = await context.db
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, tenant.id), eq(messages.direction, 'outbound')))

    expect(outbound).toHaveLength(3)
    expect(outbound.map((row) => row.errorCode).sort()).toEqual([130429, 131047, 131049])
  })

  it('reflete falha permanente do webhook na tarefa e no lead', async () => {
    const leadId = await createLead('Lead Webhook', '11987770004')
    const conversationId = await createConversation(leadId)
    await enroll(leadId, conversationId)

    const task = await taskForLead(leadId)
    if (!task) {
      throw new Error('Tarefa nao encontrada')
    }

    const providerMessageId = 'wamid.webhook.failed'
    await context.db
      .update(cadenceTasks)
      .set({ status: 'sent', providerMessageId, sentAt: new Date(), lockedAt: null })
      .where(eq(cadenceTasks.id, task.id))
    await context.db.insert(messages).values({
      id: randomUUID(),
      tenantId: tenant.id,
      conversationId,
      leadId,
      whatsappAccountId: account.id,
      direction: 'outbound',
      type: 'text',
      status: 'delivered',
      providerMessageId,
      body: 'Mensagem enviada',
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const payload = parseWebhookPayload({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-test',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: account.displayPhoneNumber,
                  phone_number_id: account.phoneNumberId,
                },
                statuses: [
                  {
                    id: providerMessageId,
                    status: 'failed',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: '5511987770004',
                    errors: [
                      {
                        code: 131047,
                        title: 'Re-engagement message',
                        message: 'Message failed to send because more than 24 hours have passed.',
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    })

    const processed = await processWebhookPayload({ db: context.db, config: testConfig() }, payload)
    expect(processed).toEqual({ processed: 1, ignored: 0 })

    const [message] = await context.db
      .select()
      .from(messages)
      .where(eq(messages.providerMessageId, providerMessageId))
      .limit(1)
    expect(message?.status).toBe('failed')
    expect(message?.errorCode).toBe(131047)
    expect(message?.errorMessage).toContain('24 hours')

    const failedTask = await taskForLead(leadId)
    expect(failedTask?.status).toBe('failed')
    expect(failedTask?.error).toContain('131047')

    const [enrollment] = await context.db
      .select()
      .from(cadenceEnrollments)
      .where(eq(cadenceEnrollments.leadId, leadId))
      .limit(1)
    expect(enrollment?.status).toBe('cancelled')

    const [lead] = await context.db.select().from(leads).where(eq(leads.id, leadId)).limit(1)
    expect(lead?.status).toBe('lost')
  })

  it('alerta gestores apos tres falhas permanentes consecutivas sem duplicar', async () => {
    const leadId = await createLead('Lead Alerta', '11987770005')
    const conversationId = await createConversation(leadId, secondAccount.id, null)
    const now = new Date()

    for (let index = 0; index < 3; index += 1) {
      const createdAt = new Date(now.getTime() - index * 60 * 1000)
      await context.db.insert(messages).values({
        id: randomUUID(),
        tenantId: tenant.id,
        conversationId,
        leadId,
        whatsappAccountId: secondAccount.id,
        direction: 'outbound',
        type: 'text',
        status: 'failed',
        providerMessageId: `wamid.alert.${index}`,
        body: 'Mensagem com falha',
        errorCode: 131047,
        errorMessage: 'Falha permanente',
        createdAt,
        updatedAt: createdAt,
      })
    }

    await notifyAccountFailureSpike(context.db, secondAccount, now)
    await notifyAccountFailureSpike(context.db, secondAccount, now)

    const alerts = await context.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.tenantId, tenant.id),
          eq(notifications.entityType, 'whatsapp_account'),
          eq(notifications.entityId, secondAccount.id),
        ),
      )

    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.userId).toBe(admin.id)
    expect(alerts[0]?.type).toBe('system')
  })
})
