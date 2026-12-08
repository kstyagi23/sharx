# Sharx landing page

A small static site: white by default, optional persistent dark mode, self-hosted Geist/Geist Mono, an illustrated SSH session, copyable workflow examples and a three-step install flow. Selecting a build updates both the download and its platform-specific PATH commands. A readable guide covers the rest. No client framework, analytics, cookies or external font requests.

```sh
npm ci
npm run build:site
```

Open `site/dist/index.html`, or deploy the contents of `site/dist/` on any static host. `site/dist/` is generated and intentionally not committed.

## Deployment / SEO

Set `SHARX_SITE_URL` to the **real HTTPS deployment URL**, including any subpath, before building. This enables absolute canonical URLs, Open Graph/Twitter image URLs and `sitemap.xml`. Without it, those URLs are intentionally omitted—never replaced with a made-up domain.

Optional:

- `SHARX_REPO_URL`: the real repository URL, for the Source link.
- `SHARX_DOWNLOAD_BASE`: the real release-asset base URL. Use a version-specific directory containing the standard build filenames, `SHA256SUMS`, and the Node tarball.

For PowerShell:

```powershell
$env:SHARX_SITE_URL = 'https://YOUR-ACTUAL-DOMAIN/'
npm run build:site
```

With no download base, the builder copies existing `dist/binaries/` files and `dist/sharx-<version>.tgz` into `site/dist/downloads/`. On a fresh checkout, generate them first:

```sh
npm run build
npm run build:all
npm pack --ignore-scripts --pack-destination dist
npm run build:site
```

Build without local release files using `npm run build:site -- --no-downloads`. Missing files are not advertised. There is no `npm install -g sharx` claim because this package is not publicly published.

The build provides semantic/server-rendered HTML, unique page titles/descriptions, SoftwareApplication/TechArticle JSON-LD, a 1200×630 PNG social card, SVG favicon, font preloading, robots.txt, canonical URLs, a sitemap, noindex 404 page and optional static-host security headers (`_headers`, supported by Netlify/Cloudflare Pages).

The guide/security pages are generated from the existing project documentation. Geist font licenses ship with the output. Browser scripting is limited to theme preference, copy buttons and selecting a download with matching setup commands. Without JavaScript, the default build and its commands remain available, along with direct links to every build. Reduced-motion settings, visible keyboard focus, labels and live copy feedback are included.

## Checks

```sh
npm run test:site
npm test
```

Actual search rankings depend on the deployed domain, hosting, content and links. Configure the real URL, verify the live site's HTTPS/status codes and submit its sitemap before launch.
