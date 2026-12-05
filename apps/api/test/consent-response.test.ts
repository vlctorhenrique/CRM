import { randomUUID } from 'node:crypto'
import { normalizePhone } from '@crm/shared'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  consentEvents,
  consentPrompts,
  leads,
  messages,
  notifications,
  tenants,
} from '../src/db/schema/index.js'
import { expireStaleConsentPrompts } from '../src/modules/whatsapp/consent-prompt.service.js'
import {
  createTestContext,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  signWebhookPayload,
  type TestContext,
} from './helpers.js'

const PHONE_NUMBER_ID = 'consent-response-phone'

interface InboundInput {
  from: string
  id?: string
  text?: string
  buttonId?: string
  buttonTitle?: string
  contextMessageId?: string
  name?: string
}

function inboundWebhookBody(input: InboundInput): string {
  const message: Record<string, unknown> = {
    from: input.from,
    id: input.id ?? randomUUID(),
    timestamp: String(Math.floor(Date.now() / 1000)),
  }

  if (input.buttonId) {
    message.type = 'interactive'
    message.interactive = {
      type: 'button_reply',
      button_reply: {
        id: input.buttonId,
        title: input.buttonTitle ?? 'Botão',
      },
    }

    if (input.contextMessageId) {
      message.context = {
        from: input.from,
        id: input.contextMessageId,
      }
    }
  } else {
    message.type = 'text'
    message.text = { body: input.text ?? '' }
  }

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
                phone_number_id: PHONE_NUMBER_ID,
              },
              contacts: [
                { profile: { name: input.name ?? 'Lead Consentimento' }, wa_id: input.from },
              ],
              messages: [message],
            },
          },
        ],
      },
    ],
  })
}

