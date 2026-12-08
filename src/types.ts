import { z } from 'zod';

export const nameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Use 1–64 letters, numbers, dots, underscores or hyphens.');
const safeText = z.string().min(1).max(255).refine(v => !/[\s\x00-\x1f\x7f]/.test(v) && !v.startsWith('-'), 'Invalid host or username.');
const usernameSchema = z.string().min(1).max(255).refine(v => !/[\x00-\x1f\x7f]/.test(v) && !v.startsWith('-'), 'Invalid username.');
export const secretRefSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('local'), id: z.string().uuid() }).strict(),
  z.object({ provider: z.literal('env'), name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).strict(),
  z.object({ provider: z.literal('op'), reference: z.string().regex(/^op:\/\/[^\r\n\x00]+$/) }).strict(),
  z.object({ provider: z.literal('bw'), id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/), field: z.string().regex(/^[A-Za-z0-9_-]+$/).optional() }).strict(),
  z.object({ provider: z.literal('vault'), path: z.string().regex(/^[A-Za-z0-9/][A-Za-z0-9/_-]*$/), field: z.string().regex(/^[A-Za-z0-9_-]+$/).default('password') }).strict(),
]);
export type SecretRef = z.infer<typeof secretRefSchema>;
export const hookEvents = ['pre-connect', 'post-connect', 'post-disconnect', 'on-error'] as const;
export type HookEvent = typeof hookEvents[number];
export const hooksSchema = z.object({
  'pre-connect': z.string().max(8192).optional(),
  'post-connect': z.string().max(8192).optional(),
  'post-disconnect': z.string().max(8192).optional(),
  'on-error': z.string().max(8192).optional(),
}).strict();
export const serverSchema = z.object({
  host: safeText,
  port: z.number().int().min(1).max(65535).default(22),
  username: usernameSchema,
  authType: z.enum(['password', 'key', 'agent']).default('agent'),
  secret: secretRefSchema.optional(),
  keyPath: z.string().min(1).max(4096).refine(v => !/[\r\n\x00]/.test(v)).optional(),
  passphraseSecret: secretRefSchema.optional(),
  jump: nameSchema.optional(),
  tags: z.array(nameSchema).max(32).default([]),
  description: z.string().max(1024).default(''),
  startup: z.string().max(8192).optional(),
  hooks: hooksSchema.default({}),
  timeout: z.number().int().min(1).max(300).default(15),
}).strict().superRefine((s, ctx) => {
  if (s.authType === 'key' && !s.keyPath) ctx.addIssue({ code: 'custom', message: 'Key authentication needs a key file.', path: ['keyPath'] });
  if (s.authType !== 'password' && s.secret) ctx.addIssue({ code: 'custom', message: 'Password reference requires password authentication.', path: ['secret'] });
  if (s.authType !== 'key' && s.passphraseSecret) ctx.addIssue({ code: 'custom', message: 'Passphrase reference requires key authentication.', path: ['passphraseSecret'] });
});
export type ServerConfig = z.infer<typeof serverSchema>;
export type Credentials = { password?: string; passphrase?: string };
export const knownHostSchema = z.object({
  fingerprint: z.string().min(1).max(128),
  key: z.string().max(16384).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  type: z.string().regex(/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521))$/),
}).strict();
export type KnownHost = z.infer<typeof knownHostSchema>;
export const historySchema = z.object({
  name: nameSchema, operation: z.string(), startedAt: z.string(), durationMs: z.number(),
  success: z.boolean(), exitCode: z.number().optional(),
}).strict();
export type HistoryEntry = z.infer<typeof historySchema>;
export const registrySchema = z.object({
  version: z.literal(2),
  servers: z.record(nameSchema, serverSchema),
  secrets: z.record(z.string().uuid(), z.discriminatedUnion('storage', [
    z.object({ storage: z.literal('keychain') }).strict(),
    z.object({ storage: z.literal('vault'), value: z.string() }).strict(),
  ])),
  knownHosts: z.record(z.string(), knownHostSchema),
  history: z.array(historySchema).max(1000),
  hooks: hooksSchema,
  plugins: z.array(z.object({ id: nameSchema, file: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(64),
}).strict();
export type RegistryData = z.infer<typeof registrySchema>;
export function emptyRegistry(): RegistryData {
  return { version: 2, servers: {}, secrets: {}, knownHosts: {}, history: [], hooks: {}, plugins: [] };
}

export function validateGraph(servers: Record<string, ServerConfig>): void {
  for (const name of Object.keys(servers)) {
    const seen = new Set<string>();
    let cursor: string | undefined = name;
    while (cursor) {
      if (seen.has(cursor)) throw new Error(`Jump-host cycle involving '${cursor}'.`);
      if (seen.size >= 8) throw new Error('At most eight SSH hops are supported.');
      seen.add(cursor);
      if (!Object.hasOwn(servers, cursor)) throw new Error(`Jump host '${cursor}' is not registered.`);
      cursor = servers[cursor].jump;
    }
  }
}

export function publicServer(server: ServerConfig): Record<string, unknown> {
  const { secret, passphraseSecret, hooks, startup, ...safe } = server;
  return { ...safe, credential: secret?.provider ?? (server.authType === 'password' ? 'prompt' : undefined),
    passphrase: passphraseSecret?.provider, hasHooks: Object.values(hooks).some(Boolean), hasStartup: Boolean(startup) };
}
