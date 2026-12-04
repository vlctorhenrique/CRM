import type { AuthUser, ListReportsQuery, PilotReport, ReportsSummary } from '@crm/shared'
import { and, count, eq, gte, lt, type SQL } from 'drizzle-orm'
import type { AppDatabase } from '../../db/client.js'
import {
  appointments,
  cadenceEnrollments,
  cadenceTasks,
  leads,
  messages,
  whatsappAccounts,
} from '../../db/schema/index.js'
import { can } from '../../lib/permissions.js'

interface ReportContext {
  user: AuthUser
}

function periodBounds(filters: ListReportsQuery) {
  const from = filters.from ? new Date(`${filters.from}T00:00:00.000Z`) : new Date(0)
  const to = filters.to
    ? new Date(`${filters.to}T00:00:00.000Z`)
    : new Date(Date.now() + 86_400_000)
  return { from, to }
}

function ownerFilter(context: ReportContext, filters: ListReportsQuery): string | undefined {
  return can(context.user, 'leads:view_all') ? filters.ownerUserId : context.user.id
}

function accountConditions(filters: ListReportsQuery): SQL[] {
  const conditions: SQL[] = []
  if (filters.whatsappAccountId) {
    conditions.push(eq(whatsappAccounts.id, filters.whatsappAccountId))
  }
  if (filters.productLine) {
    conditions.push(eq(whatsappAccounts.productLine, filters.productLine))
  }
  if (filters.agency) {
    conditions.push(eq(whatsappAccounts.agency, filters.agency))
  }
  return conditions
}

export async function getReportsSummary(
  db: AppDatabase,
  context: ReportContext,
  tenantId: string,
  filters: ListReportsQuery,
): Promise<ReportsSummary> {
  const { from, to } = periodBounds(filters)
  const owner = ownerFilter(context, filters)

  const leadConditions = [
    eq(leads.tenantId, tenantId),
    gte(leads.createdAt, from),
    lt(leads.createdAt, to),
  ]
  if (owner) leadConditions.push(eq(leads.ownerUserId, owner))
  leadConditions.push(...accountConditions(filters))

  const leadRows = await db
    .select({ status: leads.status, total: count() })
    .from(leads)
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...leadConditions))
    .groupBy(leads.status)

  const leadCounts = new Map(leadRows.map((row) => [row.status, Number(row.total)]))
  const leadTotal = [...leadCounts.values()].reduce((sum, value) => sum + value, 0)

  const appointmentConditions = [
    eq(appointments.tenantId, tenantId),
    gte(appointments.scheduledAt, from),
    lt(appointments.scheduledAt, to),
  ]
  if (owner) appointmentConditions.push(eq(appointments.ownerUserId, owner))
  appointmentConditions.push(...accountConditions(filters))

  const appointmentRows = await db
    .select({ status: appointments.status, total: count() })
    .from(appointments)
    .leftJoin(leads, eq(appointments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...appointmentConditions))
    .groupBy(appointments.status)
  const appointmentCounts = new Map(appointmentRows.map((row) => [row.status, Number(row.total)]))
  const appointmentTotal = [...appointmentCounts.values()].reduce((sum, value) => sum + value, 0)

  const enrollmentRows = await db
    .select({ status: cadenceEnrollments.status, total: count() })
    .from(cadenceEnrollments)
    .leftJoin(leads, eq(cadenceEnrollments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(cadenceEnrollments.tenantId, tenantId),
        gte(cadenceEnrollments.createdAt, from),
        lt(cadenceEnrollments.createdAt, to),
        ...accountConditions(filters),
      ),
    )
    .groupBy(cadenceEnrollments.status)
  const enrollmentCounts = new Map(enrollmentRows.map((row) => [row.status, Number(row.total)]))

  const taskRows = await db
    .select({ status: cadenceTasks.status, total: count() })
    .from(cadenceTasks)
    .leftJoin(leads, eq(cadenceTasks.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(cadenceTasks.tenantId, tenantId),
        gte(cadenceTasks.scheduledAt, from),
        lt(cadenceTasks.scheduledAt, to),
        ...accountConditions(filters),
      ),
    )
    .groupBy(cadenceTasks.status)
  const taskCounts = new Map(taskRows.map((row) => [row.status, Number(row.total)]))

  const messageConditions = [
    eq(messages.tenantId, tenantId),
    gte(messages.createdAt, from),
    lt(messages.createdAt, to),
  ]
  if (owner) messageConditions.push(eq(leads.ownerUserId, owner))
  messageConditions.push(...accountConditions(filters))

  const messageRows = await db
    .select({ direction: messages.direction, status: messages.status, total: count() })
    .from(messages)
    .innerJoin(leads, eq(messages.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...messageConditions))
    .groupBy(messages.direction, messages.status)

  let inbound = 0
  let outbound = 0
  let failedMessages = 0

  for (const row of messageRows) {
    const total = Number(row.total)
    if (row.direction === 'inbound') inbound += total
    if (row.direction === 'outbound') outbound += total
    if (row.status === 'failed') failedMessages += total
  }

  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    leads: {
      total: leadTotal,
      new: leadCounts.get('new') ?? 0,
      scheduled: leadCounts.get('scheduled') ?? 0,
      lost: leadCounts.get('lost') ?? 0,
      optOut: leadCounts.get('opt_out') ?? 0,
    },
    appointments: {
      total: appointmentTotal,
      scheduled: appointmentCounts.get('scheduled') ?? 0,
      completed: appointmentCounts.get('completed') ?? 0,
      cancelled: appointmentCounts.get('cancelled') ?? 0,
      noShow: appointmentCounts.get('no_show') ?? 0,
      conversionRate:
        leadTotal > 0
          ? Math.round(((appointmentCounts.get('scheduled') ?? 0) / leadTotal) * 1000) / 10
          : 0,
    },
    cadences: {
      activeEnrollments: enrollmentCounts.get('active') ?? 0,
      completedEnrollments: enrollmentCounts.get('completed') ?? 0,
      failedEnrollments: enrollmentCounts.get('failed') ?? 0,
      tasksSent: taskCounts.get('sent') ?? 0,
      tasksFailed: taskCounts.get('failed') ?? 0,
    },
    messaging: { inbound, outbound, failed: failedMessages },
  }
}

