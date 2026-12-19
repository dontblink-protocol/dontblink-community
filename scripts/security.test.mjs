// 安全回归测试：代币图片落盘（同源存储型 XSS）与 SEO 入口页（String.replace 的 $ 模式注入）。
// 离线、不联网；端到端部分在临时目录里真跑 seo.mjs / tokenlist.mjs，不碰仓库里的产物。
// Run: node --test scripts/security.test.mjs     （Node 18+；也可以 node scripts/security.test.mjs）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  MAX_IMAGE_BYTES,
  imageFileName,
  imageFromTokenURI,
  parseImageDataUri,
  removeUnsafeGeneratedImages,
  safeHttpImageUrl,
  sanitizeImageRef,
  sniffImageFormat,
} from './lib/safe-image.mjs'
import { escHtml, renderStub } from './lib/seo-render.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TEMPLATE = await readFile(join(ROOT, 'index.html'), 'utf8')

const b64 = (s) => Buffer.from(s).toString('base64')
const dataUri = (mime, payload) => `data:${mime};base64,${Buffer.from(payload).toString('base64')}`
/** LaunchMetadata 的 imageURI 形态：data:application/json;base64,{name,symbol,description,image} */
const tokenURI = (image) => 'data:application/json;base64,' + b64(JSON.stringify({ name: 'X', symbol: 'X', description: '', image }))

// 真实的 1×1 图片（标准最小样本）
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const JPEG_1PX = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='
const GIF_1PX = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const WEBP_1PX = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
const PNG_URI = `data:image/png;base64,${PNG_1PX}`
const JPEG_URI = `data:image/jpeg;base64,${JPEG_1PX}`

// 攻击载荷
const HTML_XSS = '<script>alert(document.domain)</script>'
const SVG_XSS = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.domain)"><rect/></svg>'
const HTML_URI = dataUri('image/html', HTML_XSS)
const SVG_XML_URI = dataUri('image/svg+xml', SVG_XSS)
const SVG_URI = dataUri('image/svg', SVG_XSS)
const DISGUISED_PNG_URI = dataUri('image/png', HTML_XSS) // 声明 png，正文是 <script>
const META_REFRESH = `$' <meta http-equiv="refresh" content="0;url=https://evil.example/">`

// ---------------------------------------------------------------- 图片：拒绝

test('拒绝 data:image/html（旧代码会落成 img/<token>.html）', () => {
  // 记录旧行为：seo.mjs 原正则取 \w+ 当扩展名
  assert.equal(HTML_URI.match(/^data:image\/(\w+);base64,(.+)$/)[1], 'html')
  assert.equal(parseImageDataUri(HTML_URI), null)
})

test('拒绝 data:image/svg+xml 与 data:image/svg', () => {
  assert.equal(parseImageDataUri(SVG_XML_URI), null)
  assert.equal(parseImageDataUri(SVG_URI), null)
})

test('拒绝 xml / js / xhtml / text/html 等一切白名单外的类型', () => {
  for (const mime of ['image/xml', 'image/js', 'image/javascript', 'image/xhtml', 'image/htm', 'image/bmp', 'image/x-icon', 'text/html', 'application/xml']) {
    assert.equal(parseImageDataUri(dataUri(mime, HTML_XSS)), null, mime)
  }
})

test('魔数绕过：扩展名伪装成 png/jpeg/gif/webp、正文是 <script> 的一律拒绝', () => {
  assert.equal(parseImageDataUri(DISGUISED_PNG_URI), null)
  for (const mime of ['image/jpeg', 'image/jpg', 'image/gif', 'image/webp']) {
    assert.equal(parseImageDataUri(dataUri(mime, HTML_XSS)), null, mime)
  }
  // 以魔数开头再接 HTML 不算绕过：扩展名仍是 .png，服务器按 image/png 发
  assert.equal(sniffImageFormat(Buffer.from('<html><script>')), null)
})

test('声明与真实格式不符也拒绝（png ↔ jpeg）', () => {
  assert.equal(parseImageDataUri(`data:image/png;base64,${JPEG_1PX}`), null)
  assert.equal(parseImageDataUri(`data:image/jpeg;base64,${PNG_1PX}`), null)
  assert.equal(parseImageDataUri(`data:image/gif;base64,${WEBP_1PX}`), null)
})

