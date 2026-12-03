import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { auditLogs, users } from '../src/db/schema/index.js'
import { updateUser } from '../src/modules/users/users.service.js'
import {
  cookieValueFrom,
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  TEST_PASSWORD,
  type TestContext,
} from './helpers.js'

describe('gestão de usuários', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await createTestContext()
  })

  afterAll(async () => {
    await ctx.close()
  })

  it('permite gerente criar e desativar SDR, mas não editar ou outros perfis', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica RBAC Gerente' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.rbac@clinica.demo',
      role: 'admin',
    })
    const manager = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'gerente.usuarios@clinica.demo',
      role: 'manager',
    })
    const otherManager = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'outro.gerente@clinica.demo',
      role: 'manager',
    })
    const sdr = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'sdr.usuarios@clinica.demo',
      role: 'sdr',
    })
    const managerLogin = await loginAs(ctx.app, manager.email)

    const managerList = await ctx.app.inject({
      method: 'GET',
      url: '/v1/users',
      headers: { cookie: managerLogin.cookie },
    })
    expect(managerList.statusCode).toBe(200)
    expect(managerList.json().items.length).toBeGreaterThanOrEqual(4)

    const managerCreateSdr = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: managerLogin.cookie },
      payload: {
        name: 'Nova SDR',
        email: 'nova.sdr.gerente@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'sdr',
      },
    })
    expect(managerCreateSdr.statusCode).toBe(201)
    expect(managerCreateSdr.json().user.role).toBe('sdr')

    const managerCreateManager = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: managerLogin.cookie },
      payload: {
        name: 'Novo Gerente',
        email: 'novo.gerente@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'manager',
      },
    })
    expect(managerCreateManager.statusCode).toBe(403)
    expect(managerCreateManager.json().error.code).toBe('FORBIDDEN')

    const managerCreateAdmin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: managerLogin.cookie },
      payload: {
        name: 'Novo Admin',
        email: 'novo.admin@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'admin',
      },
    })
    expect(managerCreateAdmin.statusCode).toBe(403)

    const managerDisableSdr = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${sdr.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(managerDisableSdr.statusCode).toBe(200)
    expect(managerDisableSdr.json().user.status).toBe('disabled')

    const managerEditSdr = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${sdr.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { name: 'Alterado pelo gerente' },
    })
    expect(managerEditSdr.statusCode).toBe(403)

    const managerResetSdrPassword = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${sdr.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { password: 'SenhaTemporaria456' },
    })
    expect(managerResetSdrPassword.statusCode).toBe(403)

    const managerUpdateAdmin = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${admin.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { name: 'Alterado pelo gerente' },
    })
    expect(managerUpdateAdmin.statusCode).toBe(403)

    const managerUpdateManager = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${otherManager.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { name: 'Alterado pelo gerente' },
    })
    expect(managerUpdateManager.statusCode).toBe(403)

    const managerPromoteSdr = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${sdr.id}`,
      headers: { cookie: managerLogin.cookie },
      payload: { role: 'manager' },
    })
    expect(managerPromoteSdr.statusCode).toBe(403)
  })

  it('bloqueia SDR e permite admin gerenciar qualquer perfil', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica RBAC Admin' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.rbac.geral@clinica.demo',
      role: 'admin',
    })
    const manager = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'manager.rbac.geral@clinica.demo',
      role: 'manager',
    })
    const sdr = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'sdr.rbac.geral@clinica.demo',
      role: 'sdr',
    })
    const adminLogin = await loginAs(ctx.app, admin.email)
    const sdrLogin = await loginAs(ctx.app, sdr.email)

    const sdrList = await ctx.app.inject({
      method: 'GET',
      url: '/v1/users',
      headers: { cookie: sdrLogin.cookie },
    })
    expect(sdrList.statusCode).toBe(403)

    const sdrCreate = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: sdrLogin.cookie },
      payload: {
        name: 'Novo Usuário',
        email: 'novo.sdr@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'sdr',
      },
    })
    expect(sdrCreate.statusCode).toBe(403)

    const sdrUpdate = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${manager.id}`,
      headers: { cookie: sdrLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(sdrUpdate.statusCode).toBe(403)

    const adminCreateManager = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: adminLogin.cookie },
      payload: {
        name: 'Gerente Criado pelo Admin',
        email: 'gerente.criado.admin@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'manager',
      },
    })
    expect(adminCreateManager.statusCode).toBe(201)
    expect(adminCreateManager.json().user.role).toBe('manager')

    const adminDisableManager = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${manager.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(adminDisableManager.statusCode).toBe(200)
    expect(adminDisableManager.json().user.status).toBe('disabled')

    const adminCreateAdmin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: adminLogin.cookie },
      payload: {
        name: 'Novo Admin',
        email: 'admin.criado.admin@clinica.demo',
        password: 'SenhaTemporaria123',
        role: 'admin',
      },
    })
    expect(adminCreateAdmin.statusCode).toBe(201)
    expect(adminCreateAdmin.json().user.role).toBe('admin')

    const adminDisableAdmin = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${adminCreateAdmin.json().user.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(adminDisableAdmin.statusCode).toBe(200)
    expect(adminDisableAdmin.json().user.status).toBe('disabled')
  })

  it('cria usuário sem expor senha ou hash e registra o ator na auditoria', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica Auditoria Usuários' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.auditoria@clinica.demo',
      role: 'admin',
    })
    const adminLogin = await loginAs(ctx.app, admin.email)
    const password = 'SenhaTemporaria456'

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { cookie: adminLogin.cookie },
      payload: {
        name: 'Nova SDR',
        email: 'nova.sdr.auditoria@clinica.demo',
        password,
        role: 'sdr',
      },
    })

    expect(created.statusCode).toBe(201)
    const body = created.json()
    const rawBody = JSON.stringify(body)
    expect(rawBody).not.toContain(password)
    expect(rawBody).not.toContain('passwordHash')
    expect(rawBody).not.toContain('$argon2')

    const [entry] = await ctx.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.tenantId, tenant.id),
          eq(auditLogs.action, 'user.created'),
          eq(auditLogs.entityId, body.user.id),
        ),
      )
      .limit(1)

    expect(entry?.actorUserId).toBe(admin.id)
    expect(JSON.stringify(entry?.metadata)).not.toContain(password)
    expect(JSON.stringify(entry?.metadata)).not.toContain('$argon2')
  })

  it('revoga refresh tokens ao redefinir a senha do usuário', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica Reset Senha' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.reset@clinica.demo',
      role: 'admin',
    })
    const target = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'sdr.reset@clinica.demo',
      role: 'sdr',
    })
    const adminLogin = await loginAs(ctx.app, admin.email)
    const targetLogin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: target.email, password: TEST_PASSWORD },
    })
    const refreshToken = cookieValueFrom(targetLogin, 'crm_refresh')
    expect(refreshToken).toBeTruthy()

    const newPassword = 'SenhaRedefinida789'
    const updated = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${target.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { password: newPassword },
    })

    expect(updated.statusCode).toBe(200)
    expect(JSON.stringify(updated.json())).not.toContain(newPassword)
    expect(JSON.stringify(updated.json())).not.toContain('passwordHash')

    const reused = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: `crm_refresh=${refreshToken}` },
    })
    expect(reused.statusCode).toBe(401)

    const oldLogin = await loginAs(ctx.app, target.email, TEST_PASSWORD)
    expect(oldLogin.statusCode).toBe(401)

    const newLogin = await loginAs(ctx.app, target.email, newPassword)
    expect(newLogin.statusCode).toBe(200)

    const [entry] = await ctx.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.tenantId, tenant.id),
          eq(auditLogs.action, 'user.updated'),
          eq(auditLogs.entityId, target.id),
        ),
      )
      .limit(1)

    expect(entry?.actorUserId).toBe(admin.id)
    expect(entry?.metadata).toMatchObject({ passwordReset: true })
    expect(JSON.stringify(entry?.metadata)).not.toContain(newPassword)
    expect(JSON.stringify(entry?.metadata)).not.toContain('$argon2')
  })

  it('desativa, revoga tokens e recusa login até reativar o usuário', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica Desativação' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.desativar@clinica.demo',
      role: 'admin',
    })
    const target = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'sdr.desativar@clinica.demo',
      role: 'sdr',
    })
    const adminLogin = await loginAs(ctx.app, admin.email)
    const targetLogin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: target.email, password: TEST_PASSWORD },
    })
    const refreshToken = cookieValueFrom(targetLogin, 'crm_refresh')
    const accessCookie = cookieValueFrom(targetLogin, 'crm_access')
    expect(refreshToken).toBeTruthy()
    expect(accessCookie).toBeTruthy()

    const disabled = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${target.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(disabled.statusCode).toBe(200)
    expect(disabled.json().user.status).toBe('disabled')

    const reusedRefresh = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: `crm_refresh=${refreshToken}` },
    })
    expect(reusedRefresh.statusCode).toBe(401)

    const blockedLogin = await loginAs(ctx.app, target.email)
    expect(blockedLogin.statusCode).toBe(401)

    const blockedSession = await ctx.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { cookie: `crm_access=${accessCookie}` },
    })
    expect(blockedSession.statusCode).toBe(401)

    const reactivated = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${target.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { status: 'active' },
    })
    expect(reactivated.statusCode).toBe(200)
    expect(reactivated.json().user.status).toBe('active')

    const allowedLogin = await loginAs(ctx.app, target.email)
    expect(allowedLogin.statusCode).toBe(200)
  })

  it('impede auto-desativação, auto-rebaixamento e remoção do último admin', async () => {
    const tenant = await seedTenant(ctx.db, { name: 'Clínica Último Admin' })
    const admin = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'admin.unico@clinica.demo',
      role: 'admin',
    })
    const manager = await seedUser(ctx.db, {
      tenantId: tenant.id,
      email: 'gerente.unico@clinica.demo',
      role: 'manager',
    })
    const adminLogin = await loginAs(ctx.app, admin.email)

    const selfDisable = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${admin.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { status: 'disabled' },
    })
    expect(selfDisable.statusCode).toBe(400)
    expect(selfDisable.json().error.code).toBe('SELF_DISABLE_NOT_ALLOWED')

    const selfDemote = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/users/${admin.id}`,
      headers: { cookie: adminLogin.cookie },
      payload: { role: 'manager' },
    })
    expect(selfDemote.statusCode).toBe(400)
    expect(selfDemote.json().error.code).toBe('SELF_ROLE_CHANGE_NOT_ALLOWED')

    await expect(
      updateUser(
        ctx.db,
        tenant.id,
        manager.id,
        'admin',
        admin.id,
        { status: 'disabled' },
        { ip: null, userAgent: null },
      ),
    ).rejects.toMatchObject({ code: 'LAST_ADMIN_NOT_ALLOWED' })

    await expect(
      updateUser(
        ctx.db,
        tenant.id,
        manager.id,
        'admin',
        admin.id,
        { role: 'manager' },
        { ip: null, userAgent: null },
      ),
    ).rejects.toMatchObject({ code: 'LAST_ADMIN_NOT_ALLOWED' })

    const [persisted] = await ctx.db
      .select({ role: users.role, status: users.status })
      .from(users)
      .where(eq(users.id, admin.id))
      .limit(1)
    expect(persisted).toEqual({ role: 'admin', status: 'active' })
  })
})
