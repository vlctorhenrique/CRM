import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../src/config/env.js'
import type { TenantRecord, UserRecord, WhatsAppAccountRecord } from '../src/db/schema/index.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  type TestContext,
  testConfig,
} from './helpers.js'

function graphResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  const mock = vi.fn(async (input: string | URL | Request) => handler(String(input)))
  vi.stubGlobal('fetch', mock)
  return mock
}

describe('sincronização de templates com a Meta', () => {
  let context: TestContext
  let config: AppConfig
  let tenant: TenantRecord
  let admin: UserRecord
  let manager: UserRecord
  let sdr: UserRecord
  let adminCookie: string
  let managerCookie: string
  let sdrCookie: string
  let account: WhatsAppAccountRecord

  async function createLocalTemplate(
    name: string,
    metaTemplateName: string,
    body = 'Olá {{nome}}, tudo bem?',
  ) {
    const response = await context.app.inject({
      method: 'POST',
      url: '/v1/templates',
      headers: { cookie: adminCookie },
      payload: {
        name,
        metaTemplateName,
        metaLanguage: 'pt_BR',
        category: 'utility',
        body,
      },
    })

    expect(response.statusCode).toBe(201)
    return response.json().template as { id: string }
  }

  async function sync(accountId: string, cookie = adminCookie) {
    return context.app.inject({
      method: 'POST',
      url: '/v1/templates/sync',
      headers: { cookie },
      payload: { whatsappAccountId: accountId },
    })
  }

  beforeAll(async () => {
    config = { ...testConfig(), whatsappAccessToken: 'meta-test-token' }
    context = await createTestContext(config)
    tenant = await seedTenant(context.db, { slug: 'templates-meta-sync' })
    admin = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'admin-templates-meta@clinica.demo',
      role: 'admin',
    })
    manager = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'manager-templates-meta@clinica.demo',
      role: 'manager',
    })
    sdr = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'sdr-templates-meta@clinica.demo',
      role: 'sdr',
    })
    adminCookie = (await loginAs(context.app, admin.email)).cookie
    managerCookie = (await loginAs(context.app, manager.email)).cookie
    sdrCookie = (await loginAs(context.app, sdr.email)).cookie
    account = await seedWhatsAppAccount(context.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-templates-meta',
      wabaId: 'waba-templates-meta',
    })

    await createLocalTemplate('Boas-vindas Meta', 'boas_vindas')
    await createLocalTemplate('Em aprovação Meta', 'em_aprovacao')
    await createLocalTemplate('Recusado Meta', 'recusado')
    await createLocalTemplate('Pausado Meta', 'pausado')
    await createLocalTemplate('Desabilitado Meta', 'desabilitado')
  })

  afterAll(async () => {
    await context.close()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('atualiza status, motivo, vínculo e lista os templates não vinculados', async () => {
    const fetchMock = stubFetch((url) => {
      if (url.includes('after=cursor-1')) {
        return graphResponse({
          data: [
            {
              id: 'meta-3',
              name: 'recusado',
              status: 'REJECTED',
              language: 'pt_BR',
              category: 'UTILITY',
              rejected_reason: 'Conteúdo promocional fora da política',
            },
            {
              id: 'meta-4',
              name: 'pausado',
              status: 'PAUSED',
              language: 'pt_BR',
              category: 'UTILITY',
            },
            {
              id: 'meta-5',
              name: 'desabilitado',
              status: 'DISABLED',
              language: 'pt_BR',
              category: 'UTILITY',
            },
            {
              id: 'meta-6',
              name: 'nao_vinculado',
              status: 'APPROVED',
              language: 'pt_BR',
              category: 'MARKETING',
            },
          ],
        })
      }

      return graphResponse({
        data: [
          {
            id: 'meta-1',
            name: 'boas_vindas',
            status: 'APPROVED',
            language: 'pt_BR',
            category: 'UTILITY',
          },
          {
            id: 'meta-2',
            name: 'em_aprovacao',
            status: 'PENDING',
            language: 'pt_BR',
            category: 'UTILITY',
          },
        ],
        paging: {
          cursors: { after: 'cursor-1' },
          next: 'https://graph.facebook.com/next-page',
        },
      })
    })

    const response = await sync(account.id)

    expect(response.statusCode).toBe(200)
    expect(response.json().synced).toBe(5)
    expect(response.json().unlinked).toHaveLength(1)
    expect(response.json().unlinked[0]).toMatchObject({
      metaTemplateId: 'meta-6',
      name: 'nao_vinculado',
      language: 'pt_BR',
      status: 'APPROVED',
    })

    const calls = fetchMock.mock.calls.map(([input]) => String(input))
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('/waba-templates-meta/message_templates')
    expect(calls[1]).toContain('after=cursor-1')

    const list = await context.app.inject({
      method: 'GET',
      url: '/v1/templates?limit=100',
      headers: { cookie: adminCookie },
    })
    expect(list.statusCode).toBe(200)
    const byName = new Map<string, Record<string, unknown>>(
      (list.json().items as Array<Record<string, unknown>>).map((item) => [
        item.name as string,
        item,
      ]),
    )

    expect(byName.get('Boas-vindas Meta')).toMatchObject({
      status: 'approved',
      metaTemplateId: 'meta-1',
    })
    expect(byName.get('Em aprovação Meta')).toMatchObject({
      status: 'pending',
      metaTemplateId: 'meta-2',
    })
    expect(byName.get('Recusado Meta')).toMatchObject({
      status: 'rejected',
      metaTemplateId: 'meta-3',
      rejectionReason: 'Conteúdo promocional fora da política',
    })
    expect(byName.get('Pausado Meta')).toMatchObject({
      status: 'paused',
      metaTemplateId: 'meta-4',
    })
    expect(byName.get('Desabilitado Meta')).toMatchObject({
      status: 'paused',
      metaTemplateId: 'meta-5',
    })
    expect(byName.get('Boas-vindas Meta')?.metaSyncedAt).toBeTruthy()
    expect(byName.get('nao_vinculado')).toBeUndefined()
  })

  it('aceita gerente e bloqueia SDR', async () => {
    stubFetch(() => graphResponse({ data: [] }))
    const managerResponse = await sync(account.id, managerCookie)
    expect(managerResponse.statusCode).toBe(200)

    const sdrResponse = await sync(account.id, sdrCookie)
    expect(sdrResponse.statusCode).toBe(403)
  })

  it('exige wabaId na conta', async () => {
    const withoutWaba = await seedWhatsAppAccount(context.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-sem-waba',
      wabaId: null,
    })

    const response = await sync(withoutWaba.id)

    expect(response.statusCode).toBe(422)
    expect(response.json().error.code).toBe('WHATSAPP_WABA_ID_MISSING')
  })

  it('devolve mensagem clara para token recusado pela Meta', async () => {
    stubFetch(() => graphResponse({ error: { message: 'Invalid OAuth access token' } }, 401))

    const response = await sync(account.id)

    expect(response.statusCode).toBe(502)
    expect(response.json().error.code).toBe('META_TEMPLATE_SYNC_FAILED')
    expect(response.json().error.message.toLowerCase()).toContain('token')
  })
})
