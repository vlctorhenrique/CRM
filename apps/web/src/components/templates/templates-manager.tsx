'use client'

import {
  type MessageTemplateView,
  type MetaTemplateUnlinkedView,
  TEMPLATE_CATEGORIES,
  TEMPLATE_CATEGORY_LABELS,
  TEMPLATE_STATUS_LABELS,
  type TemplateCategory,
  type TemplateSyncResult,
  type WhatsAppAccountView,
} from '@crm/shared'
import { Pencil, Plus, RefreshCw, Save, X } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ApiClientError, apiRequest } from '@/lib/client-api'
import { cn, formatDateTime } from '@/lib/utils'

type EditableTemplate = {
  id: string
  name: string
  category: TemplateCategory
  language: string
  metaTemplateName: string
  metaLanguage: string
  body: string
  status: MessageTemplateView['status']
}

const statusTones: Record<
  MessageTemplateView['status'],
  'neutral' | 'sand' | 'success' | 'danger'
> = {
  draft: 'neutral',
  pending: 'sand',
  approved: 'success',
  rejected: 'danger',
  paused: 'neutral',
}

export function TemplatesManager({
  templates,
  accounts,
  canManage,
}: {
  templates: MessageTemplateView[]
  accounts: WhatsAppAccountView[]
  canManage: boolean
}) {
  const router = useRouter()
  const syncAccounts = accounts.filter((account) => account.wabaId)
  const [name, setName] = useState('')
  const [category, setCategory] = useState<TemplateCategory>('marketing')
  const [language, setLanguage] = useState('pt_BR')
  const [metaTemplateName, setMetaTemplateName] = useState('')
  const [metaLanguage, setMetaLanguage] = useState('pt_BR')
  const [body, setBody] = useState('')
  const [syncAccountId, setSyncAccountId] = useState(syncAccounts[0]?.id ?? '')
  const [editing, setEditing] = useState<EditableTemplate | null>(null)
  const [unlinked, setUnlinked] = useState<MetaTemplateUnlinkedView[]>([])
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setFeedback(null)

    try {
      await action()
      router.refresh()
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : 'Não foi possível concluir.')
    } finally {
      setBusy(false)
    }
  }

  const sync = () =>
    run(async () => {
      if (!syncAccountId) {
        throw new ApiClientError(
          'Selecione uma conta com WABA ID para sincronizar.',
          'WABA_REQUIRED',
          422,
        )
      }

      const result = await apiRequest<TemplateSyncResult>('/v1/templates/sync', {
        method: 'POST',
        body: JSON.stringify({ whatsappAccountId: syncAccountId }),
      })
      setUnlinked(result.unlinked)
      setFeedback(`${result.synced} template(s) sincronizado(s).`)
    })

  const create = () =>
    run(async () => {
      if (!name.trim() || !body.trim()) {
        throw new ApiClientError('Informe nome e conteúdo.', 'MISSING_FIELDS', 422)
      }

      await apiRequest('/v1/templates', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          category,
          language: language.trim(),
          metaTemplateName: metaTemplateName.trim() || null,
          metaLanguage: metaLanguage.trim() || language.trim(),
          body: body.trim(),
        }),
      })
      setName('')
      setMetaTemplateName('')
      setBody('')
      setFeedback('Template criado como rascunho.')
    })

  const save = () =>
    run(async () => {
      if (!editing) {
        return
      }

      if (!editing.name.trim() || !editing.body.trim()) {
        throw new ApiClientError('Informe nome e conteúdo.', 'MISSING_FIELDS', 422)
      }

      const payload: Record<string, unknown> = {
        name: editing.name.trim(),
        category: editing.category,
        language: editing.language.trim(),
        metaTemplateName: editing.metaTemplateName.trim() || null,
        metaLanguage: editing.metaLanguage.trim() || editing.language.trim(),
      }

      if (editing.status !== 'approved') {
        payload.body = editing.body.trim()
      }

      await apiRequest(`/v1/templates/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      })
      setEditing(null)
      setFeedback('Template atualizado.')
    })

  const startEditing = (template: MessageTemplateView) => {
    setEditing({
      id: template.id,
      name: template.name,
      category: template.category,
      language: template.language,
      metaTemplateName: template.metaTemplateName ?? '',
      metaLanguage: template.metaLanguage,
      body: template.body,
      status: template.status,
    })
    setError(null)
    setFeedback(null)
  }

  return (
    <div className="space-y-6">
      {canManage ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Novo template</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block space-y-1.5" htmlFor="template-name">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Nome interno
                  </span>
                  <Input
                    id="template-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="block space-y-1.5" htmlFor="template-meta-name">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Nome na Meta
                  </span>
                  <Input
                    id="template-meta-name"
                    value={metaTemplateName}
                    placeholder="boas_vindas"
                    onChange={(event) => setMetaTemplateName(event.target.value)}
                  />
                </label>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <label className="block space-y-1.5">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Categoria
                  </span>
                  <select
                    value={category}
                    onChange={(event) => setCategory(event.target.value as TemplateCategory)}
                    className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 text-sm text-ink"
                  >
                    {TEMPLATE_CATEGORIES.map((item) => (
                      <option key={item} value={item}>
                        {TEMPLATE_CATEGORY_LABELS[item]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1.5" htmlFor="template-language">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Idioma
                  </span>
                  <Input
                    id="template-language"
                    value={language}
                    onChange={(event) => setLanguage(event.target.value)}
                  />
                </label>
                <label className="block space-y-1.5" htmlFor="template-meta-language">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Idioma Meta
                  </span>
                  <Input
                    id="template-meta-language"
                    value={metaLanguage}
                    onChange={(event) => setMetaLanguage(event.target.value)}
                  />
                </label>
              </div>

              <label className="block space-y-1.5" htmlFor="template-body">
                <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Corpo
                </span>
                <textarea
                  id="template-body"
                  value={body}
                  rows={5}
                  onChange={(event) => setBody(event.target.value)}
                  placeholder="Olá {{nome}}, tudo bem?"
                  className="w-full rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-sm text-ink"
                />
              </label>
              <p className="text-xs text-muted">
                Variáveis disponíveis: {'{{nome}}'}, {'{{procedimento}}'}, {'{{clinica}}'}.
              </p>
              <Button onClick={create} disabled={busy}>
                <Plus className="size-4" aria-hidden="true" />
                Criar template
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Sincronização com a Meta</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted">
                Sincronize o status dos templates vinculados por nome e idioma. Templates sem
                vínculo local aparecem abaixo e não são criados automaticamente.
              </p>

              {syncAccounts.length > 0 ? (
                <label className="block space-y-1.5">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Conta de WhatsApp
                  </span>
                  <select
                    value={syncAccountId}
                    onChange={(event) => setSyncAccountId(event.target.value)}
                    className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 text-sm text-ink"
                  >
                    {syncAccounts.map((account) => (
                      <option key={account.id} value={account.id}>
                        {account.label} · {account.wabaId}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="rounded-xl border border-line bg-surface-muted px-4 py-3 text-sm text-muted">
                  Configure uma conta com WABA ID antes de sincronizar.
                </p>
              )}

              <Button
                variant="secondary"
                onClick={sync}
                disabled={busy || syncAccounts.length === 0}
              >
                <RefreshCw className={cn('size-4', busy && 'animate-spin')} aria-hidden="true" />
                Sincronizar com a Meta
              </Button>

              {unlinked.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Templates sem vínculo local
                  </p>
                  <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
                    {unlinked.map((item) => (
                      <li key={`${item.name}:${item.language}`} className="px-4 py-3">
                        <p className="text-sm font-semibold text-ink">{item.name}</p>
                        <p className="mt-1 text-xs text-muted">
                          {item.language} · {item.status} · {item.category}
                        </p>
                        {item.rejectedReason ? (
                          <p className="mt-1 text-xs text-danger-700">{item.rejectedReason}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-danger-700">
          {error}
        </p>
      ) : null}
      {feedback ? <p className="text-sm text-success-700">{feedback}</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Biblioteca de templates</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {templates.length === 0 ? (
            <p className="rounded-xl border border-line bg-surface-muted px-4 py-6 text-sm text-muted">
              Nenhum template cadastrado.
            </p>
          ) : (
            templates.map((template) => (
              <div key={template.id} className="rounded-xl border border-line bg-surface p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-ink">{template.name}</p>
                    <p className="mt-1 text-xs text-muted">
                      Meta: {template.metaTemplateName ?? 'não vinculado'} · {template.metaLanguage}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={statusTones[template.status]}>
                      {TEMPLATE_STATUS_LABELS[template.status]}
                    </Badge>
                    <Badge tone="neutral">{TEMPLATE_CATEGORY_LABELS[template.category]}</Badge>
                    {canManage && !editing ? (
                      <Button variant="ghost" size="sm" onClick={() => startEditing(template)}>
                        <Pencil className="size-3.5" aria-hidden="true" />
                        Editar
                      </Button>
                    ) : null}
                  </div>
                </div>

                <p className="mt-3 whitespace-pre-wrap text-sm text-ink-soft">{template.body}</p>

                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
                  <span>Variáveis: {template.variableOrder.join(', ') || 'nenhuma'}</span>
                  <span>
                    Sincronizado:{' '}
                    {template.metaSyncedAt ? formatDateTime(template.metaSyncedAt) : 'nunca'}
                  </span>
                </div>

                {template.warnings.length > 0 ? (
                  <ul className="mt-3 space-y-1">
                    {template.warnings.map((warning) => (
                      <li key={warning} className="text-xs text-sand-700">
                        {warning}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {template.rejectionReason ? (
                  <p className="mt-3 text-xs text-danger-700">
                    Motivo da rejeição: {template.rejectionReason}
                  </p>
                ) : null}

                {editing?.id === template.id ? (
                  <div className="mt-4 space-y-3 rounded-xl border border-line-strong bg-surface-muted p-4">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="block space-y-1.5" htmlFor="edit-template-name">
                        <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                          Nome interno
                        </span>
                        <Input
                          id="edit-template-name"
                          value={editing.name}
                          onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                        />
                      </label>
                      <label className="block space-y-1.5" htmlFor="edit-template-meta-name">
                        <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                          Nome na Meta
                        </span>
                        <Input
                          id="edit-template-meta-name"
                          value={editing.metaTemplateName}
                          onChange={(event) =>
                            setEditing({ ...editing, metaTemplateName: event.target.value })
                          }
                        />
                      </label>
                    </div>

                    <label className="block space-y-1.5" htmlFor="edit-template-body">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                        Corpo
                      </span>
                      <textarea
                        id="edit-template-body"
                        value={editing.body}
                        rows={4}
                        disabled={editing.status === 'approved'}
                        onChange={(event) => setEditing({ ...editing, body: event.target.value })}
                        className="w-full rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-sm text-ink disabled:opacity-60"
                      />
                    </label>
                    {editing.status === 'approved' ? (
                      <p className="text-xs text-muted">
                        O corpo de um template aprovado é somente leitura.
                      </p>
                    ) : null}

                    <div className="flex flex-wrap gap-2">
                      <Button onClick={save} disabled={busy}>
                        <Save className="size-4" aria-hidden="true" />
                        Salvar
                      </Button>
                      <Button variant="ghost" onClick={() => setEditing(null)} disabled={busy}>
                        <X className="size-4" aria-hidden="true" />
                        Cancelar
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  )
}
