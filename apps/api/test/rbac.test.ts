import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Permission, UserRole } from '@crm/shared'
import { can, canClient, ROLE_PERMISSIONS, USER_ROLES } from '@crm/shared'
import { describe, expect, it } from 'vitest'
import {
  can as apiCan,
  canCreateUserWithRole,
  canEditUser,
  canManageUser,
} from '../src/lib/permissions.js'

const apiRoot = fileURLToPath(new URL('..', import.meta.url))
const srcRoot = join(apiRoot, 'src')

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(fullPath)
    return entry.name.endsWith('.ts') ? [fullPath] : []
  })
}

function routeFiles(): string[] {
  return sourceFiles(srcRoot).filter((file) => file.endsWith('.routes.ts'))
}

function extractRoutes(): Map<string, string> {
  const routes = new Map<string, string>()

  for (const file of routeFiles()) {
    const content = readFileSync(file, 'utf8')
    const matches = [...content.matchAll(/app\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)]

    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index]
      if (!match) continue

      const start = match.index ?? 0
      const end = matches[index + 1]?.index ?? content.length
      const segment = content.slice(start, end)
      const preHandler = segment.match(/preHandler:\s*([^,\n]+)/)?.[1]?.trim() ?? 'public'
      routes.set(`${match[1]?.toUpperCase()} ${match[2]}`, preHandler)
    }
  }

  return routes
}

function normalizePreHandler(preHandler: string): string {
  if (preHandler === 'app.authenticate') return 'authenticate'
  const permission = preHandler.match(/^app\.requirePermission\('([^']+)'\)$/)
  return permission?.[1] ?? preHandler
}

const expectedRoutes = new Map<string, string>([
  ['GET /health', 'public'],
  ['GET /webhooks/whatsapp', 'public'],
  ['POST /webhooks/whatsapp', 'public'],
  ['POST /v1/auth/login', 'public'],
  ['POST /v1/auth/refresh', 'public'],
  ['POST /v1/auth/logout', 'public'],
  ['POST /v1/auth/change-password', 'authenticate'],
  ['GET /v1/auth/me', 'authenticate'],
  ['GET /v1/leads', 'leads:view_all'],
  ['POST /v1/leads', 'leads:edit'],
  ['GET /v1/leads/:leadId', 'leads:view_all'],
  ['PATCH /v1/leads/:leadId', 'leads:edit'],
  ['POST /v1/leads/:leadId/claim', 'leads:edit'],
  ['POST /v1/leads/:leadId/release', 'leads:edit'],
  ['POST /v1/leads/:leadId/consent', 'leads:edit'],
  ['POST /v1/leads/:leadId/read', 'leads:view_all'],
  ['POST /v1/leads/:leadId/messages', 'conversations:send'],
  ['GET /v1/leads/:leadId/ai-insights', 'leads:view_all'],
  ['POST /v1/leads/:leadId/ai-insights', 'leads:edit'],
  ['PATCH /v1/conversations/:conversationId/ai', 'conversations:manage_ai'],
  ['GET /v1/conversations', 'conversations:view'],
  ['GET /v1/appointments', 'appointments:view'],
  ['POST /v1/appointments', 'appointments:manage'],
  ['GET /v1/appointments/:appointmentId', 'appointments:view'],
  ['PATCH /v1/appointments/:appointmentId', 'appointments:manage'],
  ['GET /v1/cadences', 'cadences:view'],
  ['POST /v1/cadences', 'cadences:manage'],
  ['GET /v1/cadences/:cadenceId', 'cadences:view'],
  ['PATCH /v1/cadences/:cadenceId', 'cadences:manage'],
  ['POST /v1/cadences/:cadenceId/enroll', 'cadences:enroll'],
  ['POST /v1/cadences/:cadenceId/enroll-batch', 'cadences:enroll'],
  ['GET /v1/cadence-eligible-leads', 'cadences:enroll'],
  ['GET /v1/cadence-enrollments', 'cadences:view'],
  ['PATCH /v1/cadence-enrollments/:enrollmentId', 'cadences:manage'],
  ['GET /v1/templates', 'templates:view'],
  ['POST /v1/templates', 'templates:manage'],
  ['POST /v1/templates/sync', 'templates:manage'],
  ['GET /v1/templates/:templateId', 'templates:view'],
  ['PATCH /v1/templates/:templateId', 'templates:manage'],
  ['GET /v1/reports/summary', 'reports:view'],
  ['GET /v1/reports/pilot', 'reports:view'],
  ['GET /v1/reports/cadences', 'reports:view'],
  ['GET /v1/reports/appointments', 'reports:view'],
  ['GET /v1/users', 'users:view'],
  ['POST /v1/users', 'users:manage_sdr'],
  ['PATCH /v1/users/:userId', 'users:manage_sdr'],
  ['GET /v1/whatsapp/accounts', 'whatsapp:view'],
  ['POST /v1/whatsapp/accounts', 'whatsapp:manage'],
  ['PATCH /v1/whatsapp/accounts/:accountId', 'whatsapp:manage'],
  ['POST /v1/whatsapp/accounts/:accountId/deactivate', 'whatsapp:manage'],
  ['GET /v1/whatsapp/account', 'whatsapp:view'],
  ['PATCH /v1/whatsapp/account', 'whatsapp:manage'],
  ['GET /v1/tenants/current', 'tenant:view'],
  ['PATCH /v1/tenants/current', 'tenant:edit'],
  ['GET /v1/dashboard/summary', 'dashboard:view'],
  ['GET /v1/notifications', 'notifications:view'],
  ['GET /v1/notifications/unread-count', 'notifications:view'],
  ['POST /v1/notifications/read', 'notifications:view'],
  ['POST /v1/dev/simulate-inbound', 'dev:simulate'],
])

