import { randomUUID } from 'node:crypto'
import { normalizePhone } from '@crm/shared'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import { consentEvents, leads } from '../src/db/schema/index.js'
import { getCadenceEligibility } from '../src/lib/consent.js'
import { isOptOutMessage } from '../src/modules/whatsapp/webhook.service.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  signWebhookPayload,
  type TestContext,
} from './helpers.js'

const PHONE_NUMBER_ID = 'test-phone-number-id'

function inboundWebhookBody(input: { from: string; id: string; text: string; name: string }) {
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
              contacts: [{ profile: { name: input.name }, wa_id: input.from }],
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

describe('isOptOutMessage', () => {
  const corpus: Array<[string, boolean]> = [
    ['PARAR', true],
    ['Pare', true],
    ['sair!', true],
    ['stop', true],
    ['descadastrar', true],
    ['não quero mais receber mensagens', true],
    ['nao me envie mais', true],
    ['pare de me mandar mensagem', true],
    ['Por favor, parar de me enviar mensagens.', true],
    ['quero parar de engordar', false],
    ['preciso parar de comer doce', false],
    ['vou parar o tratamento mês que vem', false],
    ['posso sair da dieta?', false],
    ['não quero parar agora', false],
  ]

  it.each(corpus)('%s => %s', (message, expected) => {
    expect(isOptOutMessage(message)).toBe(expected)
  })
})

describe('getCadenceEligibility', () => {
  it('aceita apenas lead com consentimento concedido e sem opt-out', () => {
    expect(
      getCadenceEligibility({ consentStatus: 'granted', optOutAt: null, status: 'new' }),
    ).toEqual({ eligible: true, reason: 'ok' })
  })

  it('sinaliza lead nunca questionado', () => {
    expect(
      getCadenceEligibility({ consentStatus: 'unknown', optOutAt: null, status: 'new' }),
    ).toEqual({ eligible: false, reason: 'not_asked' })
  })

  it('sinaliza consentimento revogado', () => {
    expect(
      getCadenceEligibility({ consentStatus: 'revoked', optOutAt: null, status: 'new' }),
    ).toEqual({ eligible: false, reason: 'revoked' })
  })

  it('prioriza opt-out registrado', () => {
    expect(
      getCadenceEligibility({
        consentStatus: 'granted',
        optOutAt: new Date(),
        status: 'new',
      }),
    ).toEqual({ eligible: false, reason: 'opt_out' })

    expect(
      getCadenceEligibility({ consentStatus: 'granted', optOutAt: null, status: 'opt_out' }),
    ).toEqual({ eligible: false, reason: 'opt_out' })
  })
})

describe('histórico de consentimento', () => {
  let context: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let cookie: string

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'consent-events' })
    admin = await seedUser(context.db, { tenantId: tenant.id, role: 'admin' })
    cookie = (await loginAs(context.app, admin.email)).cookie
    await seedWhatsAppAccount(context.db, { tenantId: tenant.id })
  })

  afterAll(async () => {
    await context.close()
  })

  async function createLead(name: string, phone: string): Promise<string> {
    const created = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie },
      payload: { name, phone, ownerUserId: admin.id },
    })
    expect(created.statusCode).toBe(201)
    return created.json().lead.id as string
  }

  async function eventsFor(leadId: string) {
    return context.db
      .select()
      .from(consentEvents)
      .where(and(eq(consentEvents.tenantId, tenant.id), eq(consentEvents.leadId, leadId)))
      .orderBy(asc(consentEvents.createdAt))
  }

  it('grava evento a cada mudança manual de consentimento', async () => {
    const leadId = await createLead('Consentimento Manual', '11966660001')

    const granted = await context.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status: 'granted', evidence: 'Contato telefônico', textVersion: 'v1' },
    })
    expect(granted.statusCode).toBe(200)

    const revoked = await context.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status: 'revoked', evidence: 'Pedido do titular', textVersion: 'v2' },
    })
    expect(revoked.statusCode).toBe(200)

    const events = await eventsFor(leadId)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      event: 'granted_manual',
      source: 'manual',
      evidence: 'Contato telefônico',
      textVersion: 'v1',
      actorUserId: admin.id,
    })
    expect(events[1]).toMatchObject({
      event: 'revoked_manual',
      source: 'manual',
      evidence: 'Pedido do titular',
      textVersion: 'v2',
      actorUserId: admin.id,
    })
  })

  it('grava evento de opt-out recebido pelo webhook', async () => {
    const phone = '5511955550001'
    const messageId = randomUUID()
    const payload = inboundWebhookBody({
      from: phone,
      id: messageId,
      text: 'PARAR',
      name: 'Opt Out Webhook',
    })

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

    const [lead] = await context.db
      .select()
      .from(leads)
      .where(and(eq(leads.tenantId, tenant.id), eq(leads.phoneNormalized, normalizePhone(phone))))
      .limit(1)
    expect(lead).toBeDefined()

    const events = await eventsFor(lead?.id ?? '')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'revoked_opt_out',
      source: 'whatsapp',
      evidence: 'PARAR',
      messageId,
    })
    expect(events[0]?.whatsappAccountId).not.toBeNull()
  })
})
