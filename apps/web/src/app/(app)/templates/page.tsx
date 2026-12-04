import { canClient } from '@crm/shared'
import { redirect } from 'next/navigation'
import { PageHeader } from '@/components/shell/page-header'
import { TemplatesManager } from '@/components/templates/templates-manager'
import { getSession, getTemplates, getWhatsAppAccounts } from '@/lib/api'

export const metadata = {
  title: 'Templates',
}

export default async function TemplatesPage() {
  const session = await getSession()

  if (!session) {
    redirect('/login')
  }

  const [templates, accounts] = await Promise.all([getTemplates(), getWhatsAppAccounts()])

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Mensagens"
        title="Templates"
        description="Gerencie os textos aprovados, vincule os nomes da Meta e acompanhe o status de sincronização."
      />
      <TemplatesManager
        templates={templates}
        accounts={accounts}
        canManage={canClient(session.user, 'templates:manage')}
      />
    </div>
  )
}
