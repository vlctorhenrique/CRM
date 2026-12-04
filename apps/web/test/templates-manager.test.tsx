import type { MessageTemplateView, WhatsAppAccountView } from '@crm/shared'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TemplatesManager } from '@/components/templates/templates-manager'
import { apiRequest } from '@/lib/client-api'

const refreshMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/lib/client-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/client-api')>('@/lib/client-api')
  return { ...actual, apiRequest: vi.fn() }
})

const apiRequestMock = vi.mocked(apiRequest)

const account: WhatsAppAccountView = {
  id: '44444444-4444-4444-8444-444444444444',
  label: 'Meta principal',
  productLine: null,
  agency: null,
  phoneNumberId: '123456',
  wabaId: 'waba-1',
  displayPhoneNumber: '+55 11 99999-0000',
  status: 'connected',
  isActive: true,
  dailySendLimit: null,
  sentToday: 0,
  initialMessage: null,
  aiEnabled: false,
  mode: 'dry-run',
  credentialsConfigured: true,
  hasAccessToken: true,
  accessTokenLast4: '1234',
  updatedAt: '2026-12-01T12:00:00.000Z',
}

const template: MessageTemplateView = {
  id: '55555555-5555-4555-8555-555555555555',
  name: 'Boas-vindas',
  category: 'marketing',
  language: 'pt_BR',
  body: 'Olá {{nome}}, tudo bem?',
  variables: ['nome'],
  variableOrder: ['nome'],
  warnings: [],
  status: 'pending',
  metaTemplateId: 'meta-1',
  metaTemplateName: 'boas_vindas',
  metaLanguage: 'pt_BR',
  metaSyncedAt: null,
  rejectionReason: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  updatedAt: '2026-12-01T12:00:00.000Z',
}

beforeEach(() => {
  apiRequestMock.mockReset()
  refreshMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TemplatesManager', () => {
  it('esconde criação e sincronização para quem não gerencia templates', () => {
    render(<TemplatesManager templates={[template]} accounts={[account]} canManage={false} />)

    expect(screen.getByText('Boas-vindas')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Sincronizar com a Meta/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Novo template/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Editar/i })).toBeNull()
  })

  it('sincroniza com a Meta e mostra templates não vinculados', async () => {
    const user = userEvent.setup()
    apiRequestMock.mockResolvedValueOnce({
      synced: 1,
      unlinked: [
        {
          metaTemplateId: 'meta-2',
          name: 'promo_janeiro',
          language: 'pt_BR',
          status: 'APPROVED',
          category: 'MARKETING',
          rejectedReason: null,
        },
      ],
    })

    render(<TemplatesManager templates={[template]} accounts={[account]} canManage />)

    await user.click(screen.getByRole('button', { name: /Sincronizar com a Meta/i }))

    expect(apiRequestMock).toHaveBeenCalledWith('/v1/templates/sync', {
      method: 'POST',
      body: JSON.stringify({ whatsappAccountId: account.id }),
    })
    expect(await screen.findByText('promo_janeiro')).toBeTruthy()
    expect(screen.getByText(/1 template\(s\) sincronizado\(s\)/i)).toBeTruthy()
  })
})
