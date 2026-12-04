'use client'

import {
  type AuthUser,
  canClient,
  createUserSchema,
  ROLE_LABELS,
  USER_ROLES,
  USER_STATUS_LABELS,
  type UserRole,
  updateUserSchema,
} from '@crm/shared'
import {
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  UserCheck,
  Users,
  UserX,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input, inputClasses } from '@/components/ui/input'
import { ApiClientError, apiRequest } from '@/lib/client-api'
import { generateTemporaryPassword } from '@/lib/password'
import { formatDateTime, initials } from '@/lib/utils'

const MANAGER_CREATE_ROLES: readonly UserRole[] = ['sdr']

interface CreateFormState {
  name: string
  email: string
  role: UserRole
  password: string
}

interface EditFormState {
  name: string
  email: string
  role: UserRole
}

const EMPTY_CREATE_FORM: CreateFormState = {
  name: '',
  email: '',
  role: 'sdr',
  password: '',
}

function sortMembers(members: AuthUser[]): AuthUser[] {
  return [...members].sort((left, right) => left.name.localeCompare(right.name, 'pt-BR'))
}

function requestErrorMessage(cause: unknown): string {
  return cause instanceof ApiClientError
    ? cause.message
    : 'Não foi possível concluir a operação. Tente novamente.'
}

function validationMessage(error: { issues: Array<{ message: string }> }): string {
  return error.issues[0]?.message ?? 'Confira os dados informados.'
}

function RoleOptions({ roles }: { roles: readonly UserRole[] }) {
  return (
    <>
      {roles.map((role) => (
        <option key={role} value={role}>
          {ROLE_LABELS[role]}
        </option>
      ))}
    </>
  )
}

