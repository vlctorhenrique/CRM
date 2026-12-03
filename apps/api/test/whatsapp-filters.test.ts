import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  appointments,
  conversations,
  leads,
  messages,
  type TenantRecord,
} from '../src/db/schema/index.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  type TestContext,
} from './helpers.js'

describe('filtros por número de WhatsApp', () => {
  let ctx: TestContext
  let tenant: TenantRecord
  let cookie: string
  let accountAId: string
  let accountBId: string
  let leadAId: string

  beforeAll(async () => {
    ctx = await createTestContext()
    tenant = await seedTenant(ctx.db, { name: 'Clínica Filtros' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin@filtros.demo',
      role: 'admin',
    })
    cookie = (await loginAs(ctx.app, admin.email)).cookie

    const accountA = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'filter-phone-a',
      displayPhoneNumber: '+55 11 90000-0100',
      label: 'Número A',
      productLine: 'Estética',
      agency: 'Centro',
    })
    const accountB = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'filter-phone-b',
      displayPhoneNumber: '+55 11 90000-0200',
      label: 'Número B',
      productLine: 'Emagrecimento',
      agency: 'Sul',
    })
    accountAId = accountA.id
    accountBId = accountB.id

    const now = new Date()
    const [leadA] = await ctx.db
      .insert(leads)
      .values({
        id: randomUUID(),
        tenantId: tenant.id,
        name: 'Lead do número A',
        phoneNormalized: '+5511944440001',
        phoneRaw: '11944440001',
        source: 'whatsapp',
        status: 'new',
        firstWhatsappAccountId: accountA.id,
        consentStatus: 'unknown',
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    const [leadB] = await ctx.db
      .insert(leads)
      .values({
        id: randomUUID(),
        tenantId: tenant.id,
        name: 'Lead do número B',
        phoneNormalized: '+5511944440002',
        phoneRaw: '11944440002',
        source: 'whatsapp',
        status: 'new',
        firstWhatsappAccountId: accountB.id,
        consentStatus: 'unknown',
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    if (!leadA || !leadB) {
      throw new Error('Falha ao criar leads de teste')
    }

    leadAId = leadA.id

    const [conversationA] = await ctx.db
      .insert(conversations)
      .values({
        id: randomUUID(),
        tenantId: tenant.id,
        leadId: leadA.id,
        whatsappAccountId: accountA.id,
        status: 'open',
        humanTakeover: false,
        unreadCount: 1,
        lastMessagePreview: 'Mensagem A',
        lastMessageAt: now,
        lastInboundAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    const [conversationB] = await ctx.db
      .insert(conversations)
      .values({
        id: randomUUID(),
        tenantId: tenant.id,
        leadId: leadB.id,
        whatsappAccountId: accountB.id,
        status: 'open',
        humanTakeover: false,
        unreadCount: 0,
        lastMessagePreview: 'Mensagem B',
        lastMessageAt: now,
        lastInboundAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    const [conversationAOnB] = await ctx.db
      .insert(conversations)
      .values({
        id: randomUUID(),
        tenantId: tenant.id,
        leadId: leadA.id,
        whatsappAccountId: accountB.id,
        status: 'open',
        humanTakeover: false,
        unreadCount: 0,
        lastMessagePreview: null,
        lastMessageAt: null,
        lastInboundAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    if (!conversationA || !conversationB || !conversationAOnB) {
      throw new Error('Falha ao criar conversas de teste')
    }

    for (const item of [
      { leadId: leadA.id, accountId: accountA.id, conversationId: conversationA.id, suffix: 'a' },
      { leadId: leadB.id, accountId: accountB.id, conversationId: conversationB.id, suffix: 'b' },
    ]) {
      await ctx.db.insert(messages).values([
        {
          id: randomUUID(),
          tenantId: tenant.id,
          conversationId: item.conversationId,
          leadId: item.leadId,
          whatsappAccountId: item.accountId,
          direction: 'inbound',
          type: 'text',
          status: 'received',
          providerMessageId: `filter-in-${item.suffix}`,
          body: `Mensagem ${item.suffix}`,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: randomUUID(),
          tenantId: tenant.id,
          conversationId: item.conversationId,
          leadId: item.leadId,
          whatsappAccountId: item.accountId,
          direction: 'outbound',
          type: 'text',
          status: 'sent',
          providerMessageId: `filter-out-${item.suffix}`,
          body: `Resposta ${item.suffix}`,
          createdAt: now,
          updatedAt: now,
        },
      ])

      await ctx.db.insert(appointments).values({
        id: randomUUID(),
        tenantId: tenant.id,
        leadId: item.leadId,
        ownerUserId: admin.id,
        scheduledAt: new Date(now.getTime() + 3_600_000),
        durationMinutes: 60,
        status: 'scheduled',
        createdAt: now,
        updatedAt: now,
      })
    }
  })

  afterAll(async () => {
    await ctx.close()
  })

  it('filtra conversas e leads pelo número e expõe a origem', async () => {
    const conversationsResponse = await ctx.app.inject({
      method: 'GET',
      url: `/v1/conversations?whatsappAccountId=${accountBId}`,
      headers: { cookie },
    })
    expect(conversationsResponse.statusCode).toBe(200)
    expect(conversationsResponse.json().total).toBe(2)
    expect(
      conversationsResponse
        .json()
        .items.every(
          (item: { whatsappAccountLabel: string }) => item.whatsappAccountLabel === 'Número B',
        ),
    ).toBe(true)

    const leadsResponse = await ctx.app.inject({
      method: 'GET',
      url: `/v1/leads?whatsappAccountId=${accountAId}`,
      headers: { cookie },
    })
    expect(leadsResponse.statusCode).toBe(200)
    expect(leadsResponse.json().total).toBe(1)
    expect(leadsResponse.json().items[0]).toMatchObject({
      name: 'Lead do número A',
      firstWhatsappAccountId: accountAId,
      firstWhatsappAccountLabel: 'Número A',
    })
  })

  it('detalha o lead com a origem e todas as conversas', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/v1/leads/${leadAId}`,
      headers: { cookie },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.lead.firstWhatsappAccountId).toBe(accountAId)
    expect(body.lead.firstWhatsappAccountLabel).toBe('Número A')
    expect(body.conversations).toHaveLength(2)
    expect(
      body.conversations.map((item: { whatsappAccountLabel: string }) => item.whatsappAccountLabel),
    ).toEqual(expect.arrayContaining(['Número A', 'Número B']))
  })

  it('filtra relatórios por número, linha de produto e agência sem perder o total sem filtro', async () => {
    const getAll = () =>
      ctx.app.inject({ method: 'GET', url: '/v1/reports/summary', headers: { cookie } })
    const summaryAll = (await getAll()).json()
    expect(summaryAll.leads.total).toBe(2)
    expect(summaryAll.appointments.total).toBe(2)
    expect(summaryAll.messaging.inbound).toBe(2)
    expect(summaryAll.messaging.outbound).toBe(2)

    const byAccount = await ctx.app.inject({
      method: 'GET',
      url: `/v1/reports/summary?whatsappAccountId=${accountAId}`,
      headers: { cookie },
    })
    expect(byAccount.json().leads.total).toBe(1)
    expect(byAccount.json().appointments.total).toBe(1)
    expect(byAccount.json().messaging.inbound).toBe(1)
    expect(byAccount.json().messaging.outbound).toBe(1)

    const byProductLine = await ctx.app.inject({
      method: 'GET',
      url: `/v1/reports/summary?productLine=${encodeURIComponent('Emagrecimento')}`,
      headers: { cookie },
    })
    expect(byProductLine.json().leads.total).toBe(1)

    const byAgency = await ctx.app.inject({
      method: 'GET',
      url: '/v1/reports/summary?agency=Sul',
      headers: { cookie },
    })
    expect(byAgency.json().leads.total).toBe(1)
  })

  it('aplica os filtros nos indicadores do piloto e nos agendamentos', async () => {
    const pilot = await ctx.app.inject({
      method: 'GET',
      url: `/v1/reports/pilot?whatsappAccountId=${accountBId}`,
      headers: { cookie },
    })
    expect(pilot.statusCode).toBe(200)
    expect(pilot.json()).toMatchObject({ leads: 1, appointments: 1 })

    const appointmentReport = await ctx.app.inject({
      method: 'GET',
      url: `/v1/reports/appointments?whatsappAccountId=${accountBId}`,
      headers: { cookie },
    })
    expect(appointmentReport.statusCode).toBe(200)
    expect(appointmentReport.json().items).toEqual([{ status: 'scheduled', total: 1 }])
  })
})
