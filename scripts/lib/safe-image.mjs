// 代币图片的唯一入口校验 —— 链上 LaunchMetadata / LaunchMetadataAmended 是**无许可**写入的，
// 谁发币谁决定 imageURI 里装什么。它最终会变成两样东西：
//   1. 本站同源的文件：seo.mjs 写 img/<token>.<ext>，tokenlist.mjs 写 logos/<address>.<ext>；
//   2. data/ours.json 里的 imageUrl，SPA 直接拿去渲染。
//
// 之前扩展名直接取自 data URI 的 MIME 子类型、字节原样落盘：一枚 imageURI 为
// data:image/html;base64,… 的币就能让站上出现 /img/<token>.html —— 同源存储型 XSS
// （svg / xml / js 同理）。这里的规矩：
//   - MIME 只认 png / jpeg(jpg) / webp / gif，别的一律不是「图片」；
//   - base64 必须规范，解码后的**真实字节**必须以该格式的魔数开头（声明与内容不符即拒）；
//   - 解码后体积有上限；
//   - 落盘文件名只能是 <0x + 40 位十六进制>.<白名单扩展名>。
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** 解码后的上限。现网 60 张 data URI 图最大 5,924 字节；ours.mjs 本就只收 <12,000 字符的 URI（≈9KB）。 */
export const MAX_IMAGE_BYTES = 16 * 1024
/** LaunchMetadata JSON 里 image 字段的长度上限（沿用 ours.mjs 原有的 12,000）。 */
export const MAX_METADATA_IMAGE_CHARS = 12_000
const MAX_URL_CHARS = 2048

/** MIME 子类型 → 格式。不在表里的（html、svg+xml、xml、javascript…）永远不会落盘。 */
const MIME_FORMAT = new Map([['png', 'png'], ['jpeg', 'jpeg'], ['jpg', 'jpeg'], ['gif', 'gif'], ['webp', 'webp']])
/** 格式 → 写盘扩展名（jpeg 落成 .jpg，和既有文件一致）。 */
const FORMAT_EXT = new Map([['png', 'png'], ['jpeg', 'jpg'], ['gif', 'gif'], ['webp', 'webp']])
export const IMAGE_EXTENSIONS = new Set(FORMAT_EXT.values())

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ascii = (bytes, from, to) => bytes.subarray(from, to).toString('latin1')

/** 按文件头判定真实格式：PNG \x89PNG\r\n\x1a\n、JPEG \xff\xd8\xff、GIF87a/GIF89a、RIFF....WEBP。 */
export function sniffImageFormat(bytes) {
  if (!Buffer.isBuffer(bytes)) return null
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) return 'gif'
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp'
  return null
}

// 只接受 `data:image/<子类型>;base64,<规范 base64>`：不带额外参数、不接受非 base64 形式、不容空白。
const DATA_URI = /^data:image\/([a-z]+);base64,([A-Za-z0-9+/]*={0,2})$/i

/**
 * 校验并解码一个 data:image URI。不合格返回 null —— 调用方据此**不写文件、不给 logo**。
 * @returns {{ format: string, mime: string, ext: string, bytes: Buffer } | null}
 */
export function parseImageDataUri(uri, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (typeof uri !== 'string') return null
  // 先按长度挡掉超大载荷，再跑正则和解码（base64 每 3 字节 4 个字符）。
  if (uri.length > 64 + Math.ceil(maxBytes / 3) * 4) return null
  const m = DATA_URI.exec(uri)
  if (!m) return null
  const format = MIME_FORMAT.get(m[1].toLowerCase())
  if (!format) return null
  const b64 = m[2]
  if (b64.length === 0 || b64.length % 4 !== 0) return null
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.length === 0 || bytes.length > maxBytes) return null
  // 魔数必须与声明一致：伪装成 png 的 <script>、声明 png 实为别的格式，一律拒绝。
  if (sniffImageFormat(bytes) !== format) return null
  return { format, mime: `image/${format}`, ext: FORMAT_EXT.get(format), bytes }
}

// 引号、尖括号、反引号、反斜杠、括号、空白与控制字符都不该出现在图片 URL 里：
// 它们只会用来跳出属性值、CSS url() 或拼出别的协议。
const URL_UNSAFE = /[\s"'<>`\\()\x00-\x1f\x7f]/

/** 只放行 http(s) 绝对 URL（拒绝 javascript:、data:、带凭据的 URL 等）。原样返回，不做规范化。 */
export function safeHttpImageUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS) return null
  if (!/^https?:\/\//i.test(value) || URL_UNSAFE.test(value)) return null
  try {
    const u = new URL(value)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return null
  } catch {
    return null
  }
  return value
}

/** 站内路径（如 /legacy/dontblink-family/images/<hash>.webp）。拒绝 // 与 /\ 开头的协议相对写法。 */
const SITE_PATH = /^\/(?![/\\])[A-Za-z0-9._~/-]+$/

/**
 * imageUrl 写进 ours.json 之前的最后一道校验：只允许合格的栅格 data URI、http(s) URL、站内路径。
 * 其余（javascript:、data:text/html、data:image/svg+xml、伪装图片…）一律变成 null。
 */
export function sanitizeImageRef(value) {
  if (typeof value !== 'string' || value === '') return null
  if (value.startsWith('data:')) return parseImageDataUri(value) ? value : null
  if (value.startsWith('/')) return value.length <= MAX_URL_CHARS && SITE_PATH.test(value) ? value : null
  return safeHttpImageUrl(value)
}

const JSON_URI_PREFIX = 'data:application/json;base64,'

/**
 * LaunchMetadata 的 imageURI → 可用的图片引用。
 * imageURI 通常是 data:application/json;base64,{name,symbol,description,image}，image 本身也是 data URI；
 * 也可能直接是一个 http(s) URL。拿不到合格的图就返回 null。
 */
export function imageFromTokenURI(uri) {
  if (typeof uri !== 'string') return null
  if (!uri.startsWith(JSON_URI_PREFIX)) return safeHttpImageUrl(uri)
  let meta
  try {
    meta = JSON.parse(Buffer.from(uri.slice(JSON_URI_PREFIX.length), 'base64').toString('utf8'))
  } catch {
    return null
  }
  const image = meta?.image
  if (typeof image !== 'string' || image.length >= MAX_METADATA_IMAGE_CHARS) return null
  return sanitizeImageRef(image)
}

export const isTokenAddress = (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)

/** 落盘文件名：只有「合法地址 + 白名单扩展名」才给名字，否则 null（防路径穿越与危险扩展名）。 */
export function imageFileName(token, ext) {
  return isTokenAddress(token) && IMAGE_EXTENSIONS.has(ext) ? `${token}.${ext}` : null
}

/**
 * 清掉旧版脚本可能已经落过盘的危险文件：只动「<地址>.<扩展名>」这种生成物命名、
 * 且扩展名不在白名单里的（.html / .svg / .xml / .js …）。手工放进目录的其它文件不碰。
 * @returns {Promise<string[]>} 删掉的文件名
 */
export async function removeUnsafeGeneratedImages(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const removed = []
  for (const name of names) {
    const m = /^0x[0-9a-fA-F]{40}\.([^.]+)$/.exec(name)
    if (!m || IMAGE_EXTENSIONS.has(m[1]) || m[1] === 'jpeg') continue
    await rm(join(dir, name), { force: true, recursive: true })
    removed.push(name)
  }
  return removed
}