export async function getPilotReport(
  db: AppDatabase,
  context: ReportContext,
  tenantId: string,
  filters: ListReportsQuery,
): Promise<PilotReport> {
  const { from, to } = periodBounds(filters)
  const owner = ownerFilter(context, filters)

  const leadConditions = [
    eq(leads.tenantId, tenantId),
    gte(leads.createdAt, from),
    lt(leads.createdAt, to),
  ]
  if (owner) leadConditions.push(eq(leads.ownerUserId, owner))
  leadConditions.push(...accountConditions(filters))

  const leadRows = await db
    .select({
      id: leads.id,
      createdAt: leads.createdAt,
      status: leads.status,
      interestProcedure: leads.interestProcedure,
      objective: leads.objective,
      bodyRegion: leads.bodyRegion,
      previousTreatment: leads.previousTreatment,
    })
    .from(leads)
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...leadConditions))

  const leadTotal = leadRows.length
  const qualifiedLeads = leadRows.filter(
    (lead) =>
      lead.interestProcedure !== null ||
      lead.objective !== null ||
      lead.bodyRegion !== null ||
      lead.previousTreatment !== null,
  ).length
  const optOuts = leadRows.filter((lead) => lead.status === 'opt_out').length

  const outboundRows = await db
    .select({ leadId: messages.leadId, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(leads, eq(messages.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.direction, 'outbound'),
        gte(messages.createdAt, from),
        lt(messages.createdAt, to),
        ...(owner ? [eq(leads.ownerUserId, owner)] : []),
        ...accountConditions(filters),
      ),
    )
    .orderBy(messages.createdAt)

  const firstResponse = new Map<string, Date>()
  for (const row of outboundRows) {
    if (!firstResponse.has(row.leadId)) {
      firstResponse.set(row.leadId, row.createdAt)
    }
  }

  const responseMinutes = leadRows
    .map((lead) => {
      const sentAt = firstResponse.get(lead.id)
      return sentAt ? (sentAt.getTime() - lead.createdAt.getTime()) / 60_000 : null
    })
    .filter((value): value is number => value !== null && value >= 0)
  const firstResponseMinutes =
    responseMinutes.length > 0
      ? Math.round(
          (responseMinutes.reduce((sum, value) => sum + value, 0) / responseMinutes.length) * 10,
        ) / 10
      : null

  const appointmentConditions = [
    eq(appointments.tenantId, tenantId),
    gte(appointments.scheduledAt, from),
    lt(appointments.scheduledAt, to),
  ]
  if (owner) appointmentConditions.push(eq(appointments.ownerUserId, owner))
  appointmentConditions.push(...accountConditions(filters))
  const [appointmentRow] = await db
    .select({ total: count() })
    .from(appointments)
    .leftJoin(leads, eq(appointments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...appointmentConditions))

  const enrollmentRows = await db
    .select({
      id: cadenceEnrollments.id,
      leadId: cadenceEnrollments.leadId,
      startedAt: cadenceEnrollments.startedAt,
    })
    .from(cadenceEnrollments)
    .leftJoin(leads, eq(cadenceEnrollments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(cadenceEnrollments.tenantId, tenantId),
        gte(cadenceEnrollments.createdAt, from),
        lt(cadenceEnrollments.createdAt, to),
        ...accountConditions(filters),
      ),
    )

  const enrollmentLeadIds = new Set(enrollmentRows.map((row) => row.leadId))
  const earliestEnrollment = new Map<string, Date>()
  for (const row of enrollmentRows) {
    const current = earliestEnrollment.get(row.leadId)
    if (!current || row.startedAt < current) {
      earliestEnrollment.set(row.leadId, row.startedAt)
    }
  }

  const inboundRows = await db
    .select({ leadId: messages.leadId, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(leads, eq(messages.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.direction, 'inbound'),
        gte(messages.createdAt, from),
        lt(messages.createdAt, to),
        ...(owner ? [eq(leads.ownerUserId, owner)] : []),
        ...accountConditions(filters),
      ),
    )

  const cadenceResponses = inboundRows.filter((row) => {
    if (!enrollmentLeadIds.has(row.leadId)) {
      return false
    }
    const startedAt = earliestEnrollment.get(row.leadId)
    return startedAt ? row.createdAt > startedAt : false
  }).length

  const [failedRow] = await db
    .select({ total: count() })
    .from(messages)
    .innerJoin(leads, eq(messages.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.status, 'failed'),
        gte(messages.createdAt, from),
        lt(messages.createdAt, to),
        ...(owner ? [eq(leads.ownerUserId, owner)] : []),
        ...accountConditions(filters),
      ),
    )

  const percentage = (value: number, total: number) =>
    total > 0 ? Math.round((value / total) * 1000) / 10 : 0

  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    leads: leadTotal,
    qualifiedLeads,
    qualificationRate: percentage(qualifiedLeads, leadTotal),
    firstResponseMinutes,
    appointments: Number(appointmentRow?.total ?? 0),
    cadenceEnrollments: enrollmentRows.length,
    cadenceResponses,
    cadenceResponseRate: percentage(cadenceResponses, enrollmentRows.length),
    optOuts,
    failedMessages: Number(failedRow?.total ?? 0),
  }
}

