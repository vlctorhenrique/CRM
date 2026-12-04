import type { AppConfig } from '../../config/env.js'
import type { WhatsAppAccountRecord } from '../../db/schema/index.js'
import { AppError } from '../../lib/errors.js'
import { resolveAccessToken } from '../whatsapp/whatsapp.client.js'

const TEMPLATE_FIELDS = 'name,status,language,category,components,rejected_reason'

export interface MetaTemplateRecord {
  id: string
  name: string
  status: string
  language: string
  category: string
  rejected_reason?: string | null
}

interface MetaTemplateListResponse {
  data?: MetaTemplateRecord[]
  paging?: {
    next?: string
    cursors?: {
      after?: string
    }
  }
  error?: {
    message?: string
  }
}

function graphErrorMessage(status: number, payload: MetaTemplateListResponse | null): string {
  if (status === 401 || status === 403) {
    return 'A Meta recusou o token de acesso. Verifique o token e a permissão no WABA.'
  }

  return payload?.error?.message
    ? `A Meta recusou a sincronização: ${payload.error.message}`
    : `A Meta respondeu com status ${status}.`
}

export async function listMetaTemplates(
  config: AppConfig,
  account: Pick<WhatsAppAccountRecord, 'wabaId' | 'accessTokenEncrypted'>,
): Promise<MetaTemplateRecord[]> {
  if (!account.wabaId) {
    throw new AppError(
      422,
      'WHATSAPP_WABA_ID_MISSING',
      'A conta de WhatsApp precisa ter um WABA ID para sincronizar templates.',
    )
  }

  let accessToken: string

  try {
    accessToken = resolveAccessToken(config, account)
  } catch (error) {
    throw new AppError(
      422,
      'WHATSAPP_TOKEN_MISSING',
      error instanceof Error
        ? error.message
        : 'Token de acesso do WhatsApp não configurado para sincronizar templates.',
    )
  }

  const templates: MetaTemplateRecord[] = []
  let after: string | undefined

  do {
    const url = new URL(
      `https://graph.facebook.com/${config.whatsappApiVersion}/${account.wabaId}/message_templates`,
    )
    url.searchParams.set('fields', TEMPLATE_FIELDS)
    url.searchParams.set('limit', '100')
    if (after) {
      url.searchParams.set('after', after)
    }

    let response: Response

    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new AppError(
        502,
        'META_TEMPLATE_SYNC_FAILED',
        error instanceof Error
          ? `Não foi possível contatar a Meta: ${error.message}`
          : 'Não foi possível contatar a Meta.',
      )
    }

    if (!response.ok) {
      let payload: MetaTemplateListResponse | null = null

      try {
        payload = (await response.json()) as MetaTemplateListResponse
      } catch {
        payload = null
      }

      throw new AppError(
        502,
        'META_TEMPLATE_SYNC_FAILED',
        graphErrorMessage(response.status, payload),
      )
    }

    const payload = (await response.json()) as MetaTemplateListResponse
    templates.push(...(payload.data ?? []))

    const next = payload.paging?.next
    const cursor = payload.paging?.cursors?.after
    after = next && cursor ? cursor : undefined
  } while (after)

  return templates
}
