import { run } from './utils.js';
import { SharxError } from './errors.js';

export interface Keychain {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

// All secret material is sent through stdin, never command-line arguments.
const windowsScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SharxCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Credential {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool Read(string target, uint type, uint flags, out IntPtr ptr);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool Write(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool Delete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr ptr);
  public static string Get(string target) {
    IntPtr ptr;
    if (!Read(target, 1, 0, out ptr)) {
      if (Marshal.GetLastWin32Error() == 1168) return null;
      throw new InvalidOperationException("Credential read failed.");
    }
    try {
      var c = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
      return Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize / 2);
    } finally { CredFree(ptr); }
  }
  public static void Set(string target, string value) {
    byte[] bytes = Encoding.Unicode.GetBytes(value);
    if (bytes.Length > 2400) throw new InvalidOperationException("Credential is too large.");
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var c = new Credential { Type=1, TargetName=target, UserName="Sharx", Persist=2,
        CredentialBlob=blob, CredentialBlobSize=(uint)bytes.Length };
      if (!Write(ref c, 0)) throw new InvalidOperationException("Credential write failed.");
    } finally { Marshal.FreeHGlobal(blob); Array.Clear(bytes, 0, bytes.Length); }
  }
  public static void Remove(string target) {
    if (!Delete(target, 1, 0) && Marshal.GetLastWin32Error() != 1168)
      throw new InvalidOperationException("Credential delete failed.");
  }
}
'@
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$target = 'Sharx/' + $request.account
if ($request.operation -eq 'get') {
  $result = [SharxCredentials]::Get($target)
  if ($null -eq $result) { [Console]::Out.Write('null') }
  else { [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress)) }
} elseif ($request.operation -eq 'set') {
  [SharxCredentials]::Set($target, $request.value)
} elseif ($request.operation -eq 'delete') { [SharxCredentials]::Remove($target) }
`;

export class OSKeychain implements Keychain {
  private check(account: string): void {
    if (!/^[a-zA-Z0-9._-]+$/.test(account)) throw new SharxError('Invalid credential account.', 'CONFIG', 8);
  }
  async get(account: string): Promise<string | null> {
    this.check(account);
    let result: string;
    if (process.platform === 'win32') {
      result = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript],
        { input: JSON.stringify({ operation: 'get', account }) }));
      if (result === null) return null;
    } else if (process.platform === 'darwin') {
      // security uses exit 44 for an absent item; treat other failures as unavailable.
      try { result = (await run('security', ['find-generic-password', '-s', 'Sharx', '-a', account, '-w'])).trim(); }
      catch (error) { if ((error as Error).message.includes('exit 44')) return null; throw error; }
    } else {
      try { result = (await run('secret-tool', ['lookup', 'application', 'sharx', 'account', account])).trim(); }
      catch (error) { if ((error as Error).message.includes('exit 1')) return null; throw error; }
      if (!result) return null;
    }
    return Buffer.from(result, 'base64').toString('utf8');
  }
  async set(account: string, value: string): Promise<void> {
    this.check(account);
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript],
        { input: JSON.stringify({ operation: 'set', account, value: encoded }) });
    } else if (process.platform === 'darwin') {
      // Interactive command mode keeps the password out of the process list.
      await run('security', ['-i'], { input: `add-generic-password -U -s Sharx -a ${account} -w ${encoded}\nquit\n` });
      if (await this.get(account) !== value) throw new SharxError('Keychain did not save the credential.', 'KEYCHAIN', 3);
    } else {
      await run('secret-tool', ['store', '--label=Sharx', 'application', 'sharx', 'account', account], { input: encoded });
    }
  }
  async delete(account: string): Promise<void> {
    this.check(account);
    if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript],
        { input: JSON.stringify({ operation: 'delete', account }) });
    } else if (process.platform === 'darwin') {
      await run('security', ['delete-generic-password', '-s', 'Sharx', '-a', account]).catch(() => {});
    } else {
      await run('secret-tool', ['clear', 'application', 'sharx', 'account', account]).catch(() => {});
    }
  }
}
