import type { BunPlugin } from 'bun';

const target = process.argv[2];
const outfile = process.argv[3];
if (!target || !outfile || !/^bun-(?:windows|linux|darwin)-(?:x64|arm64)(?:-baseline)?(?:-musl)?$/.test(target)) {
  throw new Error('Usage: bun scripts/compile.ts bun-PLATFORM-ARCH[-baseline][-musl] OUTFILE');
}

// Optional native addons must not be bundled for the build host or resolved
// from the caller's node_modules at runtime. SSH2 catches these errors and uses
// its supported pure-JS implementation with the runtime's built-in crypto.
const pureSSH: BunPlugin = {
  name: 'sharx-standalone-native-boundary',
  setup(builder) {
    builder.onResolve({ filter: /^(?:cpu-features|.*\.node)$/ }, args => ({
      path: args.path, namespace: 'sharx-native-disabled',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'sharx-native-disabled' }, () => ({
      contents: "throw new Error('Optional native addon disabled in Sharx standalone');",
      loader: 'js',
    }));
  },
};

const result = await Bun.build({
  entrypoints: ['./src/index.ts'], target: 'bun', minify: true, plugins: [pureSSH],
  compile: {
    target: target as Bun.Build.CompileTarget, outfile,
    autoloadDotenv: false, autoloadBunfig: false, autoloadPackageJson: false, autoloadTsconfig: false,
  },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exitCode = 1;
} else console.log(`Compiled ${outfile} (${target}).`);