export async function getCadenceReport(
  db: AppDatabase,
  context: ReportContext,
  tenantId: string,
  filters: ListReportsQuery,
): Promise<{
  items: Array<{ cadenceId: string; enrollments: number; tasksSent: number; tasksFailed: number }>
}> {
  const { from, to } = periodBounds(filters)
  void context

  const enrollments = await db
    .select({ cadenceId: cadenceEnrollments.cadenceId, total: count() })
    .from(cadenceEnrollments)
    .leftJoin(leads, eq(cadenceEnrollments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(cadenceEnrollments.tenantId, tenantId),
        gte(cadenceEnrollments.createdAt, from),
        lt(cadenceEnrollments.createdAt, to),
        ...accountConditions(filters),
      ),
    )
    .groupBy(cadenceEnrollments.cadenceId)

  const tasks = await db
    .select({
      cadenceId: cadenceTasks.cadenceId,
      status: cadenceTasks.status,
      total: count(),
    })
    .from(cadenceTasks)
    .leftJoin(leads, eq(cadenceTasks.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(
      and(
        eq(cadenceTasks.tenantId, tenantId),
        gte(cadenceTasks.scheduledAt, from),
        lt(cadenceTasks.scheduledAt, to),
        ...accountConditions(filters),
      ),
    )
    .groupBy(cadenceTasks.cadenceId, cadenceTasks.status)

  return {
    items: enrollments.map((row) => ({
      cadenceId: row.cadenceId,
      enrollments: Number(row.total),
      tasksSent: Number(
        tasks.find((task) => task.cadenceId === row.cadenceId && task.status === 'sent')?.total ??
          0,
      ),
      tasksFailed: Number(
        tasks.find((task) => task.cadenceId === row.cadenceId && task.status === 'failed')?.total ??
          0,
      ),
    })),
  }
}

export async function getAppointmentReport(
  db: AppDatabase,
  context: ReportContext,
  tenantId: string,
  filters: ListReportsQuery,
): Promise<{
  items: Array<{ status: string; total: number }>
}> {
  const { from, to } = periodBounds(filters)
  const owner = ownerFilter(context, filters)
  const conditions = [
    eq(appointments.tenantId, tenantId),
    gte(appointments.scheduledAt, from),
    lt(appointments.scheduledAt, to),
  ]
  if (owner) conditions.push(eq(appointments.ownerUserId, owner))
  conditions.push(...accountConditions(filters))

  const rows = await db
    .select({ status: appointments.status, total: count() })
    .from(appointments)
    .leftJoin(leads, eq(appointments.leadId, leads.id))
    .leftJoin(whatsappAccounts, eq(leads.firstWhatsappAccountId, whatsappAccounts.id))
    .where(and(...conditions))
    .groupBy(appointments.status)

  return { items: rows.map((row) => ({ status: row.status, total: Number(row.total) })) }
}
