import { createWhatsAppAccountSchema, updateWhatsAppAccountSchema } from '@crm/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseInput } from '../../lib/validation.js'
import { getAuthContext } from '../../plugins/auth.js'
import {
  createWhatsAppAccount,
  deactivateWhatsAppAccount,
  getWhatsAppAccount,
  listWhatsAppAccounts,
  updateWhatsAppAccount,
  updateWhatsAppAccountById,
} from './whatsapp.service.js'

const accountParamsSchema = z.object({ accountId: z.uuid() })

function metadataFrom(request: {
  ip: string
  headers: Record<string, string | string[] | undefined>
}) {
  const userAgent = request.headers['user-agent']

  return {
    ip: request.ip,
    userAgent: Array.isArray(userAgent) ? (userAgent[0] ?? null) : (userAgent ?? null),
  }
}

export async function registerWhatsAppRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/v1/whatsapp/accounts',
    {
      preHandler: app.requirePermission('whatsapp:view'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Lista os números de WhatsApp da clínica',
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const accounts = await listWhatsAppAccounts(app.db, app.config, auth.tenant.id)
      return reply.send({ accounts })
    },
  )

  app.post(
    '/v1/whatsapp/accounts',
    {
      preHandler: app.requirePermission('whatsapp:manage'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Cadastra um número de WhatsApp',
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const input = parseInput(createWhatsAppAccountSchema, request.body)
      const account = await createWhatsAppAccount(
        app.db,
        app.config,
        auth.tenant.id,
        auth.user.id,
        input,
        metadataFrom(request),
      )
      return reply.status(201).send({ account })
    },
  )

  app.patch(
    '/v1/whatsapp/accounts/:accountId',
    {
      preHandler: app.requirePermission('whatsapp:manage'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Atualiza um número de WhatsApp',
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const { accountId } = parseInput(accountParamsSchema, request.params)
      const input = parseInput(updateWhatsAppAccountSchema, request.body)
      const account = await updateWhatsAppAccountById(
        app.db,
        app.config,
        auth.tenant.id,
        auth.user.id,
        accountId,
        input,
        metadataFrom(request),
      )
      return reply.send({ account })
    },
  )

  app.post(
    '/v1/whatsapp/accounts/:accountId/deactivate',
    {
      preHandler: app.requirePermission('whatsapp:manage'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Desativa um número de WhatsApp mantendo o histórico',
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const { accountId } = parseInput(accountParamsSchema, request.params)
      const account = await deactivateWhatsAppAccount(
        app.db,
        app.config,
        auth.tenant.id,
        auth.user.id,
        accountId,
        metadataFrom(request),
      )
      return reply.send({ account })
    },
  )

  app.get(
    '/v1/whatsapp/account',
    {
      preHandler: app.requirePermission('whatsapp:view'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Consulta o número principal de WhatsApp (deprecated)',
        deprecated: true,
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const account = await getWhatsAppAccount(app.db, app.config, auth.tenant.id)
      return reply.send({ account })
    },
  )

  app.patch(
    '/v1/whatsapp/account',
    {
      preHandler: app.requirePermission('whatsapp:manage'),
      schema: {
        tags: ['WhatsApp'],
        summary: 'Atualiza o número principal de WhatsApp (deprecated)',
        deprecated: true,
      },
    },
    async (request, reply) => {
      const auth = getAuthContext(request)
      const input = parseInput(updateWhatsAppAccountSchema, request.body)
      const account = await updateWhatsAppAccount(
        app.db,
        app.config,
        auth.tenant.id,
        auth.user.id,
        input,
        metadataFrom(request),
      )
      return reply.send({ account })
    },
  )
}
