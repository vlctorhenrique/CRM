import 'server-only'
import type {
  AiInsightView,
  AppointmentListResponse,
  AuthUser,
  CadenceEligibleLeadsResponse,
  CadenceEnrollmentView,
  CadenceListResponse,
  ConversationListResponse,
  DashboardSummary,
  HealthResponse,
  LeadDetailResponse,
  LeadListResponse,
  LeadStatus,
  MeResponse,
  MessageTemplateView,
  NotificationListResponse,
  PilotReport,
  ReportsSummary,
  WhatsAppAccountView,
} from '@crm/shared'
import { cookies } from 'next/headers'
import { cache } from 'react'

export const API_INTERNAL_URL = process.env.API_INTERNAL_URL ?? 'http://localhost:3333'

export const getSession = cache(async (): Promise<MeResponse | null> => {
  try {
    const cookieStore = await cookies()
    const response = await fetch(`${API_INTERNAL_URL}/v1/auth/me`, {
      headers: { cookie: cookieStore.toString() },
      cache: 'no-store',
    })

    if (!response.ok) {
      return null
    }

    return (await response.json()) as MeResponse
  } catch {
    return null
  }
})

export async function getTeamMembers(): Promise<AuthUser[]> {
  try {
    const cookieStore = await cookies()
    const response = await fetch(`${API_INTERNAL_URL}/v1/users`, {
      headers: { cookie: cookieStore.toString() },
      cache: 'no-store',
    })

    if (!response.ok) {
      return []
    }

    const data = (await response.json()) as { items: AuthUser[] }
    return data.items
  } catch {
    return []
  }
}

async function authorizedGet<T>(path: string): Promise<T | null> {
  try {
    const cookieStore = await cookies()
    const response = await fetch(`${API_INTERNAL_URL}${path}`, {
      headers: { cookie: cookieStore.toString() },
      cache: 'no-store',
    })

    if (!response.ok) {
      return null
    }

    return (await response.json()) as T
  } catch {
    return null
  }
}

export async function getLeads(params: {
  search?: string | undefined
  status?: LeadStatus | undefined
  assignment?: 'all' | 'mine' | 'unassigned' | undefined
  whatsappAccountId?: string | undefined
  limit?: number | undefined
}): Promise<LeadListResponse> {
  const query = new URLSearchParams()

  if (params.search) query.set('search', params.search)
  if (params.status) query.set('status', params.status)
  if (params.assignment) query.set('assignment', params.assignment)
  if (params.whatsappAccountId) query.set('whatsappAccountId', params.whatsappAccountId)
  query.set('limit', String(params.limit ?? 50))

  const data = await authorizedGet<LeadListResponse>(`/v1/leads?${query.toString()}`)
  return data ?? { items: [], total: 0 }
}

export async function getLeadDetails(leadId: string): Promise<LeadDetailResponse | null> {
  return authorizedGet<LeadDetailResponse>(`/v1/leads/${leadId}`)
}

export async function getConversations(
  params: { limit?: number | undefined; whatsappAccountId?: string | undefined } = {},
): Promise<ConversationListResponse> {
  const query = new URLSearchParams()
  query.set('limit', String(params.limit ?? 50))
  if (params.whatsappAccountId) query.set('whatsappAccountId', params.whatsappAccountId)

  const data = await authorizedGet<ConversationListResponse>(`/v1/conversations?${query}`)
  return data ?? { items: [], total: 0 }
}

export async function getWhatsAppAccount(): Promise<WhatsAppAccountView | null> {
  const data = await authorizedGet<{ account: WhatsAppAccountView | null }>('/v1/whatsapp/account')
  return data?.account ?? null
}

export async function getWhatsAppAccounts(): Promise<WhatsAppAccountView[]> {
  const data = await authorizedGet<{ accounts: WhatsAppAccountView[] }>('/v1/whatsapp/accounts')
  return data?.accounts ?? []
}

