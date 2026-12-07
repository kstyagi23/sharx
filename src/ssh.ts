import { Client, ConnectConfig } from 'ssh2';
import * as fs from 'node:fs';
import type { ServerConfig } from './config';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildConnectConfig(server: ServerConfig): ConnectConfig {
  const cfg: ConnectConfig = {
    host: server.host,
    port: Number(server.port) || 22,
    username: server.username,
    readyTimeout: 10_000,
    keepaliveInterval: 10_000,
    keepaliveCountMax: 3,
  };

  if (server.authType === 'password' && server.password) {
    cfg.password = server.password;
  } else if (server.authType === 'key' && server.keyPath) {
    try {
      cfg.privateKey = fs.readFileSync(server.keyPath, 'utf-8');
    } catch {
      throw new Error(`Cannot read key file: ${server.keyPath}`);
    }
  }

  return cfg;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Quickly test an SSH connection.  Resolves on success, rejects on failure.
 */
export async function testConnection(server: ServerConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    const conn = new Client();

    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('Connection timed out'));
    }, 10_000);

    conn.on('ready', () => {
      clearTimeout(timer);
      conn.end();
      resolve();
    });

    conn.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    try {
      conn.connect(buildConnectConfig(server));
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

/**
 * Open a full interactive SSH shell, piping the local terminal to the remote
 * side.  The returned promise settles once the remote shell exits.
 */
export async function createInteractiveSession(
  server: ServerConfig,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const conn = new Client();

    conn.on('ready', () => {
      const cols = process.stdout.columns ?? 80;
      const rows = process.stdout.rows ?? 24;

      conn.shell(
        {
          term: process.env.TERM || 'xterm-256color',
          cols,
          rows,
        },
        (err, stream) => {
          if (err) {
            reject(err);
            return;
          }

          // ---------- raw mode ----------
          if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
          }

          // ---------- plumbing ----------
          process.stdin.pipe(stream);
          stream.pipe(process.stdout);
          stream.stderr.pipe(process.stderr);

          // ---------- window resize ----------
          const onResize = (): void => {
            const c = process.stdout.columns ?? 80;
            const r = process.stdout.rows ?? 24;
            stream.setWindow(r, c, 0, 0);
          };
          process.stdout.on('resize', onResize);

          // ---------- cleanup ----------
          const cleanup = (): void => {
            if (process.stdin.isTTY) {
              try {
                process.stdin.setRawMode(false);
              } catch {
                /* ignore */
              }
            }
            process.stdout.off('resize', onResize);
            conn.end();
          };

          stream.on('close', () => {
            cleanup();
            resolve();
          });

          stream.on('exit', () => {
            cleanup();
            resolve();
          });
        },
      );
    });

    conn.on('error', (err) => reject(err));

    try {
      conn.connect(buildConnectConfig(server));
    } catch (err) {
      reject(err);
    }
  });
}
