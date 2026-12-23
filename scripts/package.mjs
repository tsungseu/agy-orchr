import { zipSync, unzipSync } from 'fflate'
import { packageRelease, slug } from './release-tree.mjs'

const { count, size, hash } = await packageRelease(zipSync, unzipSync)
console.log('dist/' + slug + '.zip · ' + count + ' files · ' + size + ' bytes')
console.log('SHA-256 ' + hash)
