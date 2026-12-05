import { randomUUID } from 'node:crypto'
import {
  DEFAULT_CONSENT_NO_LABEL,
  DEFAULT_CONSENT_PROMPT_TEXT,
  DEFAULT_CONSENT_TEXT_VERSION,
  DEFAULT_CONSENT_YES_LABEL,
  normalizePhone,
} from '@crm/shared'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  consentEvents,
  consentPrompts,
  conversations,
  leads,
  messages,
  notifications,
  tenants,
} from '../src/db/schema/index.js'
import {
  parseWebhookPayload,
  processWebhookPayload,
} from '../src/modules/whatsapp/webhook.service.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  signWebhookPayload,
  type TestContext,
  testConfig,
} from './helpers.js'

const PHONE_NUMBER_ID = 'consent-prompt-phone'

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

describe('convite de consentimento com botões', () => {
  let context: TestContext
  let tenant: TenantRecord
  let admin: UserRecord
  let sdr: UserRecord
  let cookie: string

  beforeAll(async () => {
    context = await createTestContext()
    tenant = await seedTenant(context.db, { slug: 'consent-prompt', name: 'Clinica Convite' })
    admin = await seedUser(context.db, { tenantId: tenant.id, role: 'admin' })
    sdr = await seedUser(context.db, { tenantId: tenant.id, role: 'sdr' })
    cookie = (await loginAs(context.app, admin.email)).cookie
    await seedWhatsAppAccount(context.db, {
      tenantId: tenant.id,
      phoneNumberId: PHONE_NUMBER_ID,
    })

    await context.db
      .update(tenants)
      .set({
        consentFlowEnabled: true,
        consentPromptText: DEFAULT_CONSENT_PROMPT_TEXT,
        consentYesLabel: DEFAULT_CONSENT_YES_LABEL,
        consentNoLabel: DEFAULT_CONSENT_NO_LABEL,
        consentTextVersion: DEFAULT_CONSENT_TEXT_VERSION,
      })
      .where(eq(tenants.id, tenant.id))
  })

  afterAll(async () => {
    await context.close()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function sendInbound(phone: string, text = 'Ola, tenho interesse') {
    const payload = inboundWebhookBody({
      from: phone,
      id: randomUUID(),
      text,
      name: 'Lead Convite',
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

  async function promptsFor(leadId: string) {
    return context.db
      .select()
      .from(consentPrompts)
      .where(and(eq(consentPrompts.tenantId, tenant.id), eq(consentPrompts.leadId, leadId)))
      .orderBy(asc(consentPrompts.createdAt))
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

  async function createLeadWithConsent(phone: string, status: 'granted' | 'revoked') {
    const created = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie },
      payload: { name: `Lead ${status}`, phone, ownerUserId: admin.id },
    })
    expect(created.statusCode).toBe(201)
    const leadId = created.json().lead.id as string

    const consent = await context.app.inject({
      method: 'POST',
      url: `/v1/leads/${leadId}/consent`,
      headers: { cookie },
      payload: { status, evidence: 'Registro de teste', textVersion: 'v1' },
    })
    expect(consent.statusCode).toBe(200)

    return leadId
  }

  it('envia mensagem inicial e convite com dois botões em dry-run', async () => {
    const phone = '5511977000001'
    await sendInbound(phone)
    const lead = await leadByPhone(phone)
    const prompts = await promptsFor(lead.id)

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      status: 'pending',
      textVersion: DEFAULT_CONSENT_TEXT_VERSION,
      whatsappAccountId: expect.any(String),
    })
    expect(prompts[0]?.providerMessageId).toMatch(/^dry-run-/)
    expect(prompts[0]?.sentAt).not.toBeNull()

    const outbound = await outboundFor(lead.id)
    expect(outbound).toHaveLength(2)
    const initial = outbound.find((message) => message.type === 'text')
    const invite = outbound.find((message) => message.type === 'interactive')
    expect(initial).toBeDefined()
    expect(invite?.body).toContain('Clinica Convite')
    expect(invite?.body).not.toContain('{{clinica}}')

    const events = await context.db
      .select()
      .from(consentEvents)
      .where(and(eq(consentEvents.tenantId, tenant.id), eq(consentEvents.leadId, lead.id)))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'prompt_sent',
      source: 'system',
      textVersion: DEFAULT_CONSENT_TEXT_VERSION,
      promptId: prompts[0]?.id,
      whatsappAccountId: prompts[0]?.whatsappAccountId,
    })
    expect(events[0]?.messageId).toBe(invite?.id)
  })

  it.each(['granted', 'revoked'] as const)(
    'nao envia convite para lead com consentimento %s',
    async (status) => {
      const phone = status === 'granted' ? '5511977000002' : '5511977000003'
      const leadId = await createLeadWithConsent(phone, status)
      await sendInbound(phone)

      expect(await promptsFor(leadId)).toHaveLength(0)
      expect((await outboundFor(leadId)).map((message) => message.type)).toEqual(['text'])
    },
  )

  it('envia no maximo um convite por lead', async () => {
    const phone = '5511977000004'
    await sendInbound(phone)
    const lead = await leadByPhone(phone)
    const [conversation] = await context.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenant.id), eq(conversations.leadId, lead.id)))
      .limit(1)

    if (!conversation) {
      throw new Error('Conversa nao encontrada')
    }

    await context.db
      .update(conversations)
      .set({ initialMessageSentAt: null })
      .where(eq(conversations.id, conversation.id))
    await context.db.update(leads).set({ initialMessageSentAt: null }).where(eq(leads.id, lead.id))

    await sendInbound(phone, 'Continuo interessado')

    expect(await promptsFor(lead.id)).toHaveLength(1)
    expect(
      (await outboundFor(lead.id)).filter((message) => message.type === 'interactive'),
    ).toHaveLength(1)
  })

  it('marca falha do convite, notifica a equipe e nao deixa convite pendente', async () => {
    const phone = '5511977000005'
    const captured: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        captured.push(body)

        if (body.type === 'text') {
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.initial' }] }), {
            status: 200,
          })
        }

        return new Response(
          JSON.stringify({ error: { message: 'Falha no convite', code: 131026 } }),
          { status: 400 },
        )
      }),
    )

    const liveConfig = {
      ...testConfig(),
      whatsappMode: 'live' as const,
      whatsappAccessToken: 'token',
    }
    const payload = parseWebhookPayload(
      JSON.parse(
        inboundWebhookBody({
          from: phone,
          id: randomUUID(),
          text: 'Quero saber mais',
          name: 'Lead Falha',
        }),
      ),
    )
    await processWebhookPayload({ db: context.db, config: liveConfig }, payload)

    const lead = await leadByPhone(phone)
    const prompts = await promptsFor(lead.id)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.status).toBe('failed')
    expect(prompts[0]?.providerMessageId).toBeNull()
    expect(prompts[0]?.resolvedAt).not.toBeNull()

    const interactivePayload = captured.find((body) => body.type === 'interactive') as
      | {
          interactive: {
            type: string
            body: { text: string }
            action: { buttons: Array<{ type: string; reply: { id: string; title: string } }> }
          }
        }
      | undefined
    expect(interactivePayload?.interactive.type).toBe('button')
    expect(interactivePayload?.interactive.action.buttons).toMatchObject([
      { type: 'reply', reply: { id: 'consent_yes', title: DEFAULT_CONSENT_YES_LABEL } },
      { type: 'reply', reply: { id: 'consent_no', title: DEFAULT_CONSENT_NO_LABEL } },
    ])

    const outbound = await outboundFor(lead.id)
    const initial = outbound.find((message) => message.type === 'text')
    const invite = outbound.find((message) => message.type === 'interactive')
    expect(initial?.status).toBe('sent')
    expect(invite?.status).toBe('failed')
    expect(invite?.errorCode).toBe(131026)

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
    expect(alerts.length).toBeGreaterThan(0)
    expect(alerts[0]?.title).toBe('Convite de consentimento não enviado')
  })

  it('nao envia convite quando o fluxo esta desativado', async () => {
    await context.db
      .update(tenants)
      .set({ consentFlowEnabled: false })
      .where(eq(tenants.id, tenant.id))

    const phone = '5511977000006'
    await sendInbound(phone)
    const lead = await leadByPhone(phone)

    expect(await promptsFor(lead.id)).toHaveLength(0)

    await context.db
      .update(tenants)
      .set({ consentFlowEnabled: true })
      .where(eq(tenants.id, tenant.id))
  })

  it('mantem configuracao restrita ao admin e exige nova versao ao mudar o texto', async () => {
    const sdrLogin = await loginAs(context.app, sdr.email)
    const forbidden = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie: sdrLogin.cookie },
      payload: { consentFlowEnabled: false },
    })
    expect(forbidden.statusCode).toBe(403)

    const withoutVersion = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie },
      payload: { consentPromptText: `${DEFAULT_CONSENT_PROMPT_TEXT} Atualizado.` },
    })
    expect(withoutVersion.statusCode).toBe(422)
    expect(withoutVersion.json().error.code).toBe('CONSENT_TEXT_VERSION_REQUIRED')

    const updated = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie },
      payload: {
        consentPromptText: `${DEFAULT_CONSENT_PROMPT_TEXT} Atualizado.`,
        consentTextVersion: '2026-12-v2',
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().tenant.consentPromptText).toContain('Atualizado.')
    expect(updated.json().tenant.consentTextVersion).toBe('2026-12-v2')

    const tooLongLabel = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie },
      payload: { consentYesLabel: '123456789012345678901' },
    })
    expect(tooLongLabel.statusCode).toBe(422)

    const repeatedLabels = await context.app.inject({
      method: 'PATCH',
      url: '/v1/tenants/current',
      headers: { cookie },
      payload: { consentYesLabel: 'Mesmo', consentNoLabel: 'Mesmo' },
    })
    expect(repeatedLabels.statusCode).toBe(422)
    expect(repeatedLabels.json().error.code).toBe('CONSENT_LABELS_MUST_DIFFER')
  })
})
