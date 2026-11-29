/** Committed install icon dimensions and the generator's SVG crop and safe-zone scale. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_ICON_VARIANTS, FAVICON_SIZES, FAVICON_SOURCE, ICON_OUTPUT_DIRECTORY, MASKABLE_ARTWORK_SCALE, TILE_SOURCE,
  maskableDocument, renderFavicons, roundedDocument, tileDocument,
} from '../scripts/render-app-icons.ts'
import { pngSize } from './png-size.ts'

describe('web install icons', () => {
  it('ships the helmet logo as a transparent PNG and a multi-size ICO', async () => {
    const generated = await renderFavicons(await readFile(FAVICON_SOURCE))
    expect(await readFile(join(ICON_OUTPUT_DIRECTORY, 'favicon.png'))).toEqual(generated.png)
    const ico = await readFile(join(ICON_OUTPUT_DIRECTORY, 'favicon.ico'))
    expect(ico).toEqual(generated.ico)
    expect(pngSize(generated.png)).toEqual([32, 32])
    const { default: sharp } = await import('sharp')
    const { data, info } = await sharp(generated.png).raw().toBuffer({ resolveWithObject: true })
    expect(info.channels).toBe(4)
    expect([0, 31, 31 * 32, 32 * 32 - 1].map(pixel => data[pixel * 4 + 3])).toEqual([0, 0, 0, 0])
    expect([...ico.subarray(0, 6)]).toEqual([0, 0, 1, 0, 3, 0])
    let expectedOffset = 6 + FAVICON_SIZES.length * 16
    for (const [index, size] of FAVICON_SIZES.entries()) {
      const entry = 6 + index * 16
      expect([ico[entry], ico[entry + 1]]).toEqual([size, size])
      expect(ico.readUInt16LE(entry + 4)).toBe(1)
      expect(ico.readUInt16LE(entry + 6)).toBe(32)
      const offset = ico.readUInt32LE(entry + 12)
      const length = ico.readUInt32LE(entry + 8)
      expect(offset).toBe(expectedOffset)
      expect(pngSize(ico.subarray(offset, offset + length))).toEqual([size, size])
      expectedOffset += length
    }
    expect(expectedOffset).toBe(ico.length)
    const index = await readFile(new URL('../index.html', import.meta.url), 'utf8')
    expect(index).toContain('<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="16x16 32x32 48x48" />')
    expect(index).not.toContain('href="/favicon.svg"')
    expect(index).not.toContain('href="/favicon-dark.svg"')
  })

  it('ships every declared variant at its declared edge', async () => {
    for (const variant of APP_ICON_VARIANTS) {
      expect(pngSize(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file))))
        .toEqual([variant.size, variant.size])
    }
  })

  it('crops the desktop shadow and scales only the maskable artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const tile = tileDocument(source)
    const maskable = maskableDocument(source)
    expect(tile).toContain('viewBox="40 32 1024 1024"')
    expect(tile).not.toContain('<g filter="url(#filter0_d_1637_371)">')
    expect(tile).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(tile).toContain('<g filter="url(#filter1_ddi_1637_371)">')
    expect(tile).toContain(source.match(/<path\b[^>]*>/u)![0])
    expect(tile).toContain(source.match(/<defs>[\s\S]*<\/defs>/u)![0])
    expect(maskable).toContain(`transform="translate(552 544) scale(${MASKABLE_ARTWORK_SCALE}) translate(-552 -544)"`)
  })

  it('rounds the full tile with the macOS corner geometry and unscaled artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const rounded = roundedDocument(source)
    const macos = await readFile(new URL('../../desktop/resources/icon-macos.svg', import.meta.url), 'utf8')
    expect(rounded).toContain('viewBox="40 32 1024 1024"')
    expect(rounded).toContain('<g clip-path="url(#install-tile-clip)">')
    expect(rounded).toContain('<clipPath id="install-tile-clip"><rect x="40" y="32" width="1024" height="1024" rx="230"/></clipPath>')
    expect(rounded).not.toContain('<g filter="url(#filter0_d_1637_371)">')
    expect(rounded).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(rounded).toContain(source.match(/<path\b[^>]*>/u)![0])
    expect(rounded).toContain('<g filter="url(#filter1_ddi_1637_371)">')
    const corner = rounded.match(/<clipPath\b[^>]*><rect\b[^>]*\brx="([^"]+)"/u)![1]
    const tileRects = [...macos.matchAll(/<rect\b[^>]*\bwidth="1024"[^>]*\bheight="1024"[^>]*>/gu)]
    expect(tileRects).toHaveLength(3)
    expect(tileRects.map(rect => rect[0].match(/\brx="([^"]+)"/u)?.[1]))
      .toEqual([corner, corner, corner])
  })

  it('clips the tile when another group precedes it', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const precedingGroup = '<g><rect width="1" height="1"/></g>'
    const rounded = roundedDocument(source.replace(
      '<g filter="url(#filter0_d_1637_371)">',
      `${precedingGroup}<g filter="url(#filter0_d_1637_371)">`,
    ))
    expect(rounded).toContain(`${precedingGroup}<g clip-path="url(#install-tile-clip)">`)
  })

  it('preserves attributes on the source definitions', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    expect(roundedDocument(source.replace('<defs>', '<defs id="tile-definitions">')))
      .toContain('<defs id="tile-definitions"><clipPath id="install-tile-clip">')
  })

  it('rejects a source without the definitions needed by the rounded tile', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    expect(() => roundedDocument(source.replace(/<defs>[\s\S]*<\/defs>/u, '')))
      .toThrow(/no definitions element/)
  })

  it('rejects non-PNG bytes and incomplete image headers', () => {
    expect(() => pngSize(Buffer.from('<svg/>'))).toThrow(/PNG IHDR/)
    expect(() => pngSize(Buffer.alloc(33))).toThrow(/PNG IHDR/)
  })

  it('fails loudly on a source without the tile it transforms', () => {
    expect(() => tileDocument('')).toThrow(/no root element/)
    expect(() => tileDocument('<svg></svg>')).toThrow(/no shadowed tile group/)
    expect(() => maskableDocument('<svg><g filter="url(#filter0_d_1637_371)"></g></svg>'))
      .toThrow(/no artwork group/)
  })
})
