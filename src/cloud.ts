import { z } from 'zod';
import { serverSchema, type ServerConfig } from './types.js';
import { run } from './utils.js';
import type { Runner } from './secrets.js';

export type ScanOptions = { region?: string; profile?: string; project?: string; private?: boolean; username: string; key?: string; includeStopped?: boolean };
export type Discovery = { servers: Record<string, ServerConfig>; warnings: string[] };
function alias(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64) || 'server';
}
function put(data: Discovery, name: string, host: string | undefined, options: ScanOptions, tags: string[]): void {
  if (!host) { data.warnings.push(`${name}: no ${options.private ? 'private' : 'public'} IP; skipped.`); return; }
  let key = alias(name), suffix = 1;
  while (Object.hasOwn(data.servers, key)) key = `${alias(name).slice(0, 58)}-${suffix++}`;
  data.servers[key] = serverSchema.parse({ host, username: options.username, authType: options.key ? 'key' : 'agent', keyPath: options.key, tags });
}
const awsSchema = z.object({ Reservations: z.array(z.object({ Instances: z.array(z.object({
  InstanceId: z.string(), PublicIpAddress: z.string().optional(), PrivateIpAddress: z.string().optional(),
  State: z.object({ Name: z.string() }).optional(), Tags: z.array(z.object({ Key: z.string(), Value: z.string() })).optional(),
})) })) });
const gcpSchema = z.array(z.object({
  name: z.string(), status: z.string().optional(), zone: z.string().optional(),
  networkInterfaces: z.array(z.object({ networkIP: z.string().optional(), accessConfigs: z.array(z.object({ natIP: z.string().optional() })).optional() })).optional(),
}));
export function parseAWS(value: unknown, options: ScanOptions): Discovery {
  const data: Discovery = { servers: {}, warnings: [] };
  for (const reservation of awsSchema.parse(value).Reservations) for (const instance of reservation.Instances) {
    if (!options.includeStopped && instance.State?.Name !== 'running') continue;
    const name = instance.Tags?.find(t => t.Key === 'Name')?.Value || instance.InstanceId;
    put(data, `aws-${name}`, options.private ? instance.PrivateIpAddress : instance.PublicIpAddress, options, ['aws']);
  }
  return data;
}
export function parseGCP(value: unknown, options: ScanOptions): Discovery {
  const data: Discovery = { servers: {}, warnings: [] };
  for (const instance of gcpSchema.parse(value)) {
    if (!options.includeStopped && instance.status !== 'RUNNING') continue;
    const network = instance.networkInterfaces?.[0];
    put(data, `gcp-${instance.name}`, options.private ? network?.networkIP : network?.accessConfigs?.[0]?.natIP, options, ['gcp']);
  }
  return data;
}
export async function scanCloud(provider: 'aws' | 'gcp', options: ScanOptions, runner: Runner = run): Promise<Discovery> {
  if (provider === 'aws') {
    const args = ['ec2', 'describe-instances', '--output', 'json', '--no-cli-pager'];
    if (options.region) args.push('--region', options.region);
    if (options.profile) args.push('--profile', options.profile);
    const raw = await runner('aws', args, { timeout: 120_000, env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' } });
    return parseAWS(JSON.parse(raw), options);
  }
  const args = ['compute', 'instances', 'list', '--format=json', '--quiet'];
  if (options.project) args.push('--project', options.project);
  const raw = await runner(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', args, { timeout: 120_000 });
  return parseGCP(JSON.parse(raw), options);
}