describe('mapa de permissões', () => {
  it('cobre todos os perfis e nega perfis desconhecidos', () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual([...USER_ROLES].sort())

    for (const permission of Object.values(ROLE_PERMISSIONS).flat()) {
      expect(can('admin', permission)).toBe(true)
      expect(can('manager', permission)).toBeTypeOf('boolean')
      expect(can('sdr', permission)).toBeTypeOf('boolean')
      expect(can('owner' as UserRole, permission)).toBe(false)
      expect(can(undefined, permission)).toBe(false)
    }
  })

  it('mantém as regras de produto por perfil', () => {
    const expectations: Array<[Permission, UserRole[]]> = [
      ['leads:view_all', ['admin', 'manager', 'sdr']],
      ['leads:assign', ['admin', 'manager']],
      ['leads:edit', ['admin', 'manager', 'sdr']],
      ['conversations:send', ['admin', 'manager', 'sdr']],
      ['cadences:manage', ['admin', 'manager']],
      ['templates:manage', ['admin', 'manager']],
      ['reports:export', ['admin', 'manager']],
      ['users:manage', ['admin']],
      ['users:manage_sdr', ['admin', 'manager']],
      ['whatsapp:manage', ['admin']],
      ['tenant:edit', ['admin']],
    ]

    for (const [permission, allowed] of expectations) {
      for (const role of USER_ROLES) {
        expect(can(role, permission), `${role} -> ${permission}`).toBe(allowed.includes(role))
      }
    }
  })

  it('expõe canClient com o mesmo comportamento', () => {
    for (const role of USER_ROLES) {
      for (const permission of Object.values(ROLE_PERMISSIONS).flat()) {
        expect(canClient(role, permission)).toBe(can(role, permission))
        expect(apiCan(role, permission)).toBe(can(role, permission))
      }
    }
  })

  it('preserva a gestão de usuários do gerente limitada a SDR', () => {
    expect(canManageUser('admin', 'manager')).toBe(true)
    expect(canManageUser('manager', 'sdr')).toBe(true)
    expect(canManageUser('manager', 'manager')).toBe(false)
    expect(canManageUser('sdr', 'sdr')).toBe(false)
    expect(canCreateUserWithRole('manager', 'sdr')).toBe(true)
    expect(canCreateUserWithRole('manager', 'admin')).toBe(false)
    expect(canEditUser('manager', 'sdr', ['status'])).toBe(true)
    expect(canEditUser('manager', 'sdr', ['role'])).toBe(false)
    expect(canEditUser('admin', 'admin', ['role', 'status'])).toBe(true)
  })
})

describe('guarda de autorização', () => {
  it('não permite comparações diretas de papel fora do mapa central', () => {
    const roleMappingAllowlist = new Set([
      join('lib', 'session.ts'),
      join('modules', 'auth', 'auth.service.ts'),
      join('modules', 'users', 'users.routes.ts'),
    ])

    const violations = sourceFiles(srcRoot)
      .filter((file) => !file.endsWith(join('lib', 'permissions.ts')))
      .flatMap((file) => {
        const content = readFileSync(file, 'utf8')
        const lines = content.split(/\r?\n/)
        const relativePath = relative(srcRoot, file)

        return lines.flatMap((line, index) => {
          const forbidden =
            /\.role\s*(===|!==)/.test(line) ||
            /\brequireRole\b/.test(line) ||
            (/\buser\.role\b/.test(line) && !roleMappingAllowlist.has(relativePath))

          if (forbidden) {
            return [`${relative(apiRoot, file)}:${index + 1}: ${line.trim()}`]
          }
          return []
        })
      })

    expect(violations).toEqual([])
  })

  it('exige que toda rota esteja na matriz com o guarda esperado', () => {
    const actual = extractRoutes()
    const actualKeys = [...actual.keys()].sort()
    const expectedKeys = [...expectedRoutes.keys()].sort()

    expect(actualKeys).toEqual(expectedKeys)

    for (const [route, expected] of expectedRoutes) {
      expect(normalizePreHandler(actual.get(route) ?? 'missing'), route).toBe(expected)
    }
  })
})
