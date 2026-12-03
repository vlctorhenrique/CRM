import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  cadenceTasks,
  conversations,
  messages,
  tenants,
  whatsappAccounts,
} from '../src/db/schema/index.js'
import { processCadenceDueTasks } from '../src/modules/cadences/cadence.worker.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  type TestContext,
  testConfig,
} from './helpers.js'

describe('envio pelo número correto', () => {
  let ctx: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let cookie: string
  let accountAId: string
  let accountBId: string
  let cadenceId: string

  beforeAll(async () => {
    ctx = await createTestContext()
    tenant = await seedTenant(ctx.db, { slug: 'envio-numero' })
    admin = await seedUser(ctx.db, { tenantId: tenant.id, role: 'admin' })
    cookie = (await loginAs(ctx.app, admin.email)).cookie

    await ctx.db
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

    const accountA = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-cadence-a',
      displayPhoneNumber: '+55 11 90000-0101',
      label: 'Cadência A',
    })
    const accountB = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-cadence-b',
      displayPhoneNumber: '+55 11 90000-0102',
      label: 'Cadência B',
    })
    accountAId = accountA.id
    accountBId = accountB.id

    const template = await ctx.app.inject({
      method: 'POST',
      url: '/v1/templates',
      headers: { cookie },
      payload: { name: 'Multi número', body: 'Olá {{nome}}' },
    })
    const templateId = template.json().template.id as string
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/templates/${templateId}`,
      headers: { cookie },
      payload: { status: 'approved' },
    })

    const cadence = await ctx.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie },
      payload: { name: 'Cadência multi', steps: [{ templateId, delayHours: 0 }] },
    })
    cadenceId = cadence.json().cadence.id as string
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/cadences/${cadenceId}`,
      headers: { cookie },
      payload: { status: 'active' },
    })
  })

  afterAll(async () => {
    await ctx.close()
  })

  async function createLeadWithConsent(name: string, phone: string) {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie },
      payload: { name, phone, ownerUserId: admin.id },
    })
    const leadId = created.json().lead.id as string
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status: 'granted', evidence: 'Teste', textVersion: 'v1' },
    })

    return leadId
  }

  async function createConversation(input: {
    leadId: string
    accountId: string
    minutesAgo: number
  }): Promise<string> {
    const now = new Date()
    const conversationId = randomUUID()
    await ctx.db.insert(conversations).values({
      id: conversationId,
      tenantId: tenant.id,
      leadId: input.leadId,
      whatsappAccountId: input.accountId,
      status: 'open',
      humanTakeover: false,
      unreadCount: 0,
      lastInboundAt: new Date(now.getTime() - input.minutesAgo * 60 * 1000),
      createdAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
      updatedAt: now,
    })

    return conversationId
  }

  it('usa a conversa escolhida na inscrição da cadência', async () => {
    const leadId = await createLeadWithConsent('Lead Escolhido', '11977770001')
    await createConversation({ leadId, accountId: accountBId, minutesAgo: 5 })
    const conversationA = await createConversation({
      leadId,
      accountId: accountAId,
      minutesAgo: 90,
    })

    const enrolled = await ctx.app.inject({
      method: 'POST',
      url: `/v1/cadences/${cadenceId}/enroll`,
      headers: { cookie },
      payload: { leadId, conversationId: conversationA },
    })

    expect(enrolled.statusCode).toBe(201)
    expect(enrolled.json().enrollment).toMatchObject({
      conversationId: conversationA,
      accountLabel: 'Cadência A',
      accountDisplayPhone: '+55 11 90000-0101',
    })

    const first = await processCadenceDueTasks(ctx.db, testConfig())
    expect(first.sent).toBe(1)

    const outbound = await ctx.db
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, tenant.id), eq(messages.direction, 'outbound')))
    expect(outbound).toHaveLength(1)
    expect(outbound[0]?.whatsappAccountId).toBe(accountAId)
  })

  it('exige escolha explícita no envio manual quando há mais de uma conversa', async () => {
    const leadId = await createLeadWithConsent('Lead Manual', '11977770002')
    await createConversation({ leadId, accountId: accountAId, minutesAgo: 10 })
    const conversationB = await createConversation({
      leadId,
      accountId: accountBId,
      minutesAgo: 2,
    })

    const ambiguous = await ctx.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/messages`,
      headers: { cookie },
      payload: { body: 'Qual número?' },
    })

    expect(ambiguous.statusCode).toBe(409)
    expect(ambiguous.json().error.code).toBe('CONVERSATION_REQUIRED')
    expect(ambiguous.json().error.details.conversations).toHaveLength(2)

    const sent = await ctx.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/messages`,
      headers: { cookie },
      payload: { body: 'Enviando pelo B', conversationId: conversationB },
    })

    expect(sent.statusCode).toBe(201)
    expect(sent.json().message.direction).toBe('outbound')

    const stored = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.id, sent.json().message.id as string))
    expect(stored[0]?.whatsappAccountId).toBe(accountBId)
  })

  it('falha a cadência com mensagem clara quando a conta está inativa', async () => {
    const leadId = await createLeadWithConsent('Lead Inativo', '11977770003')
    const conversationA = await createConversation({
      leadId,
      accountId: accountAId,
      minutesAgo: 3,
    })

    const enrolled = await ctx.app.inject({
      method: 'POST',
      url: `/v1/cadences/${cadenceId}/enroll`,
      headers: { cookie },
      payload: { leadId, conversationId: conversationA },
    })

    expect(enrolled.statusCode).toBe(201)

    await ctx.db
      .update(conversations)
      .set({ lastInboundAt: new Date() })
      .where(eq(conversations.id, conversationA))

    await ctx.db
      .update(whatsappAccounts)
      .set({ isActive: false, status: 'disconnected' })
      .where(eq(whatsappAccounts.id, accountAId))

    await processCadenceDueTasks(ctx.db, testConfig())

    const tasks = await ctx.db
      .select()
      .from(cadenceTasks)
      .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
    expect(tasks.some((task) => task.error?.includes('Número de WhatsApp inativo'))).toBe(true)
  })
})
