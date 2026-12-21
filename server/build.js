// Bundles the chat widget into one self-contained HTML file (dist/widget.html).
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('.', import.meta.url);
const { outputFiles } = await build({
  entryPoints: [new URL('widget/widget.js', dir).pathname],
  bundle: true, minify: true, write: false, format: 'iife', target: 'es2022',
  legalComments: 'none'
});
const js = outputFiles[0].text.replaceAll('</script', '<\\/script');
const css = readFileSync(new URL('widget/widget.css', dir), 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><main id="root"></main><script>${js}</script></body></html>`;
mkdirSync(new URL('dist', dir), { recursive: true });
writeFileSync(new URL('dist/widget.html', dir), html);
// Same icon as the app, for assistants that show one
copyFileSync(new URL('../public/pwa-512x512.png', dir), new URL('dist/icon.png', dir));
console.log(`dist/widget.html ${(html.length / 1024).toFixed(0)} KB`);
