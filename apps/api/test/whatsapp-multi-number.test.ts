import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  conversations,
  leads,
  messages,
  type TenantRecord,
  whatsappAccounts,
} from '../src/db/schema/index.js'
import {
  createTestContext,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  signWebhookPayload,
  type TestContext,
} from './helpers.js'

function inboundBody(input: {
  phoneNumberId: string
  from: string
  id: string
  text: string
}): string {
  return JSON.stringify({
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
                display_phone_number: '5511900000000',
                phone_number_id: input.phoneNumberId,
              },
              contacts: [{ profile: { name: 'Paciente Multi' }, wa_id: input.from }],
              messages: [
                {
                  from: input.from,
                  id: input.id,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: input.text },
                },
              ],
            },
          },
        ],
      },
    ],
  })
}

describe('webhook com múltiplos números', () => {
  let ctx: TestContext
  let tenant: TenantRecord
  let accountAId: string
  let accountBId: string

  beforeAll(async () => {
    ctx = await createTestContext()
    tenant = await seedTenant(ctx.db, { name: 'Clínica Multi' })
    await seedUser(ctx.db, { tenantId: tenant.id, email: 'admin@multi.demo', role: 'admin' })
    const accountA = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-a',
      displayPhoneNumber: '+55 11 90000-0010',
      label: 'Número A',
      initialMessage: 'Mensagem inicial do número A',
    })
    const accountB = await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-b',
      displayPhoneNumber: '+55 11 90000-0020',
      label: 'Número B',
      initialMessage: 'Mensagem inicial do número B',
    })
    accountAId = accountA.id
    accountBId = accountB.id
  })

  afterAll(async () => {
    await ctx.close()
  })

  async function deliver(payload: string) {
    return ctx.app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhookPayload(payload),
      },
      payload,
    })
  }

  it('grava a origem do lead e a conta de cada conversa', async () => {
    const response = await deliver(
      inboundBody({
        phoneNumberId: 'phone-a',
        from: '5511933334444',
        id: 'wamid.multi-a1',
        text: 'Oi, vim pelo número A',
      }),
    )

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ processed: 1 })

    const [lead] = await ctx.db
      .select()
      .from(leads)
      .where(eq(leads.phoneNormalized, '+5511933334444'))
    expect(lead?.firstWhatsappAccountId).toBe(accountAId)

    const [conversationA] = await ctx.db
      .select()
      .from(conversations)
      .where(eq(conversations.leadId, lead?.id ?? ''))
    expect(conversationA).toMatchObject({ whatsappAccountId: accountAId })
    expect(conversationA?.initialMessageSentAt).toBeTruthy()

    const outboundA = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationA?.id ?? ''))
    expect(outboundA).toHaveLength(2)
    expect(outboundA.find((message) => message.direction === 'outbound')?.body).toBe(
      'Mensagem inicial do número A',
    )
  })

  it('mantém a primeira origem e envia a inicial de cada número uma única vez', async () => {
    const toB = await deliver(
      inboundBody({
        phoneNumberId: 'phone-b',
        from: '5511933334444',
        id: 'wamid.multi-b1',
        text: 'Agora falando com o número B',
      }),
    )

    expect(toB.statusCode).toBe(200)

    const [lead] = await ctx.db
      .select()
      .from(leads)
      .where(eq(leads.phoneNormalized, '+5511933334444'))
    expect(lead?.firstWhatsappAccountId).toBe(accountAId)

    const thread = await ctx.db
      .select()
      .from(conversations)
      .where(eq(conversations.leadId, lead?.id ?? ''))
    expect(thread).toHaveLength(2)
    const conversationB = thread.find((row) => row.whatsappAccountId === accountBId)
    expect(conversationB?.initialMessageSentAt).toBeTruthy()

    const messagesB = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationB?.id ?? ''))
    expect(messagesB).toHaveLength(2)
    expect(messagesB.find((message) => message.direction === 'outbound')?.body).toBe(
      'Mensagem inicial do número B',
    )

    const toAAgain = await deliver(
      inboundBody({
        phoneNumberId: 'phone-a',
        from: '5511933334444',
        id: 'wamid.multi-a2',
        text: 'De volta ao número A',
      }),
    )

    expect(toAAgain.statusCode).toBe(200)

    const conversationA = thread.find((row) => row.whatsappAccountId === accountAId)
    const messagesA = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationA?.id ?? ''))
    expect(messagesA).toHaveLength(3)
    expect(messagesA.filter((message) => message.direction === 'outbound')).toHaveLength(1)
  })

  it('ignora eventos de número desativado', async () => {
    await ctx.db
      .update(whatsappAccounts)
      .set({ isActive: false, status: 'disconnected' })
      .where(eq(whatsappAccounts.id, accountBId))

    const response = await deliver(
      inboundBody({
        phoneNumberId: 'phone-b',
        from: '5511933334444',
        id: 'wamid.multi-b2',
        text: 'Mensagem para número desativado',
      }),
    )

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ processed: 0, ignored: 1 })

    const stored = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.providerMessageId, 'wamid.multi-b2'))
    expect(stored).toHaveLength(0)
  })
})
