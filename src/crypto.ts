import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { z } from 'zod';
import { SharxError } from './errors.js';

const envelopeSchema = z.object({
  format: z.literal('sharx-encrypted-v2'), nonce: z.string(), tag: z.string(), ciphertext: z.string(),
}).strict();
const aad = Buffer.from('sharx:registry:v2');

export function encrypt(value: unknown, key: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return JSON.stringify({ format: 'sharx-encrypted-v2', nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') }, null, 2) + '\n';
}

export function decrypt(raw: string, key: Buffer): unknown {
  try {
    const envelope = envelopeSchema.parse(JSON.parse(raw));
    const nonce = Buffer.from(envelope.nonce, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('Invalid envelope.');
    const cipher = createDecipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    cipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(envelope.ciphertext, 'base64')), cipher.final()]).toString('utf8'));
  } catch {
    throw new SharxError('Cannot unlock registry: incorrect master password, missing key, or tampered/corrupt data. No data was overwritten.', 'VAULT_LOCKED', 3);
  }
}

export function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}