describe('resposta do convite de consentimento', () => {
  let context: TestContext
  let tenant: TenantRecord
  let sdr: UserRecord
  let accountId: string
  let phoneSequence = 0

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'consent-response', name: 'Clinica Resposta' })
    sdr = await seedUser(context.db, { tenantId: tenant.id, role: 'sdr' })
    const account = await seedWhatsAppAccount(context.db, {
      tenantId: tenant.id,
      phoneNumberId: PHONE_NUMBER_ID,
    })
    accountId = account.id

    await context.db
      .update(tenants)
      .set({
        consentFlowEnabled: true,
        consentConfirmationEnabled: true,
      })
      .where(eq(tenants.id, tenant.id))
  })

  afterEach(async () => {
    await context.db
      .update(tenants)
      .set({
        consentFlowEnabled: true,
        consentConfirmationEnabled: true,
      })
      .where(eq(tenants.id, tenant.id))
  })

  afterAll(async () => {
    await context.close()
  })

  async function sendInbound(input: InboundInput) {
    const payload = inboundWebhookBody(input)
    const response = await context.app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhookPayload(payload),
      },
      payload,
    })
    expect(response.statusCode).toBe(200)
    return payload
  }

  async function leadByPhone(phone: string) {
    const [lead] = await context.db
      .select()
      .from(leads)
      .where(and(eq(leads.tenantId, tenant.id), eq(leads.phoneNormalized, normalizePhone(phone))))
      .limit(1)

    if (!lead) {
      throw new Error('Lead nao encontrado')
    }

    return lead
  }

  async function promptFor(leadId: string) {
    const [prompt] = await context.db
      .select()
      .from(consentPrompts)
      .where(and(eq(consentPrompts.tenantId, tenant.id), eq(consentPrompts.leadId, leadId)))
      .limit(1)

    if (!prompt) {
      throw new Error('Convite nao encontrado')
    }

    return prompt
  }

  async function eventsFor(leadId: string) {
    return context.db
      .select()
      .from(consentEvents)
      .where(and(eq(consentEvents.tenantId, tenant.id), eq(consentEvents.leadId, leadId)))
      .orderBy(asc(consentEvents.createdAt))
  }

  async function outboundFor(leadId: string) {
    return context.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenant.id),
          eq(messages.leadId, leadId),
          eq(messages.direction, 'outbound'),
        ),
      )
      .orderBy(asc(messages.createdAt))
  }

  function nextPhone(): string {
    phoneSequence += 1
    return `5511989${String(phoneSequence).padStart(6, '0')}`
  }

  async function createPromptedLead(phone: string) {
    await sendInbound({ from: phone, text: 'Ola, tenho interesse' })
    const lead = await leadByPhone(phone)
    const prompt = await promptFor(lead.id)
    return { lead, prompt }
  }

  async function sendHumanMessage(leadId: string, conversationId: string, after: Date) {
    const createdAt = new Date(after.getTime() + 1_000)
    await context.db.insert(messages).values({
      id: randomUUID(),
      tenantId: tenant.id,
      conversationId,
      leadId,
      whatsappAccountId: accountId,
      direction: 'outbound',
      type: 'text',
      status: 'sent',
      providerMessageId: `human-${randomUUID()}`,
      body: 'Oi, tudo bem?',
      senderUserId: sdr.id,
      providerTimestamp: createdAt,
      createdAt,
      updatedAt: createdAt,
    })
  }

  it('aceita pelo botao com context do convite e confirma o lead', async () => {
    const phone = '5511988000001'
    const { lead, prompt } = await createPromptedLead(phone)
    const messageId = randomUUID()

    await sendInbound({
      from: phone,
      id: messageId,
      buttonId: 'consent_yes',
      buttonTitle: 'Sim, pode enviar',
      contextMessageId: prompt.providerMessageId ?? '',
    })

    const updatedLead = await leadByPhone(phone)
    const updatedPrompt = await promptFor(lead.id)
    expect(updatedPrompt.status).toBe('accepted')
    expect(updatedPrompt.resolvedMessageId).toBe(messageId)
    expect(updatedPrompt.resolvedAt).not.toBeNull()
    expect(updatedLead.consentStatus).toBe('granted')
    expect(updatedLead.consentEvidence).toContain('consent_yes')
    expect(updatedLead.consentTextVersion).toBe(prompt.textVersion)
    expect(updatedLead.optOutAt).toBeNull()

    const events = await eventsFor(lead.id)
    const granted = events.find((event) => event.event === 'granted_button')
    expect(granted).toMatchObject({
      source: 'whatsapp',
      textVersion: prompt.textVersion,
      promptId: prompt.id,
      messageId,
      whatsappAccountId: accountId,
    })
    expect(granted?.evidence).toContain('Sim, pode enviar')

    const outbound = await outboundFor(lead.id)
    expect(outbound.at(-1)?.body).toBe('Obrigado! Vamos manter contato por aqui.')
    expect(outbound.at(-1)?.senderUserId).toBeNull()
  })

  it('recusa pelo botao, confirma o lead e nao marca opt-out', async () => {
    const phone = '5511988000002'
    const { lead, prompt } = await createPromptedLead(phone)

    await sendInbound({
      from: phone,
      buttonId: 'consent_no',
      buttonTitle: 'Não, obrigado',
      contextMessageId: prompt.providerMessageId ?? '',
    })

    const updatedLead = await leadByPhone(phone)
    const updatedPrompt = await promptFor(lead.id)
    expect(updatedPrompt.status).toBe('declined')
    expect(updatedLead.consentStatus).toBe('revoked')
    expect(updatedLead.optOutAt).toBeNull()
    expect(updatedLead.status).not.toBe('opt_out')

    const events = await eventsFor(lead.id)
    expect(events.some((event) => event.event === 'declined')).toBe(true)
    const outbound = await outboundFor(lead.id)
    expect(outbound.at(-1)?.body).toBe('Tudo bem, não enviaremos mensagens automáticas.')
  })

  it.each(['Sim!', 'SIM ??', 'pode sim', 'autorizo'])(
    'aceita pelo texto estrito: %s',
    async (text) => {
      const phone = nextPhone()
      const { lead, prompt } = await createPromptedLead(phone)
      const messageId = randomUUID()

      await sendInbound({ from: phone, id: messageId, text })

      const updatedLead = await leadByPhone(phone)
      const updatedPrompt = await promptFor(lead.id)
      expect(updatedPrompt.status).toBe('accepted')
      expect(updatedLead.consentStatus).toBe('granted')

      const granted = (await eventsFor(lead.id)).find((event) => event.event === 'granted_text')
      expect(granted).toMatchObject({
        evidence: text,
        textVersion: prompt.textVersion,
        messageId,
        whatsappAccountId: accountId,
      })
    },
  )

  it.each(['sim, quero botox', 'ok', '??', 'talvez', 'me liga'])(
    'nao altera o consentimento para texto ambiguo: %s',
    async (text) => {
      const phone = nextPhone()
      const { lead } = await createPromptedLead(phone)

      await sendInbound({ from: phone, text })

      const updatedLead = await leadByPhone(phone)
      const updatedPrompt = await promptFor(lead.id)
      expect(updatedPrompt.status).toBe('pending')
      expect(updatedLead.consentStatus).toBe('unknown')
      expect((await eventsFor(lead.id)).map((event) => event.event)).toEqual(['prompt_sent'])
    },
  )

  it.each(['não', 'agora não'])('recusa pelo texto estrito: %s', async (text) => {
    const phone = nextPhone()
    const { lead } = await createPromptedLead(phone)

    await sendInbound({ from: phone, text })

    const updatedLead = await leadByPhone(phone)
    const updatedPrompt = await promptFor(lead.id)
    expect(updatedPrompt.status).toBe('declined')
    expect(updatedLead.consentStatus).toBe('revoked')
    expect(updatedLead.optOutAt).toBeNull()
    expect((await eventsFor(lead.id)).some((event) => event.event === 'declined')).toBe(true)
  })

  it('envia possible_accept_review quando a SDR ja falou com o lead', async () => {
    const phone = '5511988000003'
    const { lead, prompt } = await createPromptedLead(phone)
    await sendHumanMessage(lead.id, prompt.conversationId, prompt.sentAt ?? prompt.createdAt)

    await sendInbound({ from: phone, text: 'sim' })

    const updatedLead = await leadByPhone(phone)
    const updatedPrompt = await promptFor(lead.id)
    expect(updatedPrompt.status).toBe('pending')
    expect(updatedLead.consentStatus).toBe('unknown')

    const events = await eventsFor(lead.id)
    expect(events.some((event) => event.event === 'possible_accept_review')).toBe(true)
    expect(events.some((event) => event.event === 'granted_text')).toBe(false)

    const alerts = await context.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.tenantId, tenant.id),
          eq(notifications.entityType, 'lead'),
          eq(notifications.entityId, lead.id),
        ),
      )
    expect(alerts.some((alert) => alert.title.includes('Possível aceite'))).toBe(true)
    expect(alerts.some((alert) => alert.body.includes('sim'))).toBe(true)
  })

  it('ignora aceite de lead com opt-out sem conceder consentimento', async () => {
    const phone = '5511988000004'
    const { lead } = await createPromptedLead(phone)
    await context.db
      .update(leads)
      .set({
        status: 'opt_out',
        consentStatus: 'revoked',
        optOutAt: new Date(),
      })
      .where(eq(leads.id, lead.id))

    await sendInbound({ from: phone, text: 'sim' })

    const updatedLead = await leadByPhone(phone)
    const updatedPrompt = await promptFor(lead.id)
    expect(updatedLead.consentStatus).toBe('revoked')
    expect(updatedLead.optOutAt).not.toBeNull()
    expect(updatedPrompt.status).toBe('pending')
    expect((await eventsFor(lead.id)).some((event) => event.event === 'granted_text')).toBe(false)
    expect(
      (await eventsFor(lead.id)).some((event) => event.event === 'consent_reply_ignored_optout'),
    ).toBe(true)
  })

  it('revoga o consentimento quando o lead envia opt-out depois de aceitar', async () => {
    const phone = '5511988000005'
    const { lead, prompt } = await createPromptedLead(phone)

    await sendInbound({
      from: phone,
      buttonId: 'consent_yes',
      contextMessageId: prompt.providerMessageId ?? '',
    })
    await sendInbound({ from: phone, text: 'PARAR' })

    const updatedLead = await leadByPhone(phone)
    expect(updatedLead.status).toBe('opt_out')
    expect(updatedLead.consentStatus).toBe('revoked')
    expect(updatedLead.optOutAt).not.toBeNull()
    expect((await eventsFor(lead.id)).some((event) => event.event === 'revoked_opt_out')).toBe(true)
  })

  it('ignora botao com context de outro lead ou de convite ja resolvido', async () => {
    const firstPhone = '5511988000006'
    const first = await createPromptedLead(firstPhone)
    const secondPhone = '5511988000007'
    const second = await createPromptedLead(secondPhone)

    await sendInbound({
      from: secondPhone,
      buttonId: 'consent_yes',
      contextMessageId: first.prompt.providerMessageId ?? '',
    })

    expect((await promptFor(first.lead.id)).status).toBe('pending')
    expect((await promptFor(second.lead.id)).status).toBe('pending')
    expect(
      (await eventsFor(second.lead.id)).some((event) => event.event === 'granted_button'),
    ).toBe(false)

    await sendInbound({
      from: firstPhone,
      buttonId: 'consent_yes',
      contextMessageId: first.prompt.providerMessageId ?? '',
    })
    await sendInbound({
      from: firstPhone,
      buttonId: 'consent_no',
      contextMessageId: first.prompt.providerMessageId ?? '',
    })

    expect((await promptFor(first.lead.id)).status).toBe('accepted')
    expect((await leadByPhone(firstPhone)).consentStatus).toBe('granted')
    expect(
      (await eventsFor(first.lead.id)).filter((event) => event.event === 'granted_button'),
    ).toHaveLength(1)
  })

  it('processa o mesmo webhook de aceite apenas uma vez', async () => {
    const phone = '5511988000008'
    const { lead, prompt } = await createPromptedLead(phone)
    const input: InboundInput = {
      from: phone,
      id: randomUUID(),
      buttonId: 'consent_yes',
      contextMessageId: prompt.providerMessageId ?? '',
    }
    const payload = await sendInbound(input)

    const response = await context.app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhookPayload(payload),
      },
      payload,
    })
    expect(response.statusCode).toBe(200)

    const events = await eventsFor(lead.id)
    expect(events.filter((event) => event.event === 'granted_button')).toHaveLength(1)
    expect((await outboundFor(lead.id)).filter((message) => message.type === 'text')).toHaveLength(
      2,
    )
  })

  it('expira convites pending com mais de 72h e registra o evento', async () => {
    const phone = '5511988000009'
    const { lead, prompt } = await createPromptedLead(phone)
    const now = new Date()
    const old = new Date(now.getTime() - 73 * 60 * 60 * 1000)

    await context.db
      .update(consentPrompts)
      .set({ sentAt: old, createdAt: old })
      .where(eq(consentPrompts.id, prompt.id))

    expect(await expireStaleConsentPrompts(context.db, now)).toBe(1)

    const expired = await promptFor(lead.id)
    expect(expired.status).toBe('expired')
    expect(expired.resolvedAt).not.toBeNull()
    const event = (await eventsFor(lead.id)).find((row) => row.event === 'expired')
    expect(event).toMatchObject({
      source: 'system',
      promptId: prompt.id,
      textVersion: prompt.textVersion,
      whatsappAccountId: accountId,
    })

    await sendInbound({ from: phone, text: 'sim' })
    expect((await leadByPhone(phone)).consentStatus).toBe('unknown')
    expect((await eventsFor(lead.id)).some((row) => row.event === 'granted_text')).toBe(false)
  })

  it('nao envia confirmacao ao lead quando a opcao esta desligada', async () => {
    const phone = '5511988000010'
    const { lead, prompt } = await createPromptedLead(phone)
    await context.db
      .update(tenants)
      .set({ consentConfirmationEnabled: false })
      .where(eq(tenants.id, tenant.id))

    await sendInbound({
      from: phone,
      buttonId: 'consent_yes',
      contextMessageId: prompt.providerMessageId ?? '',
    })

    expect((await promptFor(lead.id)).status).toBe('accepted')
    const confirmations = (await outboundFor(lead.id)).filter(
      (message) => message.body === 'Obrigado! Vamos manter contato por aqui.',
    )
    expect(confirmations).toHaveLength(0)
  })
})
