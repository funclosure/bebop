// A project's icon from its brand folder (hub/icons.ts brandIcon): the mark chosen on purpose,
// tried before an Xcode icon set or a web favicon.
import { test, expect } from 'bun:test'
import { mkdtempSync as mkdtemp, mkdirSync, writeFileSync, renameSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { brandIcon, xcodeIcon, iconResolver, ICON_SOURCES } from '../hub/icons'
import { encodePng } from '../hub/raster'

const mkdtempSync = (p: string) => realpathSync(mkdtemp(p)) // the resolver works on real paths (/private/var/…)
const png = (side: number) => encodePng(new Uint8Array(side * side * 4), side, side)
const put = (root: string, rel: string, data: string | Uint8Array) => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), data)
}
const appIconSet = (root: string, rel: string) => {
  put(root, `${rel}/Contents.json`, JSON.stringify({ images: [{ filename: 'icon-1024.png', size: '1024x1024', idiom: 'universal' }] }))
  put(root, `${rel}/icon-1024.png`, png(32))
}
/** A resolver whose "sips" only notes which image it was given. */
function resolver(root: string) {
  const given: string[] = []
  const ic = iconResolver({
    cacheDir: join(root, '.cache'), roots: [root],
    run: async argv => { given.push(argv[argv.length - 3]); writeFileSync(argv[argv.length - 1], 'png'); return { code: 0, stdout: '', stderr: '' } },
  })
  return { given, resolve: ic.resolve }
}

test('brand: the default look, largest first; dark, tinted and clear ones are passed over', () => {
  const d = mkdtempSync(join(tmpdir(), 'brand-'))
  expect(brandIcon.find(d)).toBeNull()
  put(d, 'brand/README.md', 'the mark')
  put(d, 'brand/wordmark.png', png(64))                // no "icon" in the name
  put(d, 'brand/icon/kite-icon-dark-1024.png', png(64)) // larger, but another look
  put(d, 'brand/icon/kite-icon-tinted-1024.png', png(64))
  put(d, 'brand/icon/kite-icon-clear.png', png(64))
  put(d, 'brand/icon/kite-icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
  put(d, 'brand/icon/kite-icon-broken.png', 'not a png')
  expect(brandIcon.find(d)).toBeNull() // nothing usable yet
  put(d, 'brand/icon/kite-icon-256.png', png(16))
  put(d, 'brand/icon/kite-icon-1024.png', png(32))
  expect(brandIcon.find(d)).toBe(join(d, 'brand/icon/kite-icon-1024.png'))
  // brand/ itself when brand/icon/ has nothing to show.
  const e = mkdtempSync(join(tmpdir(), 'brand-'))
  put(e, 'brand/icon/notes.txt', 'later')
  put(e, 'brand/AppIcon.png', png(16))
  expect(brandIcon.find(e)).toBe(join(e, 'brand/AppIcon.png'))
  // A word that only contains "dark" isn't another look.
  put(e, 'brand/darkroom-icon.png', png(32))
  expect(brandIcon.find(e)).toBe(join(e, 'brand/darkroom-icon.png'))
})

test('brand comes first; a project without one still gets its Xcode icon', async () => {
  expect(ICON_SOURCES[0]).toBe(brandIcon)
  expect(ICON_SOURCES.indexOf(xcodeIcon)).toBe(1)
  const root = mkdtempSync(join(tmpdir(), 'brand-root-'))
  const app = join(root, 'Projects/Pocket')
  appIconSet(app, 'ios/Pocket/Assets.xcassets/AppIcon.appiconset')
  const r = resolver(root)
  expect(await r.resolve(app)).toMatch(/^[0-9a-f]{24}\.png$/)
  expect(r.given).toEqual([join(app, 'ios/Pocket/Assets.xcassets/AppIcon.appiconset/icon-1024.png')])
  // A brand folder with only other looks in it doesn't hide the Xcode icon either.
  const other = join(root, 'Projects/Lamp')
  appIconSet(other, 'Lamp/Assets.xcassets/AppIcon.appiconset')
  put(other, 'brand/icon/lamp-icon-dark-1024.png', png(32))
  expect(await r.resolve(other)).not.toBeNull()
  expect(r.given[1]).toBe(join(other, 'Lamp/Assets.xcassets/AppIcon.appiconset/icon-1024.png'))
})

test('an app whose icon moved to an Icon Composer bundle shows its brand mark, not the test app\'s icon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'brand-root-'))
  const app = join(root, 'Projects/kite')
  // The main app: only an .icon bundle (layers + icon.json), which the hub can't draw.
  put(app, 'ios/Kite/AppIcon.icon/icon.json', '{"groups":[]}')
  put(app, 'ios/Kite/AppIcon.icon/Assets/layer-1.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
  put(app, 'ios/Kite/Assets.xcassets/Contents.json', '{}')
  // A test app beside it still has an asset-catalog icon set.
  appIconSet(app, 'ios/KiteProbe/Assets.xcassets/AppIcon.appiconset')
  put(app, 'brand/README.md', 'the mark')
  put(app, 'brand/icon/kite-icon-1024.png', png(32))
  put(app, 'brand/icon/kite-icon-dark-1024.png', png(32))
  put(app, 'brand/icon/kite-icon-tinted-1024.png', png(32))
  put(app, 'brand/icon/kite-icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
  const r = resolver(root)
  const withBrand = await r.resolve(app)
  expect(r.given).toEqual([join(app, 'brand/icon/kite-icon-1024.png')])
  // Before the brand source this layout fell through to the test app's icon.
  renameSync(join(app, 'brand'), join(app, 'brand-off'))
  const without = await r.resolve(app)
  expect(r.given[1]).toBe(join(app, 'ios/KiteProbe/Assets.xcassets/AppIcon.appiconset/icon-1024.png'))
  expect(without).not.toBe(withBrand)
})
