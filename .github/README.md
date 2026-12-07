# Repository automation

The project branch is `main`. All workflows check the whole codebase, with no
file-path exclusions. Generated files in `dist/` are CI artifacts, not Git files.

## Verification

`workflows/verify.yml` runs on pushes to `main`, pull requests targeting `main`,
manual runs, and calls from the release workflow:

- Node 22: Linux, Windows, and macOS; Node 24: Linux.
- Locked installs, strict type checking, unit/local SSH integration tests, and
  the compiled Node CLI.
- Native standalone builds and executable smoke tests on each operating system.
- High/critical dependency vulnerability checks.
- GitHub Actions, JavaScript, Bash, and PowerShell script validation.

These checks use `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, and
`npm run build:binary`. Tests need no real SSH server, cloud login, or user secrets.

`workflows/codeql.yml` scans JavaScript and TypeScript with extended security
queries on pushes, pull requests, and weekly. Enable GitHub code scanning when
publishing the repository; private repositories require the appropriate GitHub
Code Security entitlement.

Actions are pinned to commit SHAs. Bun is pinned to 1.4.2. Dependabot opens weekly
npm and Actions update pull requests against `main`.

## Releases

Push an existing `v<package-version>` tag, or manually run the release workflow
with that tag. The tag must exist and match `package.json`. The workflow verifies
the tag's exact commit, runs `npm run build:all`, checks all required targets and
SHA-256 hashes, and publishes binaries plus `SHA256SUMS` to GitHub Releases.
Prerelease tags create prereleases. Existing releases are never overwritten.

Only the publishing job receives write access, via the built-in `GITHUB_TOKEN`.
Pull request jobs receive no release credentials. Windows ARM64 is published only
if the pinned Bun runtime supports that target; it is never mislabeled as x64.

When a remote repository is created, select `main` as its default branch and
protect it with the Verification jobs and CodeQL as required checks. Repository
settings cannot be configured until that remote exists.