export async function getDashboardSummary(): Promise<DashboardSummary | null> {
  return authorizedGet<DashboardSummary>('/v1/dashboard/summary')
}

export async function getAppointments(params: {
  from?: string | undefined
  to?: string | undefined
  status?: string | undefined
}): Promise<AppointmentListResponse> {
  const query = new URLSearchParams()
  if (params.from) query.set('from', params.from)
  if (params.to) query.set('to', params.to)
  if (params.status) query.set('status', params.status)
  query.set('limit', '200')

  const data = await authorizedGet<AppointmentListResponse>(`/v1/appointments?${query.toString()}`)
  return data ?? { items: [], total: 0 }
}

export async function getCadences(): Promise<CadenceListResponse> {
  const data = await authorizedGet<CadenceListResponse>('/v1/cadences?limit=100')
  return data ?? { items: [], total: 0 }
}

export async function getTemplates(): Promise<MessageTemplateView[]> {
  const data = await authorizedGet<{ items: MessageTemplateView[] }>('/v1/templates?limit=100')
  return data?.items ?? []
}

export async function getEnrollments(
  params: { leadId?: string | undefined } = {},
): Promise<CadenceEnrollmentView[]> {
  const query = new URLSearchParams()
  if (params.leadId) query.set('leadId', params.leadId)
  query.set('limit', '100')
  const data = await authorizedGet<{ items: CadenceEnrollmentView[] }>(
    `/v1/cadence-enrollments?${query.toString()}`,
  )
  return data?.items ?? []
}

export async function getEligibleLeads(): Promise<CadenceEligibleLeadsResponse['items']> {
  const data = await authorizedGet<CadenceEligibleLeadsResponse>(
    '/v1/cadence-eligible-leads?limit=100',
  )
  return data?.items ?? []
}

export async function getPilotReport(
  filters: {
    from?: string | undefined
    to?: string | undefined
    whatsappAccountId?: string | undefined
    productLine?: string | undefined
    agency?: string | undefined
  } = {},
): Promise<PilotReport | null> {
  const query = new URLSearchParams()
  if (filters.from) query.set('from', filters.from)
  if (filters.to) query.set('to', filters.to)
  if (filters.whatsappAccountId) query.set('whatsappAccountId', filters.whatsappAccountId)
  if (filters.productLine) query.set('productLine', filters.productLine)
  if (filters.agency) query.set('agency', filters.agency)
  return authorizedGet<PilotReport>(`/v1/reports/pilot?${query.toString()}`)
}

export async function getReports(filters: {
  from?: string | undefined
  to?: string | undefined
  whatsappAccountId?: string | undefined
  productLine?: string | undefined
  agency?: string | undefined
}): Promise<ReportsSummary | null> {
  const query = new URLSearchParams()
  if (filters.from) query.set('from', filters.from)
  if (filters.to) query.set('to', filters.to)
  if (filters.whatsappAccountId) query.set('whatsappAccountId', filters.whatsappAccountId)
  if (filters.productLine) query.set('productLine', filters.productLine)
  if (filters.agency) query.set('agency', filters.agency)
  return authorizedGet<ReportsSummary>(`/v1/reports/summary?${query.toString()}`)
}

export async function getNotifications(): Promise<NotificationListResponse> {
  const data = await authorizedGet<NotificationListResponse>('/v1/notifications?limit=10')
  return data ?? { items: [], total: 0, unreadCount: 0 }
}

export async function getAiInsights(leadId: string): Promise<AiInsightView[]> {
  const data = await authorizedGet<{ insights: AiInsightView[] }>(`/v1/leads/${leadId}/ai-insights`)
  return data?.insights ?? []
}

export async function getHealth(): Promise<HealthResponse | null> {
  try {
    const response = await fetch(`${API_INTERNAL_URL}/health`, {
      cache: 'no-store',
    })

    if (!response.ok) {
      return null
    }

    return (await response.json()) as HealthResponse
  } catch {
    return null
  }
}
