import { LEAD_SOURCE_LABELS, LEAD_STATUS_LABELS } from '@crm/shared'
import { ArrowLeft, CheckCircle2, Phone, ShieldAlert } from 'lucide-react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { LeadWorkspace } from '@/components/leads/lead-workspace'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { getAiInsights, getLeadDetails, getSession, getTeamMembers } from '@/lib/api'
import { leadStatusTone } from '@/lib/presentation'
import { formatDateTime } from '@/lib/utils'

const AI_CLASSIFICATION_LABELS: Record<string, string> = {
  qualification: 'Qualificação',
  scheduling: 'Agendamento',
  clinical_question: 'Dúvida clínica',
  pricing_question: 'Dúvida de preço',
  out_of_scope: 'Fora de escopo',
  other: 'Outro',
}

export default async function LeadDetailPage({ params }: { params: Promise<{ leadId: string }> }) {
  const { leadId } = await params
  const [session, detail, team, insights] = await Promise.all([
    getSession(),
    getLeadDetails(leadId),
    getTeamMembers(),
    getAiInsights(leadId),
  ])

  if (!session) return null
  if (!detail) notFound()

  const { lead, conversation, conversations, messages, whatsapp } = detail
  const canAssign = session.user.role === 'admin' || session.user.role === 'manager'

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/leads"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-brand-700"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Voltar para leads
        </Link>

        <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={leadStatusTone(lead.status)}>{LEAD_STATUS_LABELS[lead.status]}</Badge>
              <span className="text-xs text-muted">{LEAD_SOURCE_LABELS[lead.source]}</span>
              {lead.firstWhatsappAccountLabel ? (
                <Badge tone="sand">
                  Origem: {lead.firstWhatsappAccountLabel}
                  {lead.firstWhatsappAccountDisplayPhone
                    ? ` · ${lead.firstWhatsappAccountDisplayPhone}`
                    : ''}
                </Badge>
              ) : null}
              {lead.unreadCount > 0 ? <Badge tone="brand">{lead.unreadCount} nova(s)</Badge> : null}
            </div>
            <h1 className="mt-2 font-display text-2xl font-semibold text-ink sm:text-3xl">
              {lead.name ?? 'Lead sem nome'}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
              <span className="inline-flex items-center gap-1.5">
                <Phone className="size-3.5" aria-hidden="true" />
                {lead.phone}
              </span>
              <span>{lead.ownerName ? `Responsável: ${lead.ownerName}` : 'Sem responsável'}</span>
              {lead.interestProcedure ? <span>Interesse: {lead.interestProcedure}</span> : null}
            </div>
          </div>

          {conversation ? (
            <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-3.5 py-2.5 text-xs text-muted">
              <CheckCircle2 className="size-4 text-brand-600" aria-hidden="true" />
              {messages.length} mensagem(ns) no histórico
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-line-strong bg-surface-muted px-3.5 py-2.5 text-xs text-muted">
              Sem conversa no WhatsApp
            </div>
          )}
        </div>
      </div>

      {conversations.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Conversas por número</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            {conversations.map((item) => (
              <div key={item.id} className="rounded-xl border border-line bg-surface-muted p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="neutral">{item.whatsappAccountLabel ?? 'Número removido'}</Badge>
                  <span className="text-xs text-muted">
                    {item.whatsappAccountDisplayPhone ?? item.phone}
                  </span>
                  {item.id === conversation?.id ? <Badge tone="brand">Mais recente</Badge> : null}
                  {item.unreadCount > 0 ? (
                    <Badge tone="brand">{item.unreadCount} nova(s)</Badge>
                  ) : null}
                </div>
                <p className="mt-2 truncate text-sm text-ink-soft">
                  {item.lastMessagePreview ?? 'Sem mensagens'}
                </p>
                <p className="mt-1 text-xs text-muted">
                  {item.lastMessageAt ? formatDateTime(item.lastMessageAt) : 'Sem data'}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {lead.optOutAt ? (
        <div className="flex items-start gap-3 rounded-2xl border border-danger-500/20 bg-danger-50 px-4 py-3 text-sm text-danger-700">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <p className="font-semibold">Contato em opt-out</p>
            <p className="mt-0.5 text-xs leading-relaxed">
              Solicitado em {new Date(lead.optOutAt).toLocaleString('pt-BR')}. Novos envios estão
              bloqueados até que haja uma nova autorização registrada.
            </p>
          </div>
        </div>
      ) : null}

      {insights.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Insights de IA</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {insights.map((insight) => (
              <div key={insight.id} className="rounded-xl border border-line bg-surface-muted p-4">
                <div className="flex items-center justify-between gap-3">
                  <Badge tone={insight.status === 'completed' ? 'success' : 'sand'}>
                    {insight.status}
                  </Badge>
                  <span className="text-xs text-muted">
                    {insight.confidence !== null ? `${insight.confidence}%` : '—'}
                    {insight.model ? ` · ${insight.model}` : ''}
                  </span>
                </div>
                {insight.result ? (
                  <>
                    <p className="mt-2 text-sm text-ink-soft">
                      {String(insight.result.summary ?? 'Resumo indisponível')}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {typeof insight.result.classification === 'string' ? (
                        <Badge tone="neutral">
                          {AI_CLASSIFICATION_LABELS[insight.result.classification] ??
                            insight.result.classification}
                        </Badge>
                      ) : null}
                      {insight.result.requiresSdr === true ? (
                        <Badge tone="sand">Requer SDR</Badge>
                      ) : null}
                      {insight.result.silent === true ? (
                        <Badge tone="brand">Modo silencioso</Badge>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <LeadWorkspace
        lead={lead}
        conversation={conversation}
        messages={messages}
        whatsapp={whatsapp}
        team={canAssign ? team : []}
        canAssign={canAssign}
      />
    </div>
  )
}
