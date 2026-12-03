import type { AuthUser } from '@crm/shared'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamManager } from '@/components/settings/team-manager'
import { ApiClientError, apiRequest } from '@/lib/client-api'

vi.mock('@/lib/client-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/client-api')>('@/lib/client-api')
  return { ...actual, apiRequest: vi.fn() }
})

const apiRequestMock = vi.mocked(apiRequest)

const admin: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Admin Demo',
  email: 'admin@clinica.demo',
  role: 'admin',
  status: 'active',
  lastLoginAt: '2026-12-01T12:00:00.000Z',
  createdAt: '2026-01-01T12:00:00.000Z',
}

const manager: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Gerente Demo',
  email: 'gerente@clinica.demo',
  role: 'manager',
  status: 'active',
  lastLoginAt: null,
  createdAt: '2026-01-01T12:00:00.000Z',
}

const sdr: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'SDR Demo',
  email: 'sdr@clinica.demo',
  role: 'sdr',
  status: 'active',
  lastLoginAt: null,
  createdAt: '2026-01-01T12:00:00.000Z',
}

beforeEach(() => {
  apiRequestMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TeamManager', () => {
  it('permite o gerente adicionar e desativar apenas usuários SDR', () => {
    render(
      <TeamManager
        members={[admin, manager, sdr]}
        currentUserId={manager.id}
        currentUserRole="manager"
      />,
    )

    expect(screen.getByText('Admin Demo')).toBeTruthy()
    expect(screen.getByText('Gerente Demo')).toBeTruthy()
    expect(screen.getByText('SDR Demo')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Novo usuário/i })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Editar/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Redefinir senha/i })).toBeNull()
    expect(screen.getAllByRole('button', { name: /Desativar/i })).toHaveLength(1)
  })

  it('permite o admin gerenciar qualquer perfil', () => {
    render(
      <TeamManager
        members={[admin, manager, sdr]}
        currentUserId={admin.id}
        currentUserRole="admin"
      />,
    )

    expect(screen.getByRole('button', { name: /Novo usuário/i })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /Editar/i })).toHaveLength(3)
    expect(screen.getAllByRole('button', { name: /Redefinir senha/i })).toHaveLength(3)
    expect(screen.getAllByRole('button', { name: /Desativar/i })).toHaveLength(2)
  })

  it('gerente cria apenas usuários SDR', async () => {
    const user = userEvent.setup()
    render(<TeamManager members={[]} currentUserId={manager.id} currentUserRole="manager" />)

    await user.click(screen.getByRole('button', { name: /Novo usuário/i }))

    const roleSelect = screen.getByLabelText('Perfil') as HTMLSelectElement
    expect(roleSelect.disabled).toBe(true)
    expect(Array.from(roleSelect.options, (option) => option.value)).toEqual(['sdr'])
  })

  it('valida o formulário antes de criar o usuário', async () => {
    const user = userEvent.setup()
    render(<TeamManager members={[]} currentUserId={admin.id} currentUserRole="admin" />)

    await user.click(screen.getByRole('button', { name: /Novo usuário/i }))
    await user.type(screen.getByLabelText('Nome'), '  ')
    await user.type(screen.getByLabelText('E-mail'), 'sdr@clinica.demo')
    await user.type(screen.getByLabelText(/Senha inicial/), 'SenhaForte123')
    await user.click(screen.getByRole('button', { name: /Criar usuário/i }))

    expect(await screen.findByText('Informe o nome')).toBeTruthy()
    expect(apiRequestMock).not.toHaveBeenCalled()
  })

  it('exibe a mensagem da API quando o e-mail já está em uso', async () => {
    const user = userEvent.setup()
    render(<TeamManager members={[]} currentUserId={admin.id} currentUserRole="admin" />)

    await user.click(screen.getByRole('button', { name: /Novo usuário/i }))
    await user.type(screen.getByLabelText('Nome'), 'Nova SDR')
    await user.type(screen.getByLabelText('E-mail'), 'sdr@clinica.demo')
    await user.type(screen.getByLabelText(/Senha inicial/), 'SenhaForte123')
    apiRequestMock.mockRejectedValueOnce(
      new ApiClientError(
        'Já existe um usuário com este e-mail nesta clínica.',
        'EMAIL_IN_USE',
        409,
      ),
    )

    await user.click(screen.getByRole('button', { name: /Criar usuário/i }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Já existe um usuário com este e-mail nesta clínica.')
  })

  it('gera senha forte e exibe a senha temporária uma única vez após criar', async () => {
    const user = userEvent.setup()
    render(<TeamManager members={[]} currentUserId={admin.id} currentUserRole="admin" />)

    await user.click(screen.getByRole('button', { name: /Novo usuário/i }))
    await user.type(screen.getByLabelText('Nome'), 'Nova SDR')
    await user.type(screen.getByLabelText('E-mail'), 'nova.sdr@clinica.demo')
    await user.selectOptions(screen.getByLabelText('Perfil'), 'sdr')
    await user.click(screen.getByRole('button', { name: 'Gerar senha' }))

    const passwordInput = screen.getByLabelText(/Senha inicial/) as HTMLInputElement
    expect(passwordInput.value).toMatch(/[A-Za-z]/)
    expect(passwordInput.value).toMatch(/\d/)
    expect(passwordInput.value.length).toBeGreaterThanOrEqual(12)
    const temporaryPassword = passwordInput.value

    const createdUser: AuthUser = {
      ...manager,
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Nova SDR',
      email: 'nova.sdr@clinica.demo',
      role: 'sdr',
      lastLoginAt: null,
    }
    apiRequestMock.mockResolvedValueOnce({ user: createdUser })

    await user.click(screen.getByRole('button', { name: /Criar usuário/i }))

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledTimes(1)
    })
    const [path, init] = apiRequestMock.mock.calls[0] ?? []
    expect(path).toBe('/v1/users')
    expect(init).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(init?.body))).toMatchObject({
      name: 'Nova SDR',
      email: 'nova.sdr@clinica.demo',
      role: 'sdr',
      password: temporaryPassword,
    })

    expect(await screen.findByText('Senha temporária de Nova SDR')).toBeTruthy()
    expect(screen.getByText(temporaryPassword)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Fechar senha temporária' }))
    expect(screen.queryByText(temporaryPassword)).toBeNull()
  })

  it('redefine a senha com confirmação e exibe a nova senha temporária', async () => {
    const user = userEvent.setup()
    render(<TeamManager members={[manager]} currentUserId={admin.id} currentUserRole="admin" />)

    await user.click(screen.getByRole('button', { name: /Redefinir senha/i }))
    expect(screen.getByText('Redefinir senha de Gerente Demo')).toBeTruthy()

    apiRequestMock.mockResolvedValueOnce({ user: manager })
    await user.click(screen.getByRole('button', { name: /Confirmar redefinição/i }))

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledTimes(1)
    })
    const [path, init] = apiRequestMock.mock.calls[0] ?? []
    expect(path).toBe(`/v1/users/${manager.id}`)
    expect(init).toMatchObject({ method: 'PATCH' })
    const body = JSON.parse(String(init?.body))
    expect(body.password).toMatch(/[A-Za-z]/)
    expect(body.password).toMatch(/\d/)
    expect(body.password.length).toBeGreaterThanOrEqual(12)

    expect(await screen.findByText('Senha temporária de Gerente Demo')).toBeTruthy()
    expect(screen.getByText(body.password)).toBeTruthy()
  })

  it('desativa o usuário após confirmação', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TeamManager members={[manager]} currentUserId={admin.id} currentUserRole="admin" />)

    apiRequestMock.mockResolvedValueOnce({ user: { ...manager, status: 'disabled' } })
    await user.click(screen.getByRole('button', { name: /Desativar/i }))

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledTimes(1)
    })
    const [path, init] = apiRequestMock.mock.calls[0] ?? []
    expect(path).toBe(`/v1/users/${manager.id}`)
    expect(JSON.parse(String(init?.body))).toEqual({ status: 'disabled' })
    expect(await screen.findByText('Desativado')).toBeTruthy()
  })
})
