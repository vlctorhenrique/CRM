import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createTestContext,
  loginAs,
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
        id: 'waba-isolation',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '5511900000000',
                phone_number_id: input.phoneNumberId,
              },
              contacts: [{ profile: { name: 'Contato Isolamento' }, wa_id: input.from }],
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

describe('isolamento entre clínicas', () => {
  let context: TestContext
  let cookieA: string
  let cookieB: string
  let bLeadId: string
  let bConversationLeadId: string
  let bAppointmentId: string
  let bTemplateId: string
  let bCadenceId: string
  let bAccountId: string
  let bAdminEmail: string

  beforeAll(async () => {
    context = await createTestContext()
    const tenantA = await seedTenant(context.db, { slug: 'isolamento-a' })
    const tenantB = await seedTenant(context.db, { slug: 'isolamento-b' })

    const adminA = await seedUser(context.db, {
      tenantId: tenantA.id,
      email: 'admin-a@isolamento.demo',
      role: 'admin',
    })
    const adminB = await seedUser(context.db, {
      tenantId: tenantB.id,
      email: 'admin-b@isolamento.demo',
      role: 'admin',
    })
    bAdminEmail = adminB.email

    await seedWhatsAppAccount(context.db, {
      tenantId: tenantA.id,
      phoneNumberId: 'phone-isolation-a',
    })
    const accountB = await seedWhatsAppAccount(context.db, {
      tenantId: tenantB.id,
      phoneNumberId: 'phone-isolation-b',
    })
    bAccountId = accountB.id

    cookieA = (await loginAs(context.app, adminA.email)).cookie
    cookieB = (await loginAs(context.app, adminB.email)).cookie

    const leadA = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie: cookieA },
      payload: { name: 'Lead da Clínica A', phone: '+5511900000001' },
    })
    expect(leadA.statusCode).toBe(201)

    const leadB = await context.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { cookie: cookieB },
      payload: { name: 'Lead da Clínica B', phone: '+5511900000002' },
    })
    expect(leadB.statusCode).toBe(201)
    bLeadId = leadB.json().lead.id as string

    const appointmentB = await context.app.inject({
      method: 'POST',
      url: '/v1/appointments',
      headers: { cookie: cookieB },
      payload: {
        leadId: bLeadId,
        scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
        ownerUserId: adminB.id,
      },
    })
    expect(appointmentB.statusCode).toBe(201)
    bAppointmentId = appointmentB.json().appointment.id as string

    const templateB = await context.app.inject({
      method: 'POST',
      url: '/v1/templates',
      headers: { cookie: cookieB },
      payload: { name: 'Template B', body: 'Mensagem da clínica B' },
    })
    expect(templateB.statusCode).toBe(201)
    bTemplateId = templateB.json().template.id as string

    const approvedTemplateB = await context.app.inject({
      method: 'PATCH',
      url: `/v1/templates/${bTemplateId}`,
      headers: { cookie: cookieB },
      payload: { status: 'approved' },
    })
    expect(approvedTemplateB.statusCode).toBe(200)

    const cadenceB = await context.app.inject({
      method: 'POST',
      url: '/v1/cadences',
      headers: { cookie: cookieB },
      payload: {
        name: 'Cadência B',
        steps: [{ templateId: bTemplateId, delayHours: 0 }],
      },
    })
    expect(cadenceB.statusCode).toBe(201)
    bCadenceId = cadenceB.json().cadence.id as string

    const inbound = inboundBody({
      phoneNumberId: 'phone-isolation-b',
      from: '5511999990002',
      id: 'wamid.isolation-b',
      text: 'Quero saber mais sobre a clínica B.',
    })
    const received = await context.app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhookPayload(inbound),
      },
      payload: inbound,
    })
    expect(received.statusCode).toBe(200)

    const conversationLead = await context.app.inject({
      method: 'GET',
      url: '/v1/leads?search=5511999990002',
      headers: { cookie: cookieB },
    })
    expect(conversationLead.statusCode).toBe(200)
    bConversationLeadId = conversationLead.json().items[0].id as string
  })

  afterAll(async () => {
    await context.close()
  })

  it('não vaza leads, conversas ou mensagens entre clínicas', async () => {
    const leads = await context.app.inject({
      method: 'GET',
      url: '/v1/leads',
      headers: { cookie: cookieA },
    })
    expect(leads.statusCode).toBe(200)
    expect(leads.json().items.some((item: { id: string }) => item.id === bLeadId)).toBe(false)
    expect(leads.json().items.some((item: { id: string }) => item.id === bConversationLeadId)).toBe(
      false,
    )

    const leadDetail = await context.app.inject({
      method: 'GET',
      url: `/v1/leads/${bConversationLeadId}`,
      headers: { cookie: cookieA },
    })
    expect(leadDetail.statusCode).toBe(404)

    const ownDetail = await context.app.inject({
      method: 'GET',
      url: `/v1/leads/${bConversationLeadId}`,
      headers: { cookie: cookieB },
    })
    expect(ownDetail.statusCode).toBe(200)
    expect(ownDetail.json().messages.length).toBeGreaterThan(0)

    const conversations = await context.app.inject({
      method: 'GET',
      url: '/v1/conversations',
      headers: { cookie: cookieA },
    })
    expect(conversations.statusCode).toBe(200)
    expect(
      conversations
        .json()
        .items.some((item: { leadId: string }) => item.leadId === bConversationLeadId),
    ).toBe(false)
  })

  it('não vaza agenda, relatórios, cadências, templates, usuários ou WhatsApp', async () => {
    const appointments = await context.app.inject({
      method: 'GET',
      url: '/v1/appointments',
      headers: { cookie: cookieA },
    })
    expect(appointments.statusCode).toBe(200)
    expect(
      appointments.json().items.some((item: { id: string }) => item.id === bAppointmentId),
    ).toBe(false)

    const appointmentDetail = await context.app.inject({
      method: 'GET',
      url: `/v1/appointments/${bAppointmentId}`,
      headers: { cookie: cookieA },
    })
    expect(appointmentDetail.statusCode).toBe(404)

    const report = await context.app.inject({
      method: 'GET',
      url: '/v1/reports/summary',
      headers: { cookie: cookieA },
    })
    expect(report.statusCode).toBe(200)
    expect(report.json().leads.total).toBe(1)
    expect(report.json().appointments.total).toBe(0)

    const cadences = await context.app.inject({
      method: 'GET',
      url: '/v1/cadences',
      headers: { cookie: cookieA },
    })
    expect(cadences.statusCode).toBe(200)
    expect(cadences.json().items.some((item: { id: string }) => item.id === bCadenceId)).toBe(false)

    const cadenceDetail = await context.app.inject({
      method: 'GET',
      url: `/v1/cadences/${bCadenceId}`,
      headers: { cookie: cookieA },
    })
    expect(cadenceDetail.statusCode).toBe(404)

    const templates = await context.app.inject({
      method: 'GET',
      url: '/v1/templates',
      headers: { cookie: cookieA },
    })
    expect(templates.statusCode).toBe(200)
    expect(templates.json().items.some((item: { id: string }) => item.id === bTemplateId)).toBe(
      false,
    )

    const templateDetail = await context.app.inject({
      method: 'GET',
      url: `/v1/templates/${bTemplateId}`,
      headers: { cookie: cookieA },
    })
    expect(templateDetail.statusCode).toBe(404)

    const users = await context.app.inject({
      method: 'GET',
      url: '/v1/users',
      headers: { cookie: cookieA },
    })
    expect(users.statusCode).toBe(200)
    expect(users.json().items.some((item: { email: string }) => item.email === bAdminEmail)).toBe(
      false,
    )

    const accounts = await context.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: cookieA },
    })
    expect(accounts.statusCode).toBe(200)
    expect(accounts.json().accounts.some((item: { id: string }) => item.id === bAccountId)).toBe(
      false,
    )
  })
})
