import type { AuthUser, ConversationListResponse, ConversationView } from '@crm/shared'
import { and, count, desc, eq } from 'drizzle-orm'
import type { AppDatabase } from '../../db/client.js'
import { conversations, leads, users, whatsappAccounts } from '../../db/schema/index.js'
import { can } from '../../lib/permissions.js'

function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null
}

export interface ConversationListFilters {
  limit: number
  whatsappAccountId?: string | undefined
}

export async function listConversations(
  db: AppDatabase,
  user: AuthUser,
  tenantId: string,
  filters: ConversationListFilters,
): Promise<ConversationListResponse> {
  const conditions = [eq(conversations.tenantId, tenantId)]

  if (!can(user, 'leads:view_all')) {
    conditions.push(eq(leads.ownerUserId, user.id))
  }

  if (filters.whatsappAccountId) {
    conditions.push(eq(conversations.whatsappAccountId, filters.whatsappAccountId))
  }

  const where = and(...conditions)

  const [totalRow] = await db
    .select({ total: count() })
    .from(conversations)
    .innerJoin(leads, eq(conversations.leadId, leads.id))
    .where(where)

  const rows = await db
    .select({
      id: conversations.id,
      leadId: conversations.leadId,
      leadName: leads.name,
      phone: leads.phoneNormalized,
      status: conversations.status,
      humanTakeover: conversations.humanTakeover,
      aiEnabled: conversations.aiEnabled,
      unreadCount: conversations.unreadCount,
      lastMessagePreview: conversations.lastMessagePreview,
      lastMessageAt: conversations.lastMessageAt,
      lastInboundAt: conversations.lastInboundAt,
      assignedUserId: leads.ownerUserId,
      assignedUserName: users.name,
      whatsappAccountId: whatsappAccounts.id,
      whatsappAccountLabel: whatsappAccounts.label,
      whatsappAccountDisplayPhone: whatsappAccounts.displayPhoneNumber,
    })
    .from(conversations)
    .innerJoin(leads, eq(conversations.leadId, leads.id))
    .leftJoin(users, eq(leads.ownerUserId, users.id))
    .leftJoin(whatsappAccounts, eq(conversations.whatsappAccountId, whatsappAccounts.id))
    .where(where)
    .orderBy(desc(conversations.lastMessageAt))
    .limit(filters.limit)

  const items: ConversationView[] = rows.map((row) => ({
    id: row.id,
    leadId: row.leadId,
    leadName: row.leadName,
    phone: row.phone,
    status: row.status,
    humanTakeover: row.humanTakeover,
    aiEnabled: row.aiEnabled,
    unreadCount: row.unreadCount,
    lastMessagePreview: row.lastMessagePreview,
    lastMessageAt: toIso(row.lastMessageAt),
    lastInboundAt: toIso(row.lastInboundAt),
    assignedUserId: row.assignedUserId,
    assignedUserName: row.assignedUserName,
    whatsappAccountId: row.whatsappAccountId,
    whatsappAccountLabel: row.whatsappAccountLabel,
    whatsappAccountDisplayPhone: row.whatsappAccountDisplayPhone,
  }))

  return { items, total: Number(totalRow?.total ?? 0) }
}
