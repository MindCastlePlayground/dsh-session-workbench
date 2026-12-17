import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('published plugin icon is a PNG within the metadata size limit', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const iconPath = pkg.exports['./icon']
  assert.equal(typeof iconPath, 'string')
  assert.ok(iconPath.startsWith('./'))
  assert.ok(pkg.files.includes(iconPath.slice(2)), 'icon must be included in the package files')
  const icon = await readFile(new URL(`../${iconPath.slice(2)}`, import.meta.url))
  assert.ok(icon.length > 0 && icon.length <= 256 * 1024, 'icon must be at most 256 KiB')
  assert.deepEqual(icon.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
})
