import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { NextRequest } from 'next/server.js'

const originalFetch = globalThis.fetch
const originalApiUrl = process.env.API_INTERNAL_URL

function upstreamResponse(status: number): Response {
  const headers = new Headers()
  headers.append('set-cookie', 'crm_access=; Path=/; Max-Age=0')
  headers.append('set-cookie', 'crm_refresh=; Path=/; Max-Age=0')
  return new Response(null, { status, headers })
}

beforeEach(() => {
  process.env.API_INTERNAL_URL = 'http://api.internal'
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalApiUrl === undefined) {
    delete process.env.API_INTERNAL_URL
  } else {
    process.env.API_INTERNAL_URL = originalApiUrl
  }
})

test('proxy devolve 204 sem corpo e repassa set-cookie', async () => {
  let requestedUrl = ''
  globalThis.fetch = async (input) => {
    requestedUrl = String(input)
    return upstreamResponse(204)
  }

  const { POST } = await import('../src/app/api/backend/[...path]/route.ts')
  const request = new NextRequest('http://localhost/api/backend/v1/auth/logout', {
    method: 'POST',
  })
  const response = await POST(request, {
    params: Promise.resolve({ path: ['v1', 'auth', 'logout'] }),
  })

  assert.equal(response.status, 204)
  assert.equal(await response.text(), '')
  assert.deepEqual(response.headers.getSetCookie(), [
    'crm_access=; Path=/; Max-Age=0',
    'crm_refresh=; Path=/; Max-Age=0',
  ])
  assert.equal(requestedUrl, 'http://api.internal/v1/auth/logout')
})

test('proxy devolve corpo nulo para 205 e 304', async () => {
  globalThis.fetch = async () => upstreamResponse(205)

  const { POST } = await import('../src/app/api/backend/[...path]/route.ts')
  const request = new NextRequest('http://localhost/api/backend/v1/auth/change-password', {
    method: 'POST',
  })

  const resetContent = await POST(request, {
    params: Promise.resolve({ path: ['v1', 'auth', 'change-password'] }),
  })
  assert.equal(resetContent.status, 205)
  assert.equal(await resetContent.text(), '')

  globalThis.fetch = async () => upstreamResponse(304)
  const notModified = await POST(request, {
    params: Promise.resolve({ path: ['v1', 'auth', 'logout'] }),
  })
  assert.equal(notModified.status, 304)
  assert.equal(await notModified.text(), '')
})
