import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptSecret, encryptSecret, last4, parseCredentialsKey } from '../src/lib/secret-box.js'
import { resolveAccessToken } from '../src/modules/whatsapp/whatsapp.client.js'
import type { AppConfig } from '../src/config/env.js'
import { testConfig } from './helpers.js'

const key = randomBytes(32).toString('base64')
const otherKey = randomBytes(32).toString('base64')

describe('cofre de credenciais', () => {
  it('faz ida e volta com IV aleatório por cifragem', () => {
    const first = encryptSecret('token-secreto-1234', key)
    const second = encryptSecret('token-secreto-1234', key)

    expect(first).not.toBe(second)
    expect(first.startsWith('v1:')).toBe(true)
    expect(decryptSecret(first, key)).toBe('token-secreto-1234')
    expect(decryptSecret(second, key)).toBe('token-secreto-1234')
  })

  it('detecta adulteração do conteúdo', () => {
    const payload = encryptSecret('token-secreto-1234', key)
    const parts = payload.split(':')
    const data = parts[3] ?? ''
    parts[3] = `${data.slice(0, -1)}${data.endsWith('A') ? 'B' : 'A'}`

    expect(() => decryptSecret(parts.join(':'), key)).toThrow(/adulterado|decifrar/)
  })

  it('falha com chave incorreta', () => {
    const payload = encryptSecret('token-secreto-1234', key)

    expect(() => decryptSecret(payload, otherKey)).toThrow(/decifrar/)
  })

  it('rejeita chave fora do tamanho esperado', () => {
    expect(() => parseCredentialsKey(Buffer.from('curta').toString('base64'))).toThrow(/32 bytes/)
  })

  it('extrai os últimos quatro caracteres', () => {
    expect(last4('EAAG-token-9876')).toBe('9876')
  })
})

describe('resolução do token por número', () => {
  it('prioriza o token cifrado da conta', () => {
    const config = {
      ...testConfig(),
      whatsappAccessToken: 'token-global',
      whatsappCredentialsKey: key,
    } as AppConfig
    const account = { accessTokenEncrypted: encryptSecret('token-da-conta', key) }

    expect(resolveAccessToken(config, account)).toBe('token-da-conta')
  })

  it('usa o token global quando a conta não tem token próprio', () => {
    const config = { ...testConfig(), whatsappAccessToken: 'token-global' } as AppConfig

    expect(resolveAccessToken(config, { accessTokenEncrypted: null })).toBe('token-global')
  })

  it('falha sem chave para decifrar o token da conta', () => {
    const config = { ...testConfig(), whatsappAccessToken: null } as AppConfig
    const account = { accessTokenEncrypted: encryptSecret('token-da-conta', key) }

    expect(() => resolveAccessToken(config, account)).toThrow(/WHATSAPP_CREDENTIALS_KEY/)
  })

  it('falha sem token algum sem expor segredo', () => {
    const config = { ...testConfig(), whatsappAccessToken: null } as AppConfig

    expect(() => resolveAccessToken(config, { accessTokenEncrypted: null })).toThrow(
      /não configurado/,
    )
  })
})
