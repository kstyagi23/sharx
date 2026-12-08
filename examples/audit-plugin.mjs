// Explicitly approved, local-only audit plugin. No remote command or secret is logged.
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export default {
  hooks: {
    'post-disconnect': async context => {
      await appendFile(path.join(os.homedir(), '.sharx-audit.jsonl'), JSON.stringify({
        at: new Date().toISOString(), name: context.name, operation: context.operation,
      }) + '\n', { mode: 0o600 });
    },
  },
};