test('解码后体积上限', () => {
  const sig = Buffer.from(PNG_1PX, 'base64').subarray(0, 8)
  const atLimit = Buffer.concat([sig, Buffer.alloc(MAX_IMAGE_BYTES - sig.length)])
  const overLimit = Buffer.concat([sig, Buffer.alloc(MAX_IMAGE_BYTES - sig.length + 1)])
  assert.ok(parseImageDataUri(dataUri('image/png', atLimit)))
  assert.equal(parseImageDataUri(dataUri('image/png', overLimit)), null)
  assert.equal(parseImageDataUri(PNG_URI, { maxBytes: 10 }), null)
})

test('不规范的 data URI 一律拒绝（参数、空白、URL-safe 字符、缺 padding、非 base64、空载荷）', () => {
  const bad = [
    `data:image/png;charset=utf-8;base64,${PNG_1PX}`,
    `data:image/png;base64, ${PNG_1PX}`,
    `data:image/png;base64,${PNG_1PX.slice(0, 40)}\n${PNG_1PX.slice(40)}`,
    `data:image/png;base64,${PNG_1PX.replace(/\+/g, '-').replace(/\//g, '_')}A`,
    `data:image/png;base64,${PNG_1PX.replace(/=+$/, '')}`,
    `data:image/png,${Buffer.from(PNG_1PX, 'base64').toString('latin1')}`,
    'data:image/png;base64,',
    `data:image/png;base64,${PNG_1PX}"><script>alert(1)</script>`,
  ]
  for (const uri of bad) assert.equal(parseImageDataUri(uri), null, JSON.stringify(uri.slice(0, 50)))
  for (const v of [null, undefined, 42, {}, ['data:image/png;base64,' + PNG_1PX]]) assert.equal(parseImageDataUri(v), null)
})

// ---------------------------------------------------------------- 图片：接受

test('合法 PNG / JPEG / GIF / WebP 通过，扩展名规范化', () => {
  const png = parseImageDataUri(PNG_URI)
  assert.equal(png.format, 'png')
  assert.equal(png.ext, 'png')
  assert.deepEqual(png.bytes, Buffer.from(PNG_1PX, 'base64'))
  assert.equal(parseImageDataUri(JPEG_URI).ext, 'jpg')
  assert.equal(parseImageDataUri(`data:image/jpg;base64,${JPEG_1PX}`).ext, 'jpg')
  assert.equal(parseImageDataUri(`data:image/gif;base64,${GIF_1PX}`).ext, 'gif')
  assert.equal(parseImageDataUri(`data:image/webp;base64,${WEBP_1PX}`).ext, 'webp')
  assert.equal(parseImageDataUri(`data:image/PNG;base64,${PNG_1PX}`).ext, 'png') // MIME 大小写不敏感
})

test('现网快照（data/ours.json）里的 data URI 图片全部仍被接受 —— 修复不丢现有 logo', { skip: !existsSync(join(ROOT, 'data/ours.json')) }, async () => {
  const ours = JSON.parse(await readFile(join(ROOT, 'data/ours.json'), 'utf8'))
  const images = ours.tokens.filter((t) => typeof t.imageUrl === 'string' && t.imageUrl.startsWith('data:'))
  const rejected = images.filter((t) => !parseImageDataUri(t.imageUrl)).map((t) => t.token)
  assert.deepEqual(rejected, [], `被拒的现网图片: ${rejected.join(', ')}`)
  const refs = ours.tokens.filter((t) => t.imageUrl != null)
  const scrubbed = refs.filter((t) => sanitizeImageRef(t.imageUrl) !== t.imageUrl).map((t) => t.token)
  assert.deepEqual(scrubbed, [], `会被清空的现网 imageUrl: ${scrubbed.join(', ')}`)
})

// ---------------------------------------------------------------- imageFromTokenURI（ours.mjs 的入口）

test('imageFromTokenURI：元数据里的危险图片一律当作没有图', () => {
  for (const image of [HTML_URI, SVG_XML_URI, SVG_URI, DISGUISED_PNG_URI, 'javascript:alert(document.domain)', dataUri('text/html', HTML_XSS), '//evil.example/x.png']) {
    assert.equal(imageFromTokenURI(tokenURI(image)), null, image.slice(0, 40))
  }
  assert.equal(imageFromTokenURI(tokenURI('data:image/png;base64,' + 'A'.repeat(12_000))), null) // 原有的 12,000 字符上限
  assert.equal(imageFromTokenURI('data:application/json;base64,' + b64('{not json')), null)
  assert.equal(imageFromTokenURI(tokenURI(42)), null)
  assert.equal(imageFromTokenURI(undefined), null)
})

