'use client'

import {
  WHATSAPP_CONNECTION_LABELS,
  WHATSAPP_MODE_LABELS,
  type WhatsAppAccountView,
} from '@crm/shared'
import { Loader2, MessageSquare, Plus, Save, ShieldAlert, Trash2 } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ApiClientError, apiRequest } from '@/lib/client-api'
import { connectionTone, modeTone } from '@/lib/presentation'
import { formatDateTime } from '@/lib/utils'

interface AccountFormState {
  label: string
  productLine: string
  agency: string
  phoneNumberId: string
  displayPhoneNumber: string
  initialMessage: string
  dailySendLimit: string
  accessToken: string
  aiEnabled: boolean
}

function formFromAccount(account: WhatsAppAccountView | null): AccountFormState {
  return {
    label: account?.label ?? '',
    productLine: account?.productLine ?? '',
    agency: account?.agency ?? '',
    phoneNumberId: account?.phoneNumberId ?? '',
    displayPhoneNumber: account?.displayPhoneNumber ?? '',
    initialMessage: account?.initialMessage ?? '',
    dailySendLimit: account?.dailySendLimit ? String(account.dailySendLimit) : '',
    accessToken: '',
    aiEnabled: account?.aiEnabled ?? false,
  }
}

function payloadFrom(form: AccountFormState, includeToken: boolean) {
  return {
    label: form.label,
    productLine: form.productLine.trim() ? form.productLine.trim() : null,
    agency: form.agency.trim() ? form.agency.trim() : null,
    phoneNumberId: form.phoneNumberId,
    displayPhoneNumber: form.displayPhoneNumber,
    initialMessage: form.initialMessage.trim() ? form.initialMessage.trim() : null,
    dailySendLimit: form.dailySendLimit.trim() ? Number(form.dailySendLimit) : null,
    aiEnabled: form.aiEnabled,
    ...(includeToken && form.accessToken.trim() ? { accessToken: form.accessToken.trim() } : {}),
  }
}

function AccountFields({
  form,
  onChange,
  disabled,
  idPrefix,
  requirePhoneId,
}: {
  form: AccountFormState
  onChange: (next: AccountFormState) => void
  disabled: boolean
  idPrefix: string
  requirePhoneId: boolean
}) {
  const update = <Key extends keyof AccountFormState>(key: Key, value: AccountFormState[Key]) =>
    onChange({ ...form, [key]: value })

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <label htmlFor={`${idPrefix}-label`} className="block text-sm font-medium text-ink-soft">
          Rótulo
          <Input
            id={`${idPrefix}-label`}
            value={form.label}
            onChange={(event) => update('label', event.target.value)}
            disabled={disabled}
            maxLength={80}
            placeholder="Ex.: Unidade Centro"
            className="mt-1.5"
            required
          />
        </label>
        <label htmlFor={`${idPrefix}-line`} className="block text-sm font-medium text-ink-soft">
          Linha de produto
          <Input
            id={`${idPrefix}-line`}
            value={form.productLine}
            onChange={(event) => update('productLine', event.target.value)}
            disabled={disabled}
            maxLength={80}
            placeholder="Ex.: Estética"
            className="mt-1.5"
          />
        </label>
        <label htmlFor={`${idPrefix}-agency`} className="block text-sm font-medium text-ink-soft">
          Unidade/agência
          <Input
            id={`${idPrefix}-agency`}
            value={form.agency}
            onChange={(event) => update('agency', event.target.value)}
            disabled={disabled}
            maxLength={80}
            placeholder="Ex.: Matriz"
            className="mt-1.5"
          />
        </label>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <label htmlFor={`${idPrefix}-phone-id`} className="block text-sm font-medium text-ink-soft">
          Phone number ID
          <Input
            id={`${idPrefix}-phone-id`}
            value={form.phoneNumberId}
            onChange={(event) => update('phoneNumberId', event.target.value)}
            disabled={disabled}
            maxLength={64}
            className="mt-1.5"
            required={requirePhoneId}
          />
        </label>
        <label htmlFor={`${idPrefix}-display`} className="block text-sm font-medium text-ink-soft">
          Número exibido
          <Input
            id={`${idPrefix}-display`}
            value={form.displayPhoneNumber}
            onChange={(event) => update('displayPhoneNumber', event.target.value)}
            disabled={disabled}
            maxLength={32}
            placeholder="+55 11 90000-0000"
            className="mt-1.5"
            required
          />
        </label>
        <label htmlFor={`${idPrefix}-limit`} className="block text-sm font-medium text-ink-soft">
          Limite diário
          <Input
            id={`${idPrefix}-limit`}
            type="number"
            min={1}
            max={10000}
            value={form.dailySendLimit}
            onChange={(event) => update('dailySendLimit', event.target.value)}
            disabled={disabled}
            placeholder="Sem limite"
            className="mt-1.5"
          />
          <span className="mt-1 block text-[11px] text-muted">
            Vazio significa sem limite. Recomendado definir um teto por número.
          </span>
        </label>
      </div>

      <label htmlFor={`${idPrefix}-message`} className="block text-sm font-medium text-ink-soft">
        Mensagem inicial automática
        <textarea
          id={`${idPrefix}-message`}
          value={form.initialMessage}
          onChange={(event) => update('initialMessage', event.target.value)}
          disabled={disabled}
          maxLength={1024}
          rows={3}
          placeholder="Deixe em branco para não enviar mensagem automática."
          className="mt-1.5 w-full resize-none rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-sm text-ink placeholder:text-muted/70 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-100 disabled:bg-surface-muted disabled:text-muted"
        />
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <label htmlFor={`${idPrefix}-token`} className="block text-sm font-medium text-ink-soft">
          Access token deste número
          <Input
            id={`${idPrefix}-token`}
            type="password"
            value={form.accessToken}
            onChange={(event) => update('accessToken', event.target.value)}
            disabled={disabled}
            maxLength={2048}
            placeholder="Deixe em branco para manter o token atual"
            className="mt-1.5"
            autoComplete="new-password"
          />
        </label>
        <label className="flex items-start gap-3 rounded-xl border border-line bg-surface-muted px-4 py-3">
          <input
            type="checkbox"
            checked={form.aiEnabled}
            onChange={(event) => update('aiEnabled', event.target.checked)}
            disabled={disabled}
            className="mt-0.5 size-4 accent-brand-600"
          />
          <span className="text-sm text-ink-soft">
            Habilitar IA assistiva nesta conta
            <span className="block text-xs text-muted">
              A IA continua em modo silencioso e nunca envia mensagens.
            </span>
          </span>
        </label>
      </div>
    </div>
  )
}

