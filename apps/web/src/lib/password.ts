const PASSWORD_LENGTH = 16
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const DIGITS = '23456789'
const ALL = LETTERS + DIGITS

export function generateTemporaryPassword(): string {
  const randomBytes = new Uint8Array(PASSWORD_LENGTH)
  crypto.getRandomValues(randomBytes)

  const chars = Array.from(randomBytes, (value) => ALL[value % ALL.length] ?? 'A')
  chars[0] = LETTERS[(randomBytes[0] ?? 0) % LETTERS.length] ?? 'A'
  chars[1] = DIGITS[(randomBytes[1] ?? 0) % DIGITS.length] ?? '0'

  const shuffleBytes = new Uint8Array(chars.length)
  crypto.getRandomValues(shuffleBytes)

  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swapIndex = (shuffleBytes[index] ?? 0) % (index + 1)
    const current = chars[index] ?? ''
    chars[index] = chars[swapIndex] ?? ''
    chars[swapIndex] = current
  }

  return chars.join('')
}