test('imageFromTokenURI：合法图片与 http(s) URL 原样保留', () => {
  assert.equal(imageFromTokenURI(tokenURI(PNG_URI)), PNG_URI)
  assert.equal(imageFromTokenURI(tokenURI(JPEG_URI)), JPEG_URI)
  assert.equal(imageFromTokenURI(tokenURI('https://files.example/a.png')), 'https://files.example/a.png')
  assert.equal(imageFromTokenURI('https://dontblink.family/api/token-images/abc123'), 'https://dontblink.family/api/token-images/abc123')
  assert.equal(imageFromTokenURI('http://example.com/a.webp'), 'http://example.com/a.webp')
})

test('imageFromTokenURI：非 JSON 的 imageURI 只认干净的 http(s) URL（与旧行为一致：直接 data:image 不收）', () => {
  for (const uri of ['javascript:alert(1)', 'httpjavascript:alert(1)', 'https://x.example/a.png"><script>alert(1)</script>', "https://x.example/a.png') ;background:url(//evil", 'https://user:pass@x.example/a.png', PNG_URI, ' https://x.example/a.png']) {
    assert.equal(imageFromTokenURI(uri), null, uri)
  }
})

test('sanitizeImageRef / safeHttpImageUrl：站内路径与 URL 的边界', () => {
  assert.equal(sanitizeImageRef('/legacy/dontblink-family/images/0f3a9c.webp'), '/legacy/dontblink-family/images/0f3a9c.webp')
  for (const v of ['//evil.example/x.png', '/\\evil.example/x.png', '/a b.png', '/x.png"onerror="alert(1)', 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html;base64,' + b64(HTML_XSS), SVG_XML_URI, '', null, 7]) {
    assert.equal(sanitizeImageRef(v), null, String(v).slice(0, 40))
  }
  assert.equal(sanitizeImageRef(PNG_URI), PNG_URI)
  assert.equal(sanitizeImageRef('https://static.example.net/a.png?cb=1'), 'https://static.example.net/a.png?cb=1')
  assert.equal(safeHttpImageUrl('ftp://example.com/a.png'), null)
  assert.equal(safeHttpImageUrl('https://' + 'a'.repeat(2100) + '.example/'), null)
})

test('imageFileName：只给「地址 + 白名单扩展名」文件名（防路径穿越与危险扩展名）', () => {
  const token = '0x772d5230a9795a06d745ca7cecb8b7f01fa504b3'
  assert.equal(imageFileName(token, 'jpg'), `${token}.jpg`)
  for (const ext of ['html', 'svg', 'xml', 'js', 'jpeg', '']) assert.equal(imageFileName(token, ext), null, ext)
  for (const bad of ['../../index', '0x772d5230a9795a06d745ca7cecb8b7f01fa504b3/../../x', '0xZZ2d5230a9795a06d745ca7cecb8b7f01fa504b3', undefined]) {
    assert.equal(imageFileName(bad, 'png'), null, String(bad))
  }
})

test('removeUnsafeGeneratedImages：只删「<地址>.<非图片扩展名>」的旧生成文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dontblink-sec-img-'))
  try {
    const a = '0x' + 'ab'.repeat(20)
    const files = [`${a}.html`, `${a}.svg`, `${a}.xml`, `${a}.js`, `${a}.jpg`, `${a}.png`, `${a}.webp`, `${a}.gif`, `${a}.jpeg`, 'hero.svg', 'README.md']
    for (const f of files) await writeFile(join(dir, f), 'x')
    const removed = await removeUnsafeGeneratedImages(dir)
    assert.deepEqual(removed.sort(), [`${a}.html`, `${a}.js`, `${a}.svg`, `${a}.xml`])
    assert.deepEqual((await readdir(dir)).sort(), [`${a}.gif`, `${a}.jpeg`, `${a}.jpg`, `${a}.png`, `${a}.webp`, 'README.md', 'hero.svg'])
    assert.deepEqual(await removeUnsafeGeneratedImages(join(dir, 'missing')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- SEO 入口页：$ 模式注入

/** 修复前 seo.mjs 的 renderStub，原样保留作对照（只用于证明旧行为有 bug、新行为在正常输入上不变）。 */
function legacyRenderStub(tpl, { title, description, image, url }) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  let h = tpl
  h = h.replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
  h = h.replace(/(<meta\s+name="description"\s+content=")[^"]*(")/s, `$1${esc(description)}$2`)
  h = h.replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${esc(title)}$2`)
  h = h.replace(/(<meta\s+property="og:description"\s+content=")[^"]*(")/s, `$1${esc(description)}$2`)
  h = h.replace(/(<meta property="og:image" content=")[^"]*(")/, `$1${esc(image)}$2`)
  h = h.replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${esc(title)}$2`)
  h = h.replace(/(<meta\s+name="twitter:description"\s+content=")[^"]*(")/s, `$1${esc(description)}$2`)
  h = h.replace(/(<meta name="twitter:image" content=")[^"]*(")/, `$1${esc(image)}$2`)
  const extra = `<link rel="canonical" href="${esc(url)}" />\n    <meta property="og:url" content="${esc(url)}" />\n  </head>`
  h = h.replace(/<link rel="canonical"[^>]*>\s*/g, '').replace(/<meta property="og:url"[^>]*>\s*/g, '')
  h = h.replace('</head>', extra)
  return h
}

/** 与 seo.mjs 完全相同的字段拼法 —— 注意 `($${sym})` 会在符号前放一个字面 $ */
const tokenFields = (name, sym) => ({
  title: `${name} ($${sym}) · dontblink`,
  description: `Trade ${name} ($${sym}) on Robinhood Chain — launched on dontblink, the fair launchpad on Robinhood Chain.`,
  image: 'https://dontblink.community/img/0x772d5230a9795a06d745ca7cecb8b7f01fa504b3.jpg',
  url: 'https://dontblink.community/t/0xc0a96dfaba7184fbad907689ebd8beaeaa62edb3',
})
const count = (s, needle) => s.split(needle).length - 1
const metaContent = (html, attr) => html.match(new RegExp(`<meta\\s+${attr}\\s+content="([^"]*)"`, 's'))?.[1]

/** 结构不变性：把载荷换成占位符渲染一次，两者在去掉转义文本后必须逐字节相同。 */
function assertOnlyTextDiffers(name, sym) {
  const PLACEHOLDER = 'PLACEHOLDERNAME'
  const real = renderStub(TEMPLATE, tokenFields(name, sym))
  const ref = renderStub(TEMPLATE, tokenFields(PLACEHOLDER, 'SYM'))
  const normalized = real
    .split(escHtml(`${name} ($${sym})`)).join(`${PLACEHOLDER} ($SYM)`)
  assert.equal(normalized, ref, `结构被改动: name=${JSON.stringify(name)} sym=${JSON.stringify(sym)}`)
  assert.equal(count(real, '</html>'), 1)
  assert.equal(count(real, '<title>'), 1)
  assert.equal(count(real, '<meta'), count(ref, '<meta'))
}

test('escHtml 转义 & < > " \'', () => {
  assert.equal(escHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;')
  assert.equal(escHtml(null), '')
})

test('线上实证：符号 "10" 在旧代码里把 $1 展开成模板 HTML，新代码按字面输出', () => {
  const fields = tokenFields('Lionel Messi', '10')
  const legacy = legacyRenderStub(TEMPLATE, fields)
  assert.ok(legacy.includes('content="Trade Lionel Messi (<meta'), '旧实现应能复现线上被破坏的页面')
  const fixed = renderStub(TEMPLATE, fields)
  assert.ok(!fixed.includes('(<meta'))
  assert.equal(fixed.match(/<title>([^<]*)<\/title>/)[1], 'Lionel Messi ($10) · dontblink')
  assert.equal(metaContent(fixed, 'name="description"'), escHtml(fields.description))
  assertOnlyTextDiffers('Lionel Messi', '10')
})

test('线上实证：符号 "23XI" 在旧代码里把 $2 展开成 " 提前闭合属性，新代码按字面输出', () => {
  const fields = tokenFields('23XI Racing', '23XI')
  const legacy = legacyRenderStub(TEMPLATE, fields)
  assert.ok(legacy.includes('<meta property="og:title" content="23XI Racing ("3XI) · dontblink"'), '旧实现应能复现线上被破坏的页面')
  const fixed = renderStub(TEMPLATE, fields)
  assert.equal(metaContent(fixed, 'property="og:title"'), '23XI Racing ($23XI) · dontblink')
  assertOnlyTextDiffers('23XI Racing', '23XI')
})

test(`meta refresh 注入载荷 ${META_REFRESH} 不能跳出属性、不能插入标签`, () => {
  const fields = tokenFields(META_REFRESH, 'EVIL')
  const fixed = renderStub(TEMPLATE, fields)
  assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(fixed), '不得出现可生效的 http-equiv=refresh')
  assert.ok(fixed.includes(escHtml(META_REFRESH)), '载荷应按字面转义保留')
  assert.equal(metaContent(fixed, 'name="description"'), escHtml(fields.description))
  assert.equal(metaContent(fixed, 'property="og:description"'), escHtml(fields.description))
  assert.equal(metaContent(fixed, 'name="twitter:description"'), escHtml(fields.description))
  assertOnlyTextDiffers(META_REFRESH, 'EVIL')
  // 同一载荷在旧实现里会把模板其余部分整段拼进页面（$' = 匹配之后的全部文本）
  const legacy = legacyRenderStub(TEMPLATE, fields)
  assert.ok(count(legacy, '</html>') > 1 || count(legacy, '<script') > count(TEMPLATE, '<script'), '旧实现应能复现模板拼接')
})

test('所有 $ 替换模式（$1 $2 $& $` $\' $$ $<n>）都按字面输出', () => {
  const patterns = ['$1', '$2', '$&', '$`', "$'", '$$', '$<n>', '$0', '$12', "$1$2$&$`$'"]
  for (const p of patterns) {
    assertOnlyTextDiffers(`x${p}y`, 'S')
    assertOnlyTextDiffers('Name', p)
    assertOnlyTextDiffers(p, p)
  }
  // 名字/符号里带转义字符与引号
  assertOnlyTextDiffers(`"><script>alert(1)</script>`, `'"&<>`)
  assertOnlyTextDiffers("Apple's Pal", 'APAL')
})

test('正常输入：新实现与旧实现逐字节一致（只修 bug，不改页面）', () => {
  const samples = [
    tokenFields('DONTBLINK Genesis', 'BLINK'),
    tokenFields('fomo runner', 'RUN'),
    { title: 'Explore tokens · dontblink', description: 'Every token launched on dontblink, live prices and trading on Robinhood Chain.', image: 'https://dontblink.community/banner-card.png', url: 'https://dontblink.community/explore' },
  ]
  for (const s of samples) assert.equal(renderStub(TEMPLATE, s), legacyRenderStub(TEMPLATE, s), s.title)
})

// ---------------------------------------------------------------- 端到端：在临时目录里真跑脚本

const SAFE_FILE = /^0x[0-9a-fA-F]{40}\.(png|jpg|gif|webp)$/

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dontblink-sec-e2e-'))
  const ours = JSON.parse(await readFile(join(ROOT, 'data/ours.json'), 'utf8'))
  // 只改现有行的 imageUrl / name / symbol，其它字段（链上证据）保持原样，GMGN 注册表那一步才能照常通过
  const rows = ours.tokens.filter((t) => t.pool && t.mode !== 'curve' && t.mode !== 'queue' && /^0x[0-9a-f]{40}$/.test(t.token))
  const pick = rows.filter((t) => /^[a-zA-Z0-9+\-%/$.]{1,20}$/.test(String(t.symbol ?? '').trim())).slice(0, 9)
  assert.equal(pick.length, 9, 'fixture 需要 9 枚有池子的现网币')
  const [html, svgXml, svg, disguised, xml, js, png, jpeg, injected] = pick
  html.imageUrl = HTML_URI
  svgXml.imageUrl = SVG_XML_URI
  svg.imageUrl = SVG_URI
  disguised.imageUrl = DISGUISED_PNG_URI
  xml.imageUrl = dataUri('image/xml', `<?xml version="1.0"?><x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script>`)
  js.imageUrl = dataUri('image/js', 'alert(document.domain)')
  png.imageUrl = PNG_URI
  jpeg.imageUrl = JPEG_URI
  injected.name = META_REFRESH
  injected.symbol = '10'
  await mkdir(join(dir, 'data'), { recursive: true })
  await writeFile(join(dir, 'data/ours.json'), JSON.stringify(ours))
  await writeFile(join(dir, 'index.html'), TEMPLATE)
  // 旧版本可能已经留下的同源脚本
  await mkdir(join(dir, 'img'), { recursive: true })
  await mkdir(join(dir, 'logos'), { recursive: true })
  await writeFile(join(dir, 'img', `${html.token}.html`), HTML_XSS)
  await writeFile(join(dir, 'logos', `${html.token}.html`), HTML_XSS)
  return { dir, ours, bad: [html, svgXml, svg, disguised, xml, js], png, jpeg, injected }
}

const run = (script, cwd) => spawnSync(process.execPath, [join(ROOT, 'scripts', script)], { cwd, encoding: 'utf8' })

test('端到端：tokenlist.mjs 只落合格图片，并清掉旧的危险文件', { skip: !existsSync(join(ROOT, 'data/ours.json')) }, async () => {
  const f = await fixture()
  try {
    const r = run('tokenlist.mjs', f.dir)
    assert.equal(r.status, 0, r.stderr)
    const logos = await readdir(join(f.dir, 'logos'))
    assert.deepEqual(logos.filter((n) => !SAFE_FILE.test(n)), [], 'logos/ 里只能有地址命名的栅格图片')
    for (const t of f.bad) assert.ok(!logos.some((n) => n.startsWith(t.token)), `不该为 ${t.token} 落任何 logo`)
    assert.deepEqual(await readFile(join(f.dir, 'logos', `${f.png.token}.png`)), Buffer.from(PNG_1PX, 'base64'))
    assert.deepEqual(await readFile(join(f.dir, 'logos', `${f.jpeg.token}.jpg`)), Buffer.from(JPEG_1PX, 'base64'))
    const list = JSON.parse(await readFile(join(f.dir, 'data/tokenlist.json'), 'utf8'))
    for (const t of list.tokens) {
      if (t.logoURI?.startsWith('https://dontblink.community/logos/')) assert.match(t.logoURI.split('/').pop(), SAFE_FILE)
    }
    const byAddr = new Map(list.tokens.map((t) => [t.address.toLowerCase(), t]))
    for (const t of f.bad) assert.equal(byAddr.get(t.token)?.logoURI, undefined, t.token)
    assert.match(r.stdout, /图片不合格被拒 6/)
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

test('端到端：seo.mjs 只落合格图片、入口页结构完整、无 $ 注入', { skip: !existsSync(join(ROOT, 'data/ours.json')) }, async () => {
  const f = await fixture()
  try {
    const r = run('seo.mjs', f.dir)
    assert.equal(r.status, 0, r.stderr)
    const imgs = await readdir(join(f.dir, 'img'))
    assert.deepEqual(imgs.filter((n) => !SAFE_FILE.test(n)), [], 'img/ 里只能有地址命名的栅格图片')
    for (const t of f.bad) assert.ok(!imgs.some((n) => n.startsWith(t.token)), `不该为 ${t.token} 落任何图片`)
    assert.deepEqual(await readFile(join(f.dir, 'img', `${f.png.token}.png`)), Buffer.from(PNG_1PX, 'base64'))
    // 危险图片 → og:image 退回站点默认图
    const stubOf = (t) => readFile(join(f.dir, 't', t.pool, 'index.html'), 'utf8')
    for (const t of f.bad) assert.match(await stubOf(t), /<meta property="og:image" content="https:\/\/dontblink\.community\/banner-card\.png"/)
    // 注入载荷的那一页
    const page = await stubOf(f.injected)
    assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(page))
    assert.equal(count(page, '</html>'), 1)
    assert.equal(count(page, '<meta'), count(await stubOf(f.png), '<meta'))
    // 全站不变式：每个入口页的 <title>、og:title、twitter:title 必须是同一段文本，
    // 且模板结构只出现一次。线上那 10 页（$1 塞进 <meta…、$2 塞进 "）都违反这一条。
    let pages = 0
    for (const seg of ['t', 'curve', 'drop']) {
      if (!existsSync(join(f.dir, seg))) continue
      for (const d of await readdir(join(f.dir, seg))) {
        const html = await readFile(join(f.dir, seg, d, 'index.html'), 'utf8')
        const title = html.match(/<title>([^<]*)<\/title>/)?.[1]
        assert.ok(title, `${seg}/${d}`)
        assert.equal(metaContent(html, 'property="og:title"'), title, `${seg}/${d} og:title`)
        assert.equal(metaContent(html, 'name="twitter:title"'), title, `${seg}/${d} twitter:title`)
        assert.ok(!/\(<meta/.test(html), `${seg}/${d}`)
        assert.equal(count(html, '</html>'), 1, `${seg}/${d}`)
        pages++
      }
    }
    assert.ok(pages > 100, `应生成全部入口页，实际 ${pages}`)
    assert.match(r.stdout, /\(6 rejected\)/)
    assert.match(r.stdout, /img\/: 清除 1 个/)
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})
