import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../src/config/env.js'
import type { TenantRecord, UserRecord, WhatsAppAccountRecord } from '../src/db/schema/index.js'
import {
  cadenceTasks,
  conversations,
  messages,
  messageTemplates,
  notifications,
  tenants,
} from '../src/db/schema/index.js'
import { formatZonedDateKey, getZonedDateParts } from '../src/modules/cadences/business-hours.js'
import { processCadenceDueTasks } from '../src/modules/cadences/cadence.worker.js'
import { sendWhatsAppTemplate } from '../src/modules/whatsapp/whatsapp.client.js'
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

interface SentPayload {
  type: string
  template?: {
    name: string
    language: { code: string }
    components?: Array<{ type: string; parameters: Array<{ type: string; text: string }> }>
  }
}

function graphResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('janela de 24h e envio por template', () => {
  let context: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let cookie: string
  let account: WhatsAppAccountRecord
  let liveConfig: AppConfig

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'cadence-template-window' })
    admin = await seedUser(context.db, { tenantId: tenant.id, role: 'admin' })
    cookie = (await loginAs(context.app, admin.email)).cookie
    account = await seedWhatsAppAccount(context.db, { tenantId: tenant.id })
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
  })

  afterAll(async () => {
    await context.close()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function createLead(name: string, phone: string, interestProcedure = 'Botox') {
    const created = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie },
      payload: { name, phone, ownerUserId: admin.id, interestProcedure },
    })
    expect(created.statusCode).toBe(201)
    const leadId = created.json().lead.id as string

    const consent = await context.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status: 'granted', evidence: 'Contato telefônico', textVersion: 'v1' },
    })
    expect(consent.statusCode).toBe(200)

    return leadId
  }

  async function createConversation(leadId: string, minutesAgo: number) {
    const now = new Date()
    const conversationId = randomUUID()

    await context.db.insert(conversations).values({
      id: conversationId,
      tenantId: tenant.id,
      leadId,
      whatsappAccountId: account.id,
      status: 'open',
      humanTakeover: false,
      unreadCount: 0,
      lastInboundAt: new Date(now.getTime() - minutesAgo * 60 * 1000),
      createdAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
      updatedAt: now,
    })

    return conversationId
  }

  async function createCadence(name: string, body: string, metaTemplateName: string) {
    const createdTemplate = await context.app.inject({
      method: 'POST',
      url: '/v1/templates',
      headers: { cookie },
      payload: {
        name: `Template ${name}`,
        metaTemplateName,
        metaLanguage: 'pt_BR',
        category: 'utility',
        body,
      },
    })
    expect(createdTemplate.statusCode).toBe(201)
    const templateId = createdTemplate.json().template.id as string
    await approveTemplate(context.db, templateId)

    const createdCadence = await context.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie },
      payload: { name, steps: [{ templateId, delayHours: 0 }] },
    })
    expect(createdCadence.statusCode).toBe(201)
    const cadenceId = createdCadence.json().cadence.id as string

    const activated = await context.app.inject({
      method: 'PATCH',
      url: `/v1/cadences/${cadenceId}`,
      headers: { cookie },
      payload: { status: 'active' },
    })
    expect(activated.statusCode).toBe(200)

    return { cadenceId, templateId }
  }

  async function enroll(cadenceId: string, leadId: string, conversationId: string) {
    return context.app.inject({
      method: 'POST',
      url: `/v1/cadences/${cadenceId}/enroll`,
      headers: { cookie },
      payload: { leadId, conversationId },
    })
  }

  it('envia texto dentro da janela de 24h', async () => {
    const leadId = await createLead('Lead Janela', '11981110001')
    const conversationId = await createConversation(leadId, 5)
    const { cadenceId } = await createCadence(
      'Cadência Janela',
      'Olá {{nome}}, tudo bem?',
      'janela_aberta',
    )
    const enrolled = await enroll(cadenceId, leadId, conversationId)
    expect(enrolled.statusCode).toBe(201)

    const captured: { value: SentPayload | null } = { value: null }
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      captured.value = JSON.parse(String(init?.body)) as SentPayload
      return graphResponse({ messages: [{ id: 'wamid.text' }] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await processCadenceDueTasks(context.db, liveConfig)
    expect(result.sent).toBe(1)
    expect(captured.value?.type).toBe('text')

    const outbound = await context.db
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, tenant.id), eq(messages.leadId, leadId)))
    expect(outbound).toHaveLength(1)
    expect(outbound[0]?.type).toBe('text')
    expect(outbound[0]?.body).toContain('Lead Janela')
  })

  it('envia template com parâmetros na ordem das variáveis fora da janela', async () => {
    const leadId = await createLead('Lead Fechado', '11981110002', 'Criolipólise')
    const conversationId = await createConversation(leadId, 25 * 60)
    const { cadenceId } = await createCadence(
      'Cadência Fechada',
      'Olá {{nome}}, sobre {{procedimento}} na {{clinica}} em {{data}} às {{horario}}.',
      'janela_fechada',
    )
    const enrolled = await enroll(cadenceId, leadId, conversationId)
    expect(enrolled.statusCode).toBe(201)

    const captured: { value: SentPayload | null } = { value: null }
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      captured.value = JSON.parse(String(init?.body)) as SentPayload
      return graphResponse({ messages: [{ id: 'wamid.template' }] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await processCadenceDueTasks(context.db, liveConfig)
    expect(result.sent).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(captured.value?.type).toBe('template')
    expect(captured.value?.template?.name).toBe('janela_fechada')
    expect(captured.value?.template?.language.code).toBe('pt_BR')

    const [task] = await context.db
      .select()
      .from(cadenceTasks)
      .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
      .limit(1)
    if (!task) {
      throw new Error('Task não encontrada')
    }

    const parts = getZonedDateParts(task.scheduledAt, tenant.timezone)
    const expectedParameters = [
      'Lead Fechado',
      'Criolipólise',
      tenant.name,
      formatZonedDateKey(task.scheduledAt, tenant.timezone),
      `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`,
    ]
    expect(
      captured.value?.template?.components?.[0]?.parameters.map((parameter) => parameter.text),
    ).toEqual(expectedParameters)

    const outbound = await context.db
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, tenant.id), eq(messages.leadId, leadId)))
    expect(outbound[0]?.type).toBe('template')
    expect(outbound[0]?.body).toContain('Lead Fechado')
    expect(outbound[0]?.body).toContain('Criolipólise')
  })

  it('falha sem repetir e notifica quando o template não está aprovado ou vinculado', async () => {
    const rejectedLeadId = await createLead('Lead Rejeitado', '11981110003')
    const rejectedConversationId = await createConversation(rejectedLeadId, 25 * 60)
    const rejected = await createCadence('Cadência Rejeitada', 'Olá {{nome}}', 'template_rejeitado')
    const rejectedEnrollment = await enroll(
      rejected.cadenceId,
      rejectedLeadId,
      rejectedConversationId,
    )
    expect(rejectedEnrollment.statusCode).toBe(201)
    await context.db
      .update(messageTemplates)
      .set({ status: 'rejected', updatedAt: new Date() })
      .where(eq(messageTemplates.id, rejected.templateId))

    const unlinkedLeadId = await createLead('Lead Sem Vínculo', '11981110004')
    const unlinkedConversationId = await createConversation(unlinkedLeadId, 25 * 60)
    const unlinked = await createCadence(
      'Cadência Sem Vínculo',
      'Olá {{nome}}',
      'template_sem_vinculo',
    )
    const unlinkedEnrollment = await enroll(
      unlinked.cadenceId,
      unlinkedLeadId,
      unlinkedConversationId,
    )
    expect(unlinkedEnrollment.statusCode).toBe(201)
    await context.db
      .update(messageTemplates)
      .set({ metaTemplateName: null, updatedAt: new Date() })
      .where(eq(messageTemplates.id, unlinked.templateId))

    const first = await processCadenceDueTasks(context.db, testConfig())
    expect(first.failed).toBe(2)

    for (const leadId of [rejectedLeadId, unlinkedLeadId]) {
      const [task] = await context.db
        .select()
        .from(cadenceTasks)
        .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
        .limit(1)
      expect(task?.status).toBe('failed')
      expect(task?.attempts).toBe(1)
      expect(task?.nextAttemptAt).toBeNull()
      expect(task?.error).toBe('Template não aprovado')
    }

    const alerts = await context.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.tenantId, tenant.id), eq(notifications.type, 'cadence_failed')))
    expect(alerts).toHaveLength(2)
    expect(alerts.every((alert) => alert.userId === admin.id)).toBe(true)

    const second = await processCadenceDueTasks(context.db, testConfig())
    expect(second.processed).toBe(0)
  })

  it('bloqueia matrícula com 422 e lista quando o template não está vinculado', async () => {
    const leadId = await createLead('Lead Matrícula', '11981110005')
    const conversationId = await createConversation(leadId, 5)
    const { cadenceId, templateId } = await createCadence(
      'Cadência Matrícula',
      'Olá {{nome}}',
      'template_matricula',
    )
    await context.db
      .update(messageTemplates)
      .set({ metaTemplateName: null, updatedAt: new Date() })
      .where(eq(messageTemplates.id, templateId))

    const response = await enroll(cadenceId, leadId, conversationId)
    expect(response.statusCode).toBe(422)
    expect(response.json().error.code).toBe('TEMPLATE_NOT_APPROVED')
    expect(response.json().error.details.templates).toEqual([
      {
        templateId,
        name: 'Template Cadência Matrícula',
        status: 'approved',
        reason: 'not_linked',
      },
    ])
  })

  it('dry-run não chama a rede ao enviar template', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendWhatsAppTemplate(testConfig(), account, '5511999999999', {
      name: 'dry_run',
      language: 'pt_BR',
      parameters: ['Lead'],
    })

    expect(result.status).toBe('sent')
    expect(result.dryRun).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
