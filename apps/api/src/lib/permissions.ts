import { can as canPermission, type Permission, type UserRole } from '@crm/shared'

export type { Permission }
export const can = canPermission

export function canManageUser(actorRole: UserRole, targetRole: UserRole): boolean {
  return (
    can(actorRole, 'users:manage') || (can(actorRole, 'users:manage_sdr') && targetRole === 'sdr')
  )
}

export function canCreateUserWithRole(actorRole: UserRole, role: UserRole): boolean {
  return can(actorRole, 'users:manage') || (can(actorRole, 'users:manage_sdr') && role === 'sdr')
}

export function canEditUser(
  actorRole: UserRole,
  targetRole: UserRole,
  fields: readonly string[],
): boolean {
  if (can(actorRole, 'users:manage')) return true
  if (!can(actorRole, 'users:manage_sdr') || targetRole !== 'sdr') return false
  return fields.every((field) => field === 'status')
}

export function isAdminRole(role: UserRole): boolean {
  return role === 'admin'
}

export function isSameRole(first: UserRole, second: UserRole): boolean {
  return first === second
}
