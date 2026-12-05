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

export interface WhatsAppInteractiveButton {
  id: string
  title: string
}

export interface WhatsAppInteractiveButtonsInput {
  body: string
  buttons: WhatsAppInteractiveButton[]
}

function validateInteractiveButtons(input: WhatsAppInteractiveButtonsInput): string | null {
  const body = input.body.trim()

  if (!body) {
    return 'O texto do convite é obrigatório.'
  }

  if (body.length > 1024) {
    return 'O texto do convite deve ter no máximo 1024 caracteres.'
  }

  if (input.buttons.length < 1 || input.buttons.length > 2) {
    return 'O convite deve ter entre 1 e 2 botões.'
  }

  const ids = new Set<string>()
  const titles = new Set<string>()

  for (const button of input.buttons) {
    const id = button.id.trim()
    const title = button.title.trim()

    if (!id || id.length > 256) {
      return 'O identificador do botão deve ter entre 1 e 256 caracteres.'
    }

    if (id !== button.id) {
      return 'O identificador do botão não pode ter espaços nas extremidades.'
    }

    if (!title || title.length > 20) {
      return 'O rótulo do botão deve ter entre 1 e 20 caracteres.'
    }

    if (ids.has(id) || titles.has(title)) {
      return 'Identificadores e rótulos dos botões devem ser únicos.'
    }

    ids.add(id)
    titles.add(title)
  }

  return null
}

export async function sendWhatsAppInteractiveButtons(
  config: AppConfig,
  account: WhatsAppAccountRecord,
  to: string,
  input: WhatsAppInteractiveButtonsInput,
): Promise<WhatsAppSendResult> {
  const validation = validateInteractiveButtons(input)

  if (validation) {
    return {
      providerMessageId: null,
      status: 'failed',
      errorCode: null,
      errorMessage: validation,
      dryRun: false,
    }
  }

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
        type: 'interactive',
        interactive: {
          type: 'button',
          body: {
            text: input.body.trim(),
          },
          action: {
            buttons: input.buttons.map((button) => ({
              type: 'reply',
              reply: {
                id: button.id,
                title: button.title.trim(),
              },
            })),
          },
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
