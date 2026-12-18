import fs from 'node:fs'
import { statusText } from './line.ts'
try {
  process.stdout.write(statusText(JSON.parse(fs.readFileSync(0, 'utf8'))))
} catch {
  process.stdout.write('')
}