export function WhatsAppSettingsForm({
  accounts,
  canEdit,
}: {
  accounts: WhatsAppAccountView[]
  canEdit: boolean
}) {
  const router = useRouter()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<AccountFormState>(formFromAccount(null))
  const [createForm, setCreateForm] = useState<AccountFormState>(formFromAccount(null))
  const [showCreate, setShowCreate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const run = async (action: () => Promise<void>, successMessage: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      setNotice(successMessage)
      setEditingId(null)
      setShowCreate(false)
      router.refresh()
    } catch (requestError) {
      setError(
        requestError instanceof ApiClientError
          ? requestError.message
          : 'Não foi possível concluir a operação.',
      )
    } finally {
      setBusy(false)
    }
  }

  const saveAccount = (accountId: string) =>
    run(async () => {
      await apiRequest(`/v1/whatsapp/accounts/${accountId}`, {
        method: 'PATCH',
        body: JSON.stringify(payloadFrom(editForm, true)),
      })
    }, 'Número atualizado.')

  const createAccount = () =>
    run(async () => {
      await apiRequest('/v1/whatsapp/accounts', {
        method: 'POST',
        body: JSON.stringify(payloadFrom(createForm, true)),
      })
      setCreateForm(formFromAccount(null))
    }, 'Número cadastrado.')

  const deactivateAccount = (account: WhatsAppAccountView) =>
    run(async () => {
      await apiRequest(`/v1/whatsapp/accounts/${account.id}/deactivate`, { method: 'POST' })
    }, `Número ${account.label} desativado.`)

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-6 py-5">
        <div>
          <div className="flex items-center gap-2">
            <MessageSquare className="size-4 text-brand-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-ink">Números de WhatsApp</h2>
          </div>
          <p className="mt-1 text-sm text-muted">
            Cada número tem credenciais, limite e histórico próprios. O webhook identifica o número
            de destino automaticamente.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={accounts.some((account) => account.isActive) ? 'success' : 'danger'}>
            {accounts.filter((account) => account.isActive).length} ativo(s)
          </Badge>
          {accounts[0] ? (
            <Badge tone={modeTone(accounts[0].mode)}>
              {WHATSAPP_MODE_LABELS[accounts[0].mode]}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="space-y-5 p-6">
        {accounts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-sm text-muted">
            Nenhum número vinculado. Cadastre o primeiro número para habilitar o recebimento de
            leads.
          </p>
        ) : null}

        {accounts.map((account) => (
          <div key={account.id} className="rounded-2xl border border-line">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-ink">{account.label}</p>
                  <Badge tone={account.isActive ? 'success' : 'neutral'}>
                    {account.isActive ? 'Ativo' : 'Inativo'}
                  </Badge>
                  <Badge tone={connectionTone(account.status)}>
                    {WHATSAPP_CONNECTION_LABELS[account.status]}
                  </Badge>
                  <Badge tone={account.credentialsConfigured ? 'success' : 'neutral'}>
                    {account.hasAccessToken
                      ? `Token próprio ····${account.accessTokenLast4 ?? ''}`
                      : account.credentialsConfigured
                        ? 'Token global'
                        : 'Sem token'}
                  </Badge>
                  {account.dailySendLimit === null ? (
                    <Badge tone="sand">Sem limite diário</Badge>
                  ) : (
                    <Badge tone="neutral">
                      {account.sentToday}/{account.dailySendLimit} hoje
                    </Badge>
                  )}
                </div>
                <p className="mt-1 text-xs text-muted">
                  {account.displayPhoneNumber} · {account.productLine ?? 'Linha não informada'} ·{' '}
                  {account.agency ?? 'Unidade não informada'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canEdit && account.isActive ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setEditingId(account.id)
                      setEditForm(formFromAccount(account))
                      setError(null)
                      setNotice(null)
                    }}
                  >
                    Editar
                  </Button>
                ) : null}
                {canEdit && account.isActive ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Desativar o número ${account.label}?`)) {
                        void deactivateAccount(account)
                      }
                    }}
                  >
                    <Trash2 className="size-4" />
                    Desativar
                  </Button>
                ) : null}
              </div>
            </div>

            {editingId === account.id ? (
              <form
                className="space-y-4 px-5 py-4"
                onSubmit={(event) => {
                  event.preventDefault()
                  void saveAccount(account.id)
                }}
              >
                <AccountFields
                  form={editForm}
                  onChange={setEditForm}
                  disabled={busy}
                  idPrefix={`account-${account.id}`}
                  requirePhoneId
                />
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-[11px] text-muted">
                    Última atualização: {formatDateTime(account.updatedAt)}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setEditingId(null)}
                    >
                      Cancelar
                    </Button>
                    <Button type="submit" disabled={busy}>
                      {busy ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Save className="size-4" />
                      )}
                      Salvar
                    </Button>
                  </div>
                </div>
              </form>
            ) : null}

            {!account.isActive ? (
              <p className="px-5 py-3 text-xs text-muted">
                Número desativado: não recebe novos eventos nem envia mensagens. O histórico é
                preservado.
              </p>
            ) : null}
          </div>
        ))}

        {error ? (
          <p className="rounded-xl bg-danger-50 px-3.5 py-2.5 text-sm text-danger-700" role="alert">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="rounded-xl bg-success-50 px-3.5 py-2.5 text-sm text-success-700">
            {notice}
          </p>
        ) : null}

        {canEdit ? (
          showCreate ? (
            <form
              className="space-y-4 rounded-2xl border border-dashed border-line-strong p-5"
              onSubmit={(event) => {
                event.preventDefault()
                void createAccount()
              }}
            >
              <div>
                <p className="text-sm font-semibold text-ink">Novo número</p>
                <p className="mt-1 text-xs text-muted">
                  Cada phone number ID só pode pertencer a uma clínica.
                </p>
              </div>
              <AccountFields
                form={createForm}
                onChange={setCreateForm}
                disabled={busy}
                idPrefix="account-new"
                requirePhoneId
              />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setShowCreate(false)}
                >
                  Cancelar
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                  Cadastrar número
                </Button>
              </div>
            </form>
          ) : (
            <Button variant="secondary" onClick={() => setShowCreate(true)}>
              <Plus className="size-4" />
              Adicionar número
            </Button>
          )
        ) : (
          <p className="flex items-center gap-2 rounded-xl bg-sand-100 px-3.5 py-2.5 text-xs text-sand-700">
            <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
            Somente administradores podem alterar os números de WhatsApp.
          </p>
        )}

        <div className="rounded-xl border border-line bg-surface-muted p-4 text-xs leading-relaxed text-muted">
          Configure na Meta a URL pública{' '}
          <span className="font-mono">&lt;API&gt;/webhooks/whatsapp</span> e o token{' '}
          <span className="font-mono">WHATSAPP_VERIFY_TOKEN</span>. Tokens por número são cifrados
          com <span className="font-mono">WHATSAPP_CREDENTIALS_KEY</span>; sem essa chave, o envio
          usa o token global de ambiente quando existir.
        </div>
      </div>
    </Card>
  )
}
