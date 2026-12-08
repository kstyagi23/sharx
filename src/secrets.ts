import { password } from '@inquirer/prompts';
import { Registry } from './config.js';
import { secretRefSchema, type SecretRef, type ServerConfig, type Credentials } from './types.js';
import { run } from './utils.js';
import { SharxError } from './errors.js';

export function parseSecretRef(value: string): SecretRef {
  if (value.startsWith('op://')) return secretRefSchema.parse({ provider: 'op', reference: value });
  const [provider, ...rest] = value.split(':');
  const argument = rest.join(':');
  if (provider === 'env') return secretRefSchema.parse({ provider, name: argument });
  if (provider === 'local') return secretRefSchema.parse({ provider, id: argument });
  if (provider === 'bw') {
    const [id, field] = argument.split('#');
    return secretRefSchema.parse({ provider, id, field });
  }
  if (provider === 'vault') {
    const [path, field] = argument.split('#');
    return secretRefSchema.parse({ provider, path, field });
  }
  throw new SharxError('Use env:VARIABLE, op://vault/item/field, bw:ITEM#FIELD, vault:PATH#FIELD or local:UUID.', 'USAGE', 2);
}

export type Runner = typeof run;
export class Secrets {
  constructor(readonly registry: Registry, private readonly runner: Runner = run) {}
  async resolve(reference: SecretRef): Promise<string> {
    const ref = secretRefSchema.parse(reference);
    let value: string;
    switch (ref.provider) {
      case 'local': value = await this.registry.localSecret(ref.id); break;
      case 'env': {
        const env = process.env[ref.name];
        if (env === undefined) throw new SharxError(`Environment variable ${ref.name} is not set.`, 'AUTH', 3);
        value = env; break;
      }
      case 'op': value = (await this.runner('op', ['read', ref.reference])).replace(/\r?\n$/, ''); break;
      case 'vault': value = (await this.runner('vault', ['kv', 'get', `-field=${ref.field}`, ref.path])).replace(/\r?\n$/, ''); break;
      case 'bw':
        if (!ref.field) value = (await this.runner('bw', ['get', 'password', ref.id])).replace(/\r?\n$/, '');
        else {
          const item = JSON.parse(await this.runner('bw', ['get', 'item', ref.id]));
          const field = item.fields?.find((f: { name: string }) => f.name === ref.field);
          if (!field || typeof field.value !== 'string') throw new SharxError('Bitwarden item field was not found.', 'AUTH', 3);
          value = field.value;
        }
        break;
    }
    if (!value) throw new SharxError('The credential provider returned an empty value.', 'AUTH', 3);
    return value;
  }
  async credentials(server: ServerConfig, supplied: Credentials = {}, interactive = true): Promise<Credentials> {
    const credentials = { ...supplied };
    if (server.authType === 'password' && credentials.password === undefined) {
      if (server.secret) credentials.password = await this.resolve(server.secret);
      else {
        if (!interactive || !process.stdin.isTTY) throw new SharxError('No password is configured. Set a credential reference with sharx edit --secret, or sharx secret set.', 'AUTH', 3);
        credentials.password = await password({ message: `SSH password for ${server.username}@${server.host}`, mask: true });
      }
    }
    if (server.authType === 'key' && credentials.passphrase === undefined && server.passphraseSecret) credentials.passphrase = await this.resolve(server.passphraseSecret);
    return credentials;
  }
}
