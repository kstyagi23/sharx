export class SharxError extends Error {
  constructor(message: string, readonly code = 'ERROR', readonly exitCode = 1) {
    super(message);
    this.name = 'SharxError';
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}
