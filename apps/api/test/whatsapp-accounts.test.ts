import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TenantRecord, UserRecord } from '../src/db/schema/index.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  testConfig,
  type TestContext,
} from './helpers.js'

const credentialsKey = randomBytes(32).toString('base64')

describe('gestão de números de WhatsApp', () => {
  let ctx: TestContext
  let tenant: TenantRecord
  let adminCookie: string
  let sdrCookie: string

  beforeAll(async () => {
    ctx = await createTestContext({ ...testConfig(), whatsappCredentialsKey: credentialsKey })
    tenant = await seedTenant(ctx.db)
    await seedUser(ctx.db, { tenantId: tenant.id, email: 'admin@numeros.demo', role: 'admin' })
    await seedUser(ctx.db, { tenantId: tenant.id, email: 'sdr@numeros.demo', role: 'sdr' })
    await seedWhatsAppAccount(ctx.db, {
      tenantId: tenant.id,
      phoneNumberId: 'phone-principal',
      displayPhoneNumber: '+55 11 90000-0001',
      label: 'Principal',
      productLine: 'Estética',
      agency: 'Matriz',
    })
    adminCookie = (await loginAs(ctx.app, 'admin@numeros.demo')).cookie
    sdrCookie = (await loginAs(ctx.app, 'sdr@numeros.demo')).cookie
  })

  afterAll(async () => {
    await ctx.close()
  })

  it('lista números sem expor credenciais', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().accounts).toHaveLength(1)
    expect(response.json().accounts[0]).toMatchObject({
      label: 'Principal',
      productLine: 'Estética',
      agency: 'Matriz',
      phoneNumberId: 'phone-principal',
      isActive: true,
      hasAccessToken: false,
      accessTokenLast4: null,
    })
    expect(response.body).not.toContain('accessTokenEncrypted')
  })

  it('bloqueia cadastro por não administrador', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: sdrCookie },
      payload: {
        label: 'Unidade 2',
        phoneNumberId: 'phone-2',
        displayPhoneNumber: '+55 11 90000-0002',
      },
    })

    expect(response.statusCode).toBe(403)
  })

  it('cadastra número com token cifrado e rejeita phone id duplicado', async () => {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
      payload: {
        label: 'Unidade 2',
        productLine: 'Emagrecimento',
        agency: 'Filial',
        phoneNumberId: 'phone-2',
        displayPhoneNumber: '+55 11 90000-0002',
        dailySendLimit: 50,
        accessToken: 'EAAG-token-da-unidade-2-9876',
      },
    })

    expect(created.statusCode).toBe(201)
    expect(created.json().account).toMatchObject({
      label: 'Unidade 2',
      productLine: 'Emagrecimento',
      agency: 'Filial',
      isActive: true,
      dailySendLimit: 50,
      hasAccessToken: true,
      accessTokenLast4: '9876',
    })
    expect(created.body).not.toContain('EAAG-token-da-unidade-2-9876')

    const duplicate = await ctx.app.inject({
      method: 'POST',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
      payload: {
        label: 'Duplicado',
        phoneNumberId: 'phone-2',
        displayPhoneNumber: '+55 11 90000-0003',
      },
    })

    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.json().error.code).toBe('PHONE_NUMBER_ID_IN_USE')
  })

  it('atualiza e rotaciona o token de um número', async () => {
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
    })
    const accountId = list
      .json()
      .accounts.find((account: { label: string }) => account.label === 'Unidade 2').id as string

    const updated = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/whatsapp/accounts/${accountId}`,
      headers: { cookie: adminCookie },
      payload: {
        label: 'Unidade 2 - Centro',
        dailySendLimit: 80,
        accessToken: 'EAAG-token-rotacionado-4321',
      },
    })

    expect(updated.statusCode).toBe(200)
    expect(updated.json().account).toMatchObject({
      id: accountId,
      label: 'Unidade 2 - Centro',
      dailySendLimit: 80,
      accessTokenLast4: '4321',
    })
  })

  it('mantém a rota antiga apontando para o número mais antigo ativo', async () => {
    const legacy = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/account',
      headers: { cookie: adminCookie },
    })

    expect(legacy.statusCode).toBe(200)
    expect(legacy.json().account.phoneNumberId).toBe('phone-principal')
  })

  it('desativa número mantendo histórico e protege o último ativo', async () => {
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
    })
    const accounts = list.json().accounts as Array<{ id: string; label: string }>
    const secondary = accounts.find((account) => account.label === 'Unidade 2 - Centro')

    if (!secondary) {
      throw new Error('Conta secundária não encontrada')
    }

    const deactivated = await ctx.app.inject({
      method: 'POST',
      url: `/v1/whatsapp/accounts/${secondary.id}/deactivate`,
      headers: { cookie: adminCookie },
    })

    expect(deactivated.statusCode).toBe(200)
    expect(deactivated.json().account).toMatchObject({ isActive: false, status: 'disconnected' })

    const again = await ctx.app.inject({
      method: 'POST',
      url: `/v1/whatsapp/accounts/${secondary.id}/deactivate`,
      headers: { cookie: adminCookie },
    })

    expect(again.statusCode).toBe(409)

    const primary = accounts.find((account) => account.label === 'Principal')

    if (!primary) {
      throw new Error('Conta principal não encontrada')
    }

    const lastActive = await ctx.app.inject({
      method: 'POST',
      url: `/v1/whatsapp/accounts/${primary.id}/deactivate`,
      headers: { cookie: adminCookie },
    })

    expect(lastActive.statusCode).toBe(409)
    expect(lastActive.json().error.code).toBe('LAST_ACTIVE_ACCOUNT')

    const listed = await ctx.app.inject({
      method: 'GET',
      url: '/v1/whatsapp/accounts',
      headers: { cookie: adminCookie },
    })

    expect(listed.json().accounts).toHaveLength(2)
  })

  it('exige chave de credenciais para armazenar token', async () => {
    const withoutKey = await createTestContext({ ...testConfig(), whatsappCredentialsKey: null })
    const isolatedTenant = await seedTenant(withoutKey.db)
    await seedUser(withoutKey.db, {
      tenantId: isolatedTenant.id,
      email: 'admin@sem-chave.demo',
      role: 'admin',
    })
    const cookie = (await loginAs(withoutKey.app, 'admin@sem-chave.demo')).cookie

    const response = await withoutKey.app.inject({
      method: 'POST',
      url: '/v1/whatsapp/accounts',
      headers: { cookie },
      payload: {
        label: 'Sem chave',
        phoneNumberId: 'phone-sem-chave',
        displayPhoneNumber: '+55 11 90000-0009',
        accessToken: 'token-qualquer-1234',
      },
    })

    expect(response.statusCode).toBe(503)
    expect(response.json().error.code).toBe('WHATSAPP_CREDENTIALS_KEY_MISSING')

    await withoutKey.close()
  })
})
