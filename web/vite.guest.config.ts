import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { guestServiceWorker } from './guest/service-worker.ts';
import { build, defineConfig, type Plugin, type Rollup } from 'vite';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';

const web = fileURLToPath(new URL('.', import.meta.url));
const output = resolve(web, 'guest-dist');
const { version } = JSON.parse(readFileSync(resolve(web, 'package.json'), 'utf8'));
const fonts = ['playfair-display', 'cormorant-garamond', 'great-vibes', 'sacramento', 'jost'];

/** The service worker's Background Sync handler, bundled on its own into one self-contained script
 *  (a worker cannot import the page's chunks). Audited like the page bundle: browser modules from
 *  guest/ and src/lib/ only. */
async function uploadSyncScript(): Promise<string> {
  const out = await build({
    configFile: false, logLevel: 'warn', publicDir: false, envDir: false,
    resolve: { alias: { $lib: resolve(web, 'src/lib') } },
    build: {
      write: false, minify: true, sourcemap: false, emptyOutDir: false,
      lib: { entry: resolve(web, 'guest/upload-sync.ts'), formats: ['iife'], name: 'snapdiniUploadSync', fileName: () => 'upload-sync.js' },
    },
  }) as Rollup.RollupOutput | Rollup.RollupOutput[];
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output).filter((o): o is Rollup.OutputChunk => o.type === 'chunk');
  if (chunks.length !== 1) throw new Error(`Upload sync bundle: expected one chunk, got ${chunks.length}`);
  for (const id of Object.keys(chunks[0].modules)) {
    const path = id.replaceAll('\\', '/');
    if (!path.startsWith(`${web}guest/`) && !path.startsWith(`${web}src/lib/`)) throw new Error(`Non-guest module in upload sync bundle: ${id}`);
  }
  return chunks[0].code;
}

function guestOnly(): Plugin {
  return {
    name: 'guest-only-artifact',
    enforce: 'pre',
    transform(source, id) {
      // Shared styles normally use the site's root fonts. The independently served artifact
      // carries its own allowlisted copies, so its assets never depend on a working origin.
      if (id === resolve(web, 'src/app.css')) return source.replaceAll('/fonts/', '/guest/fonts/');
    },
    async generateBundle(_options, bundle) {
      let modules = 0;
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        for (const id of Object.keys(item.modules)) {
          modules++;
          const path = id.replaceAll('\\', '/');
          const local = path.startsWith(web) && !path.includes('/node_modules/');
          const allowed = path.startsWith(`${web}guest/`) || path.startsWith(`${web}src/lib/`) || path === `${web}src/app.css`;
          if ((local && !allowed) || /\/(?:server|routes)\/|\/(?:admin|siteadmin)[^/]*\.|\$env\/|(?:^|\/)\.env(?:\.|$)/i.test(path)) {
            throw new Error(`Non-guest module in static artifact: ${id}`);
          }
        }
      }
      const files = Object.keys(bundle);
      const background = await uploadSyncScript();
      const hash = createHash('sha256');
      for (const item of Object.values(bundle)) hash.update(item.type === 'chunk' ? item.code : item.source);
      hash.update(background);   // an uploader-only change is still a new release
      for (const name of fonts) hash.update(readFileSync(resolve(web, `static/fonts/${name}.woff2`)));
      hash.update(readFileSync(resolve(web, 'static/icon.svg')));
      const fingerprint = hash.digest('hex').slice(0, 16);
      const assets = [...files.map(name => `/guest/${name}`), ...fonts.map(name => `/guest/fonts/${name}.woff2`), '/guest/icon.svg'];
      this.emitFile({ type: 'asset', fileName: 'release.json', source: JSON.stringify({ version, fingerprint }) });
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: guestServiceWorker(fingerprint, assets, background) });
      console.info(`Guest artifact audited: ${modules} browser modules; no routes/server/env modules.`);
    },
    closeBundle() {
      mkdirSync(resolve(output, 'fonts'), { recursive: true });
      for (const name of fonts) copyFileSync(resolve(web, `static/fonts/${name}.woff2`), resolve(output, `fonts/${name}.woff2`));
      copyFileSync(resolve(web, 'static/icon.svg'), resolve(output, 'icon.svg'));
    },
  };
}

export default defineConfig({
  root: resolve(web, 'guest'),
  base: '/guest/',
  // Never copy the whole site static directory or load .env files into this dedicated build.
  publicDir: false,
  envDir: false,
  plugins: [svelte({ configFile: false, preprocess: vitePreprocess() }), guestOnly()],
  define: { __GUEST_BUILD_VERSION__: JSON.stringify(`${version}-guest`) },
  resolve: {
    alias: {
      $lib: resolve(web, 'src/lib'),
      '$app/navigation': resolve(web, 'guest/shims/navigation.ts'),
      '$app/environment': resolve(web, 'guest/shims/environment.ts'),
    },
  },
  build: { outDir: output, emptyOutDir: true, sourcemap: false },
});
