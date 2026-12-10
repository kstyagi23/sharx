import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function githubRepository(remote) {
  const match = /^(?:https:\/\/github\.com\/|git\+https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  if (!match || ['.', '..'].includes(match[2])) throw new Error('The origin remote must be a GitHub repository URL without credentials or query parameters.');
  return `${match[1]}/${match[2]}`;
}

function githubToken(repository) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) return token;
  const result = spawnSync('git', ['-c', 'credential.interactive=never', 'credential', 'fill'], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    input: `protocol=https\nhost=github.com\npath=${repository}.git\n\n`,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  });
  const password = result.status === 0 && result.stdout.split(/\r?\n/).find(line => line.startsWith('password='))?.slice(9);
  if (!password) throw new Error('Sign in with Git credential manager, or supply GH_TOKEN/GITHUB_TOKEN outside the repository. Repository admin and Pages write access are required.');
  return password;
}

export async function configurePages({ repository, token, siteURL, check = false, request = fetch }) {
  repository = githubRepository(`https://github.com/${repository}`);
  if (!token) throw new Error('GitHub authentication is required.');
  const url = new URL(siteURL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('The site URL must be an HTTPS URL without credentials, query parameters or fragments.');
  }
  const source = { branch: 'main', path: '/docs' };
  async function api(method, suffix, body, missing = false) {
    let response;
    try {
      response = await request(`https://api.github.com/repos/${repository}${suffix}`, {
        method,
        signal: AbortSignal.timeout(30_000),
        headers: {
          Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'sharx-pages-setup',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error('Unable to reach GitHub. Check your network connection.');
    }
    if (missing && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${method} ${suffix || '/repository'}. Check repository admin access and token permissions.`);
    return response.status === 204 ? undefined : response.json();
  }
  const [repo, pages] = await Promise.all([api('GET', ''), api('GET', '/pages', undefined, true)]);
  if (check) return { configured: !!pages, url: pages?.html_url ?? siteURL, source: pages?.source, status: pages?.status ?? 'not configured', changed: false };
  if (repo.permissions?.admin !== true) throw new Error('Repository admin access is required to configure GitHub Pages.');
  if (pages?.cname && url.hostname !== pages.cname) throw new Error('This repository already uses a custom Pages domain. Update the site URL to that domain before configuring it.');

  let changed = false;
  if (!pages) {
    await api('POST', '/pages', { build_type: 'legacy', source });
    changed = true;
  } else if (pages.build_type !== 'legacy' || pages.source?.branch !== source.branch || pages.source?.path !== source.path) {
    await api('PUT', '/pages', { build_type: 'legacy', source });
    changed = true;
  }
  if (repo.homepage !== siteURL) {
    await api('PATCH', '', { homepage: siteURL });
    changed = true;
  }
  return { configured: true, url: siteURL, source, changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { check: { type: 'boolean' } } });
  const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
  if (origin.error || origin.status !== 0) throw new Error('Set a GitHub origin remote before configuring Pages.');
  const repository = githubRepository(origin.stdout);
  const result = await configurePages({
    repository, token: githubToken(repository), siteURL: process.env.SHARX_SITE_URL ?? metadata.homepage, check: values.check,
  });
  if (values.check) console.log(JSON.stringify(result, null, 2));
  else console.log(`GitHub Pages ${result.changed ? 'configured' : 'already configured'}: ${result.url}\nSource: main /docs. GitHub deploys committed files; this command does not commit or push.`);
}
