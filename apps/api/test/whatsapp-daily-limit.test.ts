import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  cadenceTasks,
  conversations,
  messages,
  tenants,
} from '../src/db/schema/index.js'
import { processCadenceDueTasks } from '../src/modules/cadences/cadence.worker.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  testConfig,
  type TestContext,
} from './helpers.js'

describe('limite diário por número', () => {
  let ctx: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let cookie: string
  let accountAId: string
  let accountBId: string
  let leadAId: string
  let leadBId: string
  let conversationAId: string
  let conversationBId: string

  beforeAll(async () => {
    ctx = await createTestContext()
    tenant = await seedTenant(ctx.db, { slug: 'limite-diario' })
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
      phoneNumberId: 'phone-limit-a',
      displayPhoneNumber: '+55 11 90000-0201',
      label: 'Limite A',
      dailySendLimit: 1,
    })
    const accountB = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-limit-b',
      displayPhoneNumber: '+55 11 90000-0202',
      label: 'Limite B',
      dailySendLimit: 1,
    })
    accountAId = accountA.id
    accountBId = accountB.id

    const templateIds: string[] = []

    for (const name of ['Limite 1', 'Limite 2']) {
      const template = await ctx.app.inject({
        method: 'POST',
        url: '/v1/templates',
        headers: { cookie },
        payload: { name, body: 'Olá {{nome}}' },
      })
      const templateId = template.json().template.id as string
      templateIds.push(templateId)
      await ctx.app.inject({
        method: 'PATCH',
        url: `/v1/templates/${templateId}`,
        headers: { cookie },
        payload: { status: 'approved' },
      })
    }

    const cadence = await ctx.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie },
      payload: {
        name: 'Limite diário',
        steps: [
          { templateId: templateIds[0], delayHours: 0 },
          { templateId: templateIds[1], delayHours: 0 },
        ],
      },
    })
    const cadenceId = cadence.json().cadence.id as string
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/cadences/${cadenceId}`,
      headers: { cookie },
      payload: { status: 'active' },
    })

    const leadIds: Record<'a' | 'b', string> = { a: '', b: '' }
    const conversationIds: Record<'a' | 'b', string> = { a: '', b: '' }

    for (const suffix of ['a', 'b'] as const) {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/v1/leads',
        headers: { cookie },
        payload: {
          name: `Lead Limite ${suffix.toUpperCase()}`,
          phone: suffix === 'a' ? '11966660001' : '11966660002',
          ownerUserId: admin.id,
        },
      })
      const leadId = created.json().lead.id as string
      leadIds[suffix] = leadId
      await ctx.app.inject({
        method: 'POST',
        url: `/v1/leads/${leadId}/consent`,
        headers: { cookie },
        payload: { status: 'granted', evidence: 'Teste', textVersion: 'v1' },
      })

      const conversationId = randomUUID()
      await ctx.db.insert(conversations).values({
        id: conversationId,
        tenantId: tenant.id,
        leadId,
        whatsappAccountId: suffix === 'a' ? accountAId : accountBId,
        status: 'open',
        humanTakeover: false,
        unreadCount: 0,
        lastInboundAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      conversationIds[suffix] = conversationId

      await ctx.app.inject({
        method: 'POST',
        url: `/v1/cadences/${cadenceId}/enroll`,
        headers: { cookie },
        payload: { leadId, conversationId },
      })
    }

    leadAId = leadIds.a
    leadBId = leadIds.b
    conversationAId = conversationIds.a
    conversationBId = conversationIds.b
  })

  afterAll(async () => {
    await ctx.close()
  })

  it('envia até o limite e reagenda o restante por número', async () => {
    const run = await processCadenceDueTasks(ctx.db, testConfig())

    expect(run.sent).toBe(2)

    const outbound = await ctx.db
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, tenant.id), eq(messages.direction, 'outbound')))
    expect(outbound).toHaveLength(2)
    expect(outbound.filter((row) => row.whatsappAccountId === accountAId)).toHaveLength(1)
    expect(outbound.filter((row) => row.whatsappAccountId === accountBId)).toHaveLength(1)

    for (const leadId of [leadAId, leadBId]) {
      const tasks = await ctx.db
        .select()
        .from(cadenceTasks)
        .where(and(eq(cadenceTasks.tenantId, tenant.id), eq(cadenceTasks.leadId, leadId)))
      expect(tasks.filter((task) => task.status === 'sent')).toHaveLength(1)
      const rescheduled = tasks.filter((task) => task.status === 'pending')
      expect(rescheduled).toHaveLength(1)
      expect(rescheduled[0]?.scheduledAt.getTime()).toBeGreaterThan(Date.now())
      expect(rescheduled[0]?.error).toBeNull()
    }

    const accounts = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie },
    })
    const listed = accounts.json().accounts as Array<{
      id: string
      sentToday: number
      dailySendLimit: number | null
    }>
    expect(listed.find((row) => row.id === accountAId)).toMatchObject({
      sentToday: 1,
      dailySendLimit: 1,
    })
    expect(listed.find((row) => row.id === accountBId)).toMatchObject({
      sentToday: 1,
      dailySendLimit: 1,
    })
  })

  it('não bloqueia o envio manual, mas contabiliza no número', async () => {
    const sent = await ctx.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadAId}/messages`,
      headers: { cookie },
      payload: { body: 'Mensagem manual acima do limite', conversationId: conversationAId },
    })

    expect(sent.statusCode).toBe(201)

    const accounts = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie },
    })
    const accountA = (accounts.json().accounts as Array<{ id: string; sentToday: number }>).find(
      (row) => row.id === accountAId,
    )
    expect(accountA?.sentToday).toBe(2)

    const stored = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.id, sent.json().message.id as string))
    expect(stored[0]?.whatsappAccountId).toBe(accountAId)

    expect(conversationBId).toBeTruthy()
  })
})
