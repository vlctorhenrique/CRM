import { randomUUID } from 'node:crypto'
import type { AppConfig } from '../../config/env.js'
import type { WhatsAppAccountRecord } from '../../db/schema/index.js'
import { decryptSecret } from '../../lib/secret-box.js'

export interface WhatsAppSendResult {
  providerMessageId: string | null
  status: 'sent' | 'failed'
  errorCode: number | null
  errorMessage: string | null
  dryRun: boolean
}

interface GraphErrorBody {
  error?: {
    message?: string
    code?: number
  }
}

function toGraphPhone(phone: string): string {
  return phone.replace(/\D/g, '')
}

function truncateError(value: string): string {
  return value.length > 500 ? `${value.slice(0, 500)}...` : value
}

export function resolveAccessToken(
  config: AppConfig,
  account: Pick<WhatsAppAccountRecord, 'accessTokenEncrypted'>,
): string {
  if (account.accessTokenEncrypted) {
    if (!config.whatsappCredentialsKey) {
      throw new Error('WHATSAPP_CREDENTIALS_KEY não configurada para decifrar o token do número.')
    }

    return decryptSecret(account.accessTokenEncrypted, config.whatsappCredentialsKey)
  }

  if (config.whatsappAccessToken) {
    return config.whatsappAccessToken
  }

  throw new Error('Token de acesso do WhatsApp não configurado para este número.')
}

export async function sendWhatsAppText(
  config: AppConfig,
  account: WhatsAppAccountRecord,
  to: string,
  body: string,
): Promise<WhatsAppSendResult> {
  if (config.whatsappMode === 'disabled') {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: 'Envio pelo WhatsApp está desabilitado neste ambiente.',
      dryRun: false,
    }
  }

  if (config.whatsappMode === 'dry-run') {
    return {
      providerMessageId: `dry-run-${randomUUID()}`,
      status: 'sent',
      errorCode: null,
      errorMessage: null,
      dryRun: true,
    }
  }

  let accessToken: string

  try {
    accessToken = resolveAccessToken(config, account)
  } catch (error) {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: truncateError(
        error instanceof Error ? error.message : 'Token de acesso do WhatsApp não configurado.',
      ),
      dryRun: false,
    }
  }

  const url = `https://graph.facebook.com/${config.whatsappApiVersion}/${account.phoneNumberId}/messages`

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toGraphPhone(to),
        type: 'text',
        text: {
          preview_url: false,
          body,
        },
      }),
      signal: AbortSignal.timeout(10_000),
    })

    if (!response.ok) {
      let message = `A Cloud API respondeu com status ${response.status}.`
      let errorCode: number | null = null

      try {
        const payload = (await response.json()) as GraphErrorBody
        if (payload.error?.message) {
          message = payload.error.message
        }
        errorCode = payload.error?.code ?? null
      } catch {
        message = `A Cloud API respondeu com status ${response.status}.`
      }

      return {
        providerMessageId: null,
        status: 'failed',
        errorCode,
        errorMessage: truncateError(message),
        dryRun: false,
      }
    }

    const payload = (await response.json()) as {
      messages?: Array<{ id?: string }>
    }

    return {
      providerMessageId: payload.messages?.[0]?.id ?? null,
      status: 'sent',
      errorCode: null,
      errorMessage: null,
      dryRun: false,
    }
  } catch (error) {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: truncateError(
        error instanceof Error ? error.message : 'Falha ao contatar a Cloud API.',
      ),
      dryRun: false,
    }
  }
}

export interface WhatsAppTemplateSendInput {
  name: string
  language: string
  parameters: string[]
}

export async function sendWhatsAppTemplate(
  config: AppConfig,
  account: WhatsAppAccountRecord,
  to: string,
  template: WhatsAppTemplateSendInput,
): Promise<WhatsAppSendResult> {
  if (config.whatsappMode === 'disabled') {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: 'Envio pelo WhatsApp está desabilitado neste ambiente.',
      dryRun: false,
    }
  }

  if (config.whatsappMode === 'dry-run') {
    return {
      providerMessageId: `dry-run-${randomUUID()}`,
      status: 'sent',
      errorCode: null,
      errorMessage: null,
      dryRun: true,
    }
  }

  let accessToken: string

  try {
    accessToken = resolveAccessToken(config, account)
  } catch (error) {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: truncateError(
        error instanceof Error ? error.message : 'Token de acesso do WhatsApp não configurado.',
      ),
      dryRun: false,
    }
  }

  const url = `https://graph.facebook.com/${config.whatsappApiVersion}/${account.phoneNumberId}/messages`

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toGraphPhone(to),
        type: 'template',
        template: {
          name: template.name,
          language: { code: template.language },
          ...(template.parameters.length > 0
            ? {
                components: [
                  {
                    type: 'body',
                    parameters: template.parameters.map((text) => ({ type: 'text', text })),
                  },
                ],
              }
            : {}),
        },
      }),
      signal: AbortSignal.timeout(10_000),
    })

    if (!response.ok) {
      let message = `A Cloud API respondeu com status ${response.status}.`
      let errorCode: number | null = null

      try {
        const payload = (await response.json()) as GraphErrorBody
        if (payload.error?.message) {
          message = payload.error.message
        }
        errorCode = payload.error?.code ?? null
      } catch {
        message = `A Cloud API respondeu com status ${response.status}.`
      }

      return {
        providerMessageId: null,
        status: 'failed',
        errorCode,
        errorMessage: truncateError(message),
        dryRun: false,
      }
    }

    const payload = (await response.json()) as {
      messages?: Array<{ id?: string }>
    }

    return {
      providerMessageId: payload.messages?.[0]?.id ?? null,
      status: 'sent',
      errorCode: null,
      errorMessage: null,
      dryRun: false,
    }
  } catch (error) {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: truncateError(
        error instanceof Error ? error.message : 'Falha ao contatar a Cloud API.',
      ),
      dryRun: false,
    }
  }
}
