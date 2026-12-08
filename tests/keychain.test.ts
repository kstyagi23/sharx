import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { OSKeychain } from '../src/keychain.js';

test('Windows Credential Manager round-trip (isolated test account, cleaned up)', { skip: process.platform !== 'win32' }, async t => {
  const keychain = new OSKeychain(), account = `test-${randomUUID()}`, value = 'test-only-credential-"with-unicode-✓';
  t.after(async () => { await keychain.delete(account); });
  assert.equal(await keychain.get(account), null);
  await keychain.set(account, value);
  assert.equal(await keychain.get(account), value);
  await keychain.delete(account);
  assert.equal(await keychain.get(account), null);
});
