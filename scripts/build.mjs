// A pure Node + WebAssembly toolchain also builds from freshly extracted
// archives on Windows systems that restrict new native executables.
import { build } from 'esbuild-wasm'
import { buildRelease, entryPoints, root, slug } from './release-tree.mjs'

function compile(outdir, version) {
  return build({
    absWorkingDir: root,
    write: false,
    metafile: true,
    entryPoints,
    outdir,
    outExtension: { '.js': '.mjs' },
    platform: 'node',
    format: 'esm',
    target: 'node24',
    bundle: true,
    splitting: true,
    chunkNames: 'shared/[name]-[hash]',
    legalComments: 'none',
    banner: { js: '// Agy Orchr · ' + version + ' · Node 24+' },
  })
}

await buildRelease(compile)
console.log('Built dist/' + slug)
