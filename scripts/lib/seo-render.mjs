// SEO 入口页（/t/<pool>/、/curve/<token>/、/drop/<token>/ 与静态路由）的渲染。
//
// 代币名和符号由发币的人随意填写，这里有两条硬规矩：
//   1. 所有值都要 HTML 转义 & < > " '（它们落在属性值和 <title> 里）。
//   2. 替换只用**函数替换器**，绝不用替换字符串。String.prototype.replace 的替换字符串
//      会展开 $1 $2 $& $` $' $$ $<name>：标题模板写的是 `($${sym})`，符号 "10" 就成了
//      "$10" → $1 + "0"，把 `<meta name="description" content="` 原样塞进属性值；
//      符号 "23XI" 成了 "$23XI" → $2 + "3XI"，塞进一个 `"` 把属性提前闭合。
//      线上 10 个 /t/ 页（符号以 1 或 2 开头）就是这样坏掉的；精心构造的名字还能用
//      $' / $` 把模板其余部分整段拼进页面。函数的返回值按字面插入，没有任何 $ 语义。

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** HTML / XML 文本与属性值转义。 */
export const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c])

/** 把模板里的站点级元信息换成这枚币的。只动 head 里那几行，别的一个字不碰。 */
export function renderStub(tpl, { title, description, image, url }) {
  const T = escHtml(title)
  const D = escHtml(description)
  const I = escHtml(image)
  const U = escHtml(url)
  let h = tpl
  h = h.replace(/<title>[^<]*<\/title>/, () => `<title>${T}</title>`)
  h = h.replace(/(<meta\s+name="description"\s+content=")[^"]*(")/s, (_, p1, p2) => p1 + D + p2)
  h = h.replace(/(<meta property="og:title" content=")[^"]*(")/, (_, p1, p2) => p1 + T + p2)
  h = h.replace(/(<meta\s+property="og:description"\s+content=")[^"]*(")/s, (_, p1, p2) => p1 + D + p2)
  h = h.replace(/(<meta property="og:image" content=")[^"]*(")/, (_, p1, p2) => p1 + I + p2)
  h = h.replace(/(<meta name="twitter:title" content=")[^"]*(")/, (_, p1, p2) => p1 + T + p2)
  h = h.replace(/(<meta\s+name="twitter:description"\s+content=")[^"]*(")/s, (_, p1, p2) => p1 + D + p2)
  h = h.replace(/(<meta name="twitter:image" content=")[^"]*(")/, (_, p1, p2) => p1 + I + p2)
  // canonical + og:url：没有就加在 </head> 前
  const extra = `<link rel="canonical" href="${U}" />\n    <meta property="og:url" content="${U}" />\n  </head>`
  h = h.replace(/<link rel="canonical"[^>]*>\s*/g, '').replace(/<meta property="og:url"[^>]*>\s*/g, '')
  h = h.replace('</head>', () => extra)
  return h
}
