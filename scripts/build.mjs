// A pure Node + WebAssembly toolchain also builds from freshly extracted
// archives on Windows systems that restrict new native executables.
import { build } from 'esbuild-wasm'
import { cpSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
const outdir = 'dist/agy-orchr'
mkdirSync(outdir, { recursive: true })
cpSync('plugin', outdir, { recursive: true, force: true })
const generated = await build({
  metafile: true,
  entryPoints: ['src/mcp.ts', 'src/hook.ts', 'src/worker.ts', 'src/status.ts'],
  outdir: outdir + '/runtime',
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  format: 'esm',
  target: 'node24',
  bundle: true,
  splitting: true,
  chunkNames: 'shared/[name]-[hash]',
  legalComments: 'none',
  banner: { js: '// Agy Orchr · ' + JSON.parse(readFileSync('package.json')).version + ' · Node 24+' },
})
const shared = outdir + '/runtime/shared/'
for (const name of readdirSync(shared)) {
  if (/^chunk-[A-Z0-9]{8}\.mjs$/.test(name) && !generated.metafile.outputs[shared + name])
    unlinkSync(shared + name)
}
console.log('Built ' + outdir)
