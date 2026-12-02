import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const VERSION = 'v1'
const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const KEY_BYTES = 32

export function parseCredentialsKey(keyBase64: string): Buffer {
  const key = Buffer.from(keyBase64, 'base64')

  if (key.length !== KEY_BYTES) {
    throw new Error('WHATSAPP_CREDENTIALS_KEY deve ter 32 bytes codificados em base64.')
  }

  return key
}

export function encryptSecret(plain: string, keyBase64: string): string {
  const key = parseCredentialsKey(keyBase64)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()

  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':')
}

export function decryptSecret(payload: string, keyBase64: string): string {
  const key = parseCredentialsKey(keyBase64)
  const parts = payload.split(':')

  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Formato de credencial cifrada inválido.')
  }

  const iv = Buffer.from(parts[1] ?? '', 'base64url')
  const tag = Buffer.from(parts[2] ?? '', 'base64url')
  const encrypted = Buffer.from(parts[3] ?? '', 'base64url')

  if (iv.length !== IV_BYTES || tag.length === 0 || encrypted.length === 0) {
    throw new Error('Formato de credencial cifrada inválido.')
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('Não foi possível decifrar a credencial: chave incorreta ou dado adulterado.')
  }
}

export function last4(value: string): string {
  return value.slice(-4)
}