export function TeamManager({
  members: initialMembers,
  currentUserId,
  currentUserRole,
}: {
  members: AuthUser[]
  currentUserId: string
  currentUserRole: UserRole
}) {
  const isAdmin = canClient(currentUserRole, 'users:manage')
  const canManage = canClient(currentUserRole, 'users:manage_sdr')
  const createRoles = isAdmin ? USER_ROLES : MANAGER_CREATE_ROLES
  const canToggleMember = (member: AuthUser) =>
    isAdmin || (canClient(currentUserRole, 'users:manage_sdr') && member.role === 'sdr')
  const [members, setMembers] = useState(() => sortMembers(initialMembers))
  const [showCreate, setShowCreate] = useState(false)
  const [createForm, setCreateForm] = useState<CreateFormState>(EMPTY_CREATE_FORM)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<EditFormState | null>(null)
  const [resettingId, setResettingId] = useState<string | null>(null)
  const [revealedPassword, setRevealedPassword] = useState<{
    memberName: string
    password: string
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const resettingMember = members.find((member) => member.id === resettingId) ?? null
  const editingMember = members.find((member) => member.id === editingId) ?? null

  const replaceMember = (updated: AuthUser) => {
    setMembers((current) =>
      sortMembers(current.map((member) => (member.id === updated.id ? updated : member))),
    )
  }

  const copyValue = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setNotice('Senha copiada para a área de transferência.')
    } catch {
      setError('Não foi possível copiar automaticamente. Selecione e copie a senha.')
    }
  }

  const createMember = async () => {
    setError(null)
    setNotice(null)

    const parsed = createUserSchema.safeParse(createForm)

    if (!parsed.success) {
      setError(validationMessage(parsed.error))
      return
    }

    setBusy(true)

    try {
      const result = await apiRequest<{ user: AuthUser }>('/v1/users', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      })

      setMembers((current) => sortMembers([...current, result.user]))
      setRevealedPassword({ memberName: result.user.name, password: parsed.data.password })
      setCreateForm(EMPTY_CREATE_FORM)
      setShowCreate(false)
      setNotice('Usuário criado. A senha temporária é exibida apenas uma vez.')
    } catch (cause) {
      setError(requestErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (member: AuthUser) => {
    setResettingId(null)
    setShowCreate(false)
    setEditingId(member.id)
    setEditForm({ name: member.name, email: member.email, role: member.role })
    setError(null)
    setNotice(null)
  }

  const saveEdit = async (member: AuthUser) => {
    if (!editForm) {
      return
    }

    setError(null)
    setNotice(null)

    const payload = {
      name: editForm.name,
      email: editForm.email,
      ...(member.id === currentUserId ? {} : { role: editForm.role }),
    }
    const parsed = updateUserSchema.safeParse(payload)

    if (!parsed.success) {
      setError(validationMessage(parsed.error))
      return
    }

    setBusy(true)

    try {
      const result = await apiRequest<{ user: AuthUser }>(`/v1/users/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify(parsed.data),
      })

      replaceMember(result.user)
      setEditingId(null)
      setEditForm(null)
      setNotice('Usuário atualizado.')
    } catch (cause) {
      setError(requestErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const confirmReset = async (member: AuthUser) => {
    setError(null)
    setNotice(null)

    const password = generateTemporaryPassword()
    const parsed = updateUserSchema.safeParse({ password })

    if (!parsed.success) {
      setError(validationMessage(parsed.error))
      return
    }

    setBusy(true)

    try {
      const result = await apiRequest<{ user: AuthUser }>(`/v1/users/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify(parsed.data),
      })

      replaceMember(result.user)
      setResettingId(null)
      setRevealedPassword({ memberName: member.name, password })
      setNotice('Senha redefinida. As sessões anteriores foram encerradas.')
    } catch (cause) {
      setError(requestErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const changeStatus = async (member: AuthUser, status: 'active' | 'disabled') => {
    setError(null)
    setNotice(null)
    setBusy(true)

    try {
      const result = await apiRequest<{ user: AuthUser }>(`/v1/users/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      })

      replaceMember(result.user)
      setNotice(
        status === 'disabled'
          ? `${member.name} foi desativado e não conseguirá mais entrar.`
          : `${member.name} foi reativado.`,
      )
    } catch (cause) {
      setError(requestErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const toggleStatus = (member: AuthUser) => {
    const status = member.status === 'active' ? 'disabled' : 'active'
    const confirmed = window.confirm(
      status === 'disabled'
        ? `Desativar ${member.name}? As sessões serão encerradas e o usuário não poderá entrar.`
        : `Reativar ${member.name}? O usuário poderá entrar novamente.`,
    )

    if (!confirmed) {
      return
    }

    void changeStatus(member, status)
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-6 py-5">
        <div>
          <div className="flex items-center gap-2">
            <Users className="size-4 text-brand-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-ink">Equipe</h2>
          </div>
          <p className="mt-1 text-sm text-muted">
            {isAdmin
              ? 'Crie, edite, redefina senhas e gerencie o acesso de qualquer usuário da clínica.'
              : 'Adicione, desative e reative usuários SDR da clínica.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="neutral">{members.length} usuário(s)</Badge>
          {canManage ? (
            <Button
              size="sm"
              variant={showCreate ? 'ghost' : 'secondary'}
              onClick={() => {
                setShowCreate((current) => !current)
                setEditingId(null)
                setEditForm(null)
                setResettingId(null)
                setError(null)
                setNotice(null)
              }}
            >
              {showCreate ? <X className="size-4" /> : <Plus className="size-4" />}
              {showCreate ? 'Fechar' : 'Novo usuário'}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="space-y-5 p-6">
        {revealedPassword ? (
          <div className="rounded-2xl border border-success-500/30 bg-success-50 p-5" role="status">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-success-700">
                  Senha temporária de {revealedPassword.memberName}
                </p>
                <p className="mt-1 text-xs text-success-700">
                  Guarde e repasse agora. Esta senha não será exibida novamente.
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setRevealedPassword(null)}
                aria-label="Fechar senha temporária"
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <code className="rounded-xl border border-success-500/30 bg-surface px-3.5 py-2.5 font-mono text-sm font-semibold text-ink">
                {revealedPassword.password}
              </code>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void copyValue(revealedPassword.password)}
              >
                <Copy className="size-4" />
                Copiar
              </Button>
            </div>
          </div>
        ) : null}

        {showCreate && canManage ? (
          <form
            className="space-y-4 rounded-2xl border border-dashed border-line-strong p-5"
            onSubmit={(event) => {
              event.preventDefault()
              void createMember()
            }}
          >
            <div>
              <p className="text-sm font-semibold text-ink">Novo usuário</p>
              <p className="mt-1 text-xs text-muted">
                {isAdmin
                  ? 'Administradores podem criar usuários de qualquer perfil.'
                  : 'Gerentes podem criar apenas usuários SDR.'}
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <label htmlFor="new-user-name" className="block text-sm font-medium text-ink-soft">
                Nome
                <Input
                  id="new-user-name"
                  value={createForm.name}
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, name: event.target.value }))
                  }
                  disabled={busy}
                  minLength={2}
                  maxLength={120}
                  className="mt-1.5"
                  required
                />
              </label>
              <label htmlFor="new-user-email" className="block text-sm font-medium text-ink-soft">
                E-mail
                <Input
                  id="new-user-email"
                  type="email"
                  value={createForm.email}
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, email: event.target.value }))
                  }
                  disabled={busy}
                  maxLength={254}
                  className="mt-1.5"
                  required
                />
              </label>
              <label htmlFor="new-user-role" className="block text-sm font-medium text-ink-soft">
                Perfil
                <select
                  id="new-user-role"
                  value={createForm.role}
                  onChange={(event) =>
                    setCreateForm((current) => ({
                      ...current,
                      role: event.target.value as UserRole,
                    }))
                  }
                  disabled={busy || !isAdmin}
                  className={`${inputClasses} mt-1.5`}
                >
                  <RoleOptions roles={createRoles} />
                </select>
              </label>
              <label
                htmlFor="new-user-password"
                className="block text-sm font-medium text-ink-soft"
              >
                Senha inicial
                <div className="mt-1.5 flex gap-2">
                  <Input
                    id="new-user-password"
                    type="text"
                    value={createForm.password}
                    onChange={(event) =>
                      setCreateForm((current) => ({ ...current, password: event.target.value }))
                    }
                    disabled={busy}
                    minLength={10}
                    maxLength={128}
                    autoComplete="new-password"
                    required
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-11 shrink-0"
                    disabled={busy}
                    onClick={() =>
                      setCreateForm((current) => ({
                        ...current,
                        password: generateTemporaryPassword(),
                      }))
                    }
                  >
                    Gerar senha
                  </Button>
                </div>
                <span className="mt-1 block text-[11px] text-muted">
                  A senha temporária gerada tem 16 caracteres, com letras e números.
                </span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setShowCreate(false)
                  setCreateForm(EMPTY_CREATE_FORM)
                  setError(null)
                }}
              >
                Cancelar
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                Criar usuário
              </Button>
            </div>
          </form>
        ) : null}

        {editingMember && editForm ? (
          <form
            className="space-y-4 rounded-2xl border border-brand-200 bg-brand-50/40 p-5"
            onSubmit={(event) => {
              event.preventDefault()
              void saveEdit(editingMember)
            }}
          >
            <div>
              <p className="text-sm font-semibold text-ink">Editar {editingMember.name}</p>
              <p className="mt-1 text-xs text-muted">
                O e-mail é único dentro da clínica. Alterações são registradas na auditoria.
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <label htmlFor="edit-user-name" className="block text-sm font-medium text-ink-soft">
                Nome
                <Input
                  id="edit-user-name"
                  value={editForm.name}
                  onChange={(event) =>
                    setEditForm((current) =>
                      current ? { ...current, name: event.target.value } : current,
                    )
                  }
                  disabled={busy}
                  minLength={2}
                  maxLength={120}
                  className="mt-1.5"
                  required
                />
              </label>
              <label htmlFor="edit-user-email" className="block text-sm font-medium text-ink-soft">
                E-mail
                <Input
                  id="edit-user-email"
                  type="email"
                  value={editForm.email}
                  onChange={(event) =>
                    setEditForm((current) =>
                      current ? { ...current, email: event.target.value } : current,
                    )
                  }
                  disabled={busy}
                  maxLength={254}
                  className="mt-1.5"
                  required
                />
              </label>
              <label htmlFor="edit-user-role" className="block text-sm font-medium text-ink-soft">
                Perfil
                <select
                  id="edit-user-role"
                  value={editForm.role}
                  onChange={(event) =>
                    setEditForm((current) =>
                      current ? { ...current, role: event.target.value as UserRole } : current,
                    )
                  }
                  disabled={busy || !isAdmin || editingMember.id === currentUserId}
                  className={`${inputClasses} mt-1.5`}
                >
                  <RoleOptions roles={isAdmin ? USER_ROLES : MANAGER_CREATE_ROLES} />
                </select>
                {editingMember.id === currentUserId ? (
                  <span className="mt-1 block text-[11px] text-muted">
                    Você não pode alterar o próprio perfil.
                  </span>
                ) : null}
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setEditingId(null)
                  setEditForm(null)
                  setError(null)
                }}
              >
                Cancelar
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? <Loader2 className="size-4 animate-spin" /> : null}
                Salvar alterações
              </Button>
            </div>
          </form>
        ) : null}

        {resettingMember ? (
          <div className="space-y-4 rounded-2xl border border-sand-300 bg-sand-100 p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-sand-700">
                  Redefinir senha de {resettingMember.name}
                </p>
                <p className="mt-1 text-xs text-sand-700">
                  Ao confirmar, uma senha temporária forte será gerada, aplicada e exibida uma única
                  vez. As sessões atuais serão encerradas.
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setResettingId(null)}
                aria-label="Cancelar redefinição de senha"
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setResettingId(null)}
              >
                Cancelar
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => void confirmReset(resettingMember)}
              >
                {busy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <KeyRound className="size-4" />
                )}
                Confirmar redefinição
              </Button>
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="rounded-xl bg-danger-50 px-3.5 py-2.5 text-sm text-danger-700" role="alert">
            {error}
          </p>
        ) : null}

        {notice ? (
          <p className="flex items-start gap-2 rounded-xl bg-success-50 px-3.5 py-2.5 text-sm text-success-700">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {notice}
          </p>
        ) : null}

        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-surface-muted text-left text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="px-6 py-3 font-semibold">Usuário</th>
                <th className="px-6 py-3 font-semibold">Perfil</th>
                <th className="px-6 py-3 font-semibold">Status</th>
                <th className="px-6 py-3 font-semibold">Último acesso</th>
                {canManage ? <th className="px-6 py-3 text-right font-semibold">Ações</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {members.map((member) => (
                <tr key={member.id}>
                  <td className="px-6 py-4">
                    <div className="flex items-center gap-3">
                      <div className="flex size-9 items-center justify-center rounded-full bg-brand-50 text-xs font-bold text-brand-800">
                        {initials(member.name)}
                      </div>
                      <div className="min-w-0">
                        <p className="truncate font-medium text-ink">
                          {member.name}
                          {member.id === currentUserId ? (
                            <span className="ml-2 text-xs font-normal text-muted">(você)</span>
                          ) : null}
                        </p>
                        <p className="truncate text-xs text-muted">{member.email}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <Badge tone={canClient(member.role, 'users:manage') ? 'brand' : 'neutral'}>
                      {ROLE_LABELS[member.role]}
                    </Badge>
                  </td>
                  <td className="px-6 py-4">
                    <Badge tone={member.status === 'active' ? 'success' : 'danger'}>
                      {USER_STATUS_LABELS[member.status]}
                    </Badge>
                  </td>
                  <td className="px-6 py-4 text-muted">
                    {member.lastLoginAt ? formatDateTime(member.lastLoginAt) : 'Nunca acessou'}
                  </td>
                  {canManage ? (
                    <td className="px-6 py-4">
                      {isAdmin || canToggleMember(member) ? (
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {isAdmin ? (
                            <>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => startEdit(member)}
                              >
                                <Pencil className="size-4" />
                                Editar
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => {
                                  setShowCreate(false)
                                  setEditingId(null)
                                  setEditForm(null)
                                  setResettingId(member.id)
                                  setError(null)
                                  setNotice(null)
                                }}
                              >
                                <KeyRound className="size-4" />
                                Redefinir senha
                              </Button>
                            </>
                          ) : null}
                          {canToggleMember(member) && member.id !== currentUserId ? (
                            <Button
                              size="sm"
                              variant={member.status === 'active' ? 'ghost' : 'secondary'}
                              disabled={busy}
                              onClick={() => toggleStatus(member)}
                            >
                              {member.status === 'active' ? (
                                <UserX className="size-4" />
                              ) : (
                                <UserCheck className="size-4" />
                              )}
                              {member.status === 'active' ? 'Desativar' : 'Reativar'}
                            </Button>
                          ) : null}
                        </div>
                      ) : (
                        <span className="block text-right text-xs text-muted">—</span>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))}
              {members.length === 0 ? (
                <tr>
                  <td
                    colSpan={canManage ? 5 : 4}
                    className="px-6 py-10 text-center text-sm text-muted"
                  >
                    Nenhum usuário disponível para exibição.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </Card>
  )
}
