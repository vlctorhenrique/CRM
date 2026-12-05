'use client'

import { renderConsentPromptText, type TenantSummary, updateTenantSchema } from '@crm/shared'
import { Loader2, MessageSquare, Save, ShieldCheck } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ApiClientError, apiRequest } from '@/lib/client-api'

interface ConsentFormState {
  promptText: string
  yesLabel: string
  noLabel: string
  textVersion: string
  enabled: boolean
  confirmationEnabled: boolean
}

function formFromTenant(tenant: TenantSummary): ConsentFormState {
  return {
    promptText: tenant.consentPromptText,
    yesLabel: tenant.consentYesLabel,
    noLabel: tenant.consentNoLabel,
    textVersion: tenant.consentTextVersion,
    enabled: tenant.consentFlowEnabled,
    confirmationEnabled: tenant.consentConfirmationEnabled,
  }
}

function requestErrorMessage(cause: unknown): string {
  return cause instanceof ApiClientError
    ? cause.message
    : 'Não foi possível concluir a operação. Tente novamente.'
}

function validationMessage(error: { issues: Array<{ message: string }> }): string {
  return error.issues[0]?.message ?? 'Confira os dados informados.'
}

export function ConsentSettingsForm({ tenant }: { tenant: TenantSummary }) {
  const router = useRouter()
  const [form, setForm] = useState<ConsentFormState>(() => formFromTenant(tenant))
  const [saved, setSaved] = useState(() => ({
    promptText: tenant.consentPromptText,
    textVersion: tenant.consentTextVersion,
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const update = <Key extends keyof ConsentFormState>(key: Key, value: ConsentFormState[Key]) => {
    setForm((current) => ({ ...current, [key]: value }))
    setError(null)
    setNotice(null)
  }

  const textChanged = form.promptText.trim() !== saved.promptText
  const versionChanged = form.textVersion.trim() !== saved.textVersion
  const needsNewVersion = textChanged && !versionChanged
  const preview = renderConsentPromptText(form.promptText, tenant.name)

  const save = async () => {
    setError(null)
    setNotice(null)

    if (needsNewVersion) {
      setError('Informe uma nova versão ao alterar o texto do convite.')
      return
    }

    const parsed = updateTenantSchema.safeParse({
      consentPromptText: form.promptText,
      consentYesLabel: form.yesLabel,
      consentNoLabel: form.noLabel,
      consentTextVersion: form.textVersion,
      consentFlowEnabled: form.enabled,
      consentConfirmationEnabled: form.confirmationEnabled,
    })

    if (!parsed.success) {
      setError(validationMessage(parsed.error))
      return
    }

    setBusy(true)

    try {
      const result = await apiRequest<{ tenant: TenantSummary }>('/v1/tenants/current', {
        method: 'PATCH',
        body: JSON.stringify(parsed.data),
      })

      setForm(formFromTenant(result.tenant))
      setSaved({
        promptText: result.tenant.consentPromptText,
        textVersion: result.tenant.consentTextVersion,
      })
      setNotice('Configurações de consentimento atualizadas.')
      router.refresh()
    } catch (cause) {
      setError(requestErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-6 py-5">
        <div>
          <div className="flex items-center gap-2">
            <MessageSquare className="size-4 text-brand-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-ink">Consentimento por WhatsApp</h2>
          </div>
          <p className="mt-1 max-w-2xl text-sm text-muted">
            O convite é enviado uma única vez, logo após a mensagem inicial, para leads sem
            consentimento registrado.
          </p>
        </div>
        <Badge tone={form.enabled ? 'success' : 'neutral'}>
          {form.enabled ? 'Fluxo ativo' : 'Fluxo desativado'}
        </Badge>
      </div>

      <div className="grid gap-6 px-6 py-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-5">
          <label className="flex items-start gap-3 rounded-xl border border-line bg-surface-muted px-4 py-3.5">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => update('enabled', event.target.checked)}
              disabled={busy}
              className="mt-0.5 size-4 rounded border-line-strong text-brand-600"
            />
            <span>
              <span className="block text-sm font-semibold text-ink">
                Ativar convite de consentimento
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted">
                Quando ativo, novos leads recebem a mensagem inicial e, em seguida, o convite com
                dois botões.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 rounded-xl border border-line bg-surface-muted px-4 py-3.5">
            <input
              type="checkbox"
              checked={form.confirmationEnabled}
              onChange={(event) => update('confirmationEnabled', event.target.checked)}
              disabled={busy}
              className="mt-0.5 size-4 rounded border-line-strong text-brand-600"
            />
            <span>
              <span className="block text-sm font-semibold text-ink">
                Enviar confirmação ao lead
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted">
                Após aceitar ou recusar, o lead recebe uma mensagem curta de confirmação com texto
                padrão.
              </span>
            </span>
          </label>

          <label htmlFor="consent-prompt-text" className="block text-sm font-medium text-ink-soft">
            Texto do convite
            <textarea
              id="consent-prompt-text"
              value={form.promptText}
              onChange={(event) => update('promptText', event.target.value)}
              disabled={busy}
              maxLength={1024}
              rows={5}
              className="mt-1.5 w-full resize-y rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-sm text-ink placeholder:text-muted/70 transition-colors focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-100"
            />
            <span className="mt-1 block text-xs text-muted">
              {form.promptText.length}/1024 caracteres. Use {'{{clinica}}'} para inserir o nome da
              clínica.
            </span>
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label htmlFor="consent-yes-label" className="block text-sm font-medium text-ink-soft">
              Rótulo do botão de aceite
              <Input
                id="consent-yes-label"
                value={form.yesLabel}
                onChange={(event) => update('yesLabel', event.target.value)}
                disabled={busy}
                maxLength={20}
                className="mt-1.5"
              />
              <span className="mt-1 block text-xs text-muted">{form.yesLabel.length}/20</span>
            </label>
            <label htmlFor="consent-no-label" className="block text-sm font-medium text-ink-soft">
              Rótulo do botão de recusa
              <Input
                id="consent-no-label"
                value={form.noLabel}
                onChange={(event) => update('noLabel', event.target.value)}
                disabled={busy}
                maxLength={20}
                className="mt-1.5"
              />
              <span className="mt-1 block text-xs text-muted">{form.noLabel.length}/20</span>
            </label>
          </div>

          <label htmlFor="consent-text-version" className="block text-sm font-medium text-ink-soft">
            Versão do texto
            <Input
              id="consent-text-version"
              value={form.textVersion}
              onChange={(event) => update('textVersion', event.target.value)}
              disabled={busy}
              maxLength={80}
              className="mt-1.5"
            />
            <span className="mt-1 block text-xs text-muted">
              Ao alterar o texto, informe uma nova versão para manter o histórico LGPD.
            </span>
          </label>

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-muted px-4 py-3 text-xs text-ink-soft">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            Texto deve ser validado pela clínica (LGPD)
          </div>

          {error ? <p className="text-sm font-medium text-danger-500">{error}</p> : null}
          {notice ? <p className="text-sm font-medium text-success-700">{notice}</p> : null}

          <Button onClick={save} disabled={busy || needsNewVersion}>
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="size-4" aria-hidden="true" />
            )}
            Salvar consentimento
          </Button>
        </div>

        <div className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-muted">
            Pré-visualização
          </p>
          <div className="rounded-2xl bg-[#e5ddd5] p-4">
            <div className="ml-auto max-w-[300px] rounded-xl rounded-tr-sm bg-[#dcf8c6] px-3.5 py-3 shadow-sm">
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">
                {preview || 'Digite o texto do convite.'}
              </p>
              <div className="mt-3 space-y-1.5">
                <div className="rounded-lg border border-[#c8e6b9] bg-white/80 px-3 py-2 text-center text-sm font-medium text-[#0a7c5c]">
                  {form.yesLabel || 'Sim'}
                </div>
                <div className="rounded-lg border border-[#c8e6b9] bg-white/80 px-3 py-2 text-center text-sm font-medium text-[#0a7c5c]">
                  {form.noLabel || 'Não'}
                </div>
              </div>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-muted">
            A pré-visualização usa o nome atual da clínica no lugar de {'{{clinica}}'}. Os botões
            são enviados como respostas interativas do WhatsApp.
          </p>
        </div>
      </div>
    </Card>
  )
}
