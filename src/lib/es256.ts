const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A token signed with one of Apple's .p8 keys, as its services want it. */
export async function signToken(key: { keyId: string; privateKey: string }, claims: object): Promise<string> {
  // A secret pasted on one line has \n as two characters
  const der = Buffer.from(key.privateKey.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s/g, ''), 'base64')
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const secret = await crypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign'])
  const content = `${encode({ alg: 'ES256', kid: key.keyId })}.${encode(claims)}`
  return `${content}.${Buffer.from(await crypto.subtle.sign(algorithm, secret, new TextEncoder().encode(content))).toString('base64url')}`
}
