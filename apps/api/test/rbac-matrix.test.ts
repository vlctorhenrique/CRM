import { randomUUID } from 'node:crypto'
import { can, type Permission, USER_ROLES, type UserRole } from '@crm/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppConfig } from '../src/config/env.js'
import { signAccessToken } from '../src/lib/jwt.js'
import {
  createTestContext,
  loginAs,
  seedTenant,
  seedUser,
  seedWhatsAppAccount,
  type TestContext,
  testConfig,
} from './helpers.js'
import { expectedRoutes } from './rbac-routes.js'

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

const protectedRoutes = [...expectedRoutes.entries()].filter(([, guard]) => guard !== 'public')

describe('matriz de autorização por rota e perfil', () => {
  let context: TestContext
  let config: AppConfig
  let cookies: Record<UserRole, string>
  let adminId: string
  let tenantId: string

  beforeAll(async () => {
    config = testConfig()
    context = await createTestContext(config)
    const tenant = await seedTenant(context.db, { slug: 'rbac-matrix' })
    tenantId = tenant.id

    const admin = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'admin-rbac@clinica.demo',
      role: 'admin',
    })
    const manager = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'manager-rbac@clinica.demo',
      role: 'manager',
    })
    const sdr = await seedUser(context.db, {
      tenantId: tenant.id,
      email: 'sdr-rbac@clinica.demo',
      role: 'sdr',
    })
    await seedWhatsAppAccount(context.db, { tenantId: tenant.id })

    adminId = admin.id
    cookies = {
      admin: (await loginAs(context.app, admin.email)).cookie,
      manager: (await loginAs(context.app, manager.email)).cookie,
      sdr: (await loginAs(context.app, sdr.email)).cookie,
    }
  })

  afterAll(async () => {
    await context.close()
  })

  it('nega 403 quando o perfil não tem a permissão e libera quando tem', async () => {
    for (const [route, guard] of protectedRoutes) {
      const [method, path] = route.split(' ') as [HttpMethod, string]
      const url = path.replace(/:([A-Za-z]+)/g, () => randomUUID())

      for (const role of USER_ROLES) {
        const response = await context.app.inject({
          method,
          url,
          headers: { cookie: cookies[role] },
          ...(method === 'GET' ? {} : { payload: {} }),
        })

        if (guard === 'authenticate' || can(role, guard as Permission)) {
          expect(response.statusCode, `${role} ${route}`).not.toBe(403)
        } else {
          expect(response.statusCode, `${role} ${route}`).toBe(403)
        }
      }
    }
  })

  it('rejeita token com perfil desconhecido', async () => {
    const token = await signAccessToken(config, {
      userId: adminId,
      tenantId,
      role: 'owner' as UserRole,
    })

    const response = await context.app.inject({
      method: 'GET',
      url: '/v1/leads',
      headers: { authorization: `Bearer ${token.token}` },
    })

    expect(response.statusCode).toBe(401)
  })
})
