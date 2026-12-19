// 「dontblink 自己发出去的币」这份名单 —— 站点首页该展示的东西。
//
// 为什么要有这个文件：Explore 的四个榜拉的是 GeckoTerminal 上 Robinhood 链的**全部**池子，
// 不区分谁发的。于是首页被别家 launchpad 的币占满，而我们自己发的（v1 999 枚 + v2 那几枚）
// 因为没成交量进不了榜 —— 一个 launchpad 的首页不展示自己发的币，说不过去。
//
// 名单从链上事件来，不从任何后台数据库来：
//   v1：V3LaunchpadGatedMax.LaunchCreated（legacy/dontblink-family/tokens.json 是截至 08-15 的存档，
//       这里在它之后继续扫链补新的）
//   v2：DontblinkPortal.Launched（含 instant / curve / queue 三种模式）
//       头像来自 LaunchMetadata（发射时）+ LaunchMetadataAmended（amendMetadata 改动）,同一 token 取最新
// 行情从 GT 的 pools/multi 批量拿（有池子的才有）；内盘币没有池子，行情字段留空、mode 标出来。
//
// 输出 data/ours.json：{ at, tokens: [{token,pool,mode,name,symbol,createdBlock,gt?}] }
// 每个端点失败都不让整轮作废；`at` 只在真拿到新数据时前进（同 snapshot.mjs 的规矩）。
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createRpc, validSnapshot } from './lib/indexer-rpc.mjs'
import { winkLaunch, applyWinkPool, launchProvenance } from './lib/wink-index.mjs'
import { SC, openedStockCurve, refreshStockCurve, stockCurveDiscoveryPlan, withStockCurveSupply } from './gmgn-api/stock-curve.mjs'
import { imageFromTokenURI, sanitizeImageRef } from './lib/safe-image.mjs'

// 发射器清单是**唯一来源**：加一种玩法 = 往 scripts/lib/launchers.json 加一条，
// 不是往这个文件里再写一组常量。对内它是扫描源，对外同一份是 GMGN 的链上快路径。
// （生成办法与逐地址链读证据见 ssi-launchpad-rh:infra/launch-manifest/）
const MANIFEST = JSON.parse(await readFile(new URL('./lib/launchers.json', import.meta.url), 'utf8'))
const LINES = MANIFEST.chains['4663'].lines
const lineOf = (id) => LINES.find((l) => l.id === id)

const RPC = 'https://rpc.mainnet.chain.robinhood.com'
const GT = 'https://api.geckoterminal.com/api/v2/networks/robinhood'

const V1_LAUNCHPAD = '0xF441cc979fa862f2674b9188A7b529caFd3ce204'
const V1_TOPIC_CREATED = '0xa84c89db4ef0ae60697badbc52ac5cd74ad3b5ba62c9152b523bbb964f2d7388' // LaunchCreated(token,deployer,pool,tokenId,windowEnd)
const V2_PORTAL = '0x7a4EB7F99833178c6463184bd0D8d17b6FC2d59c'
const V2_TOPIC_LAUNCHED = '0x34a31071e22e927693791373b8825f9c18452461b3cea148ec4e2f34b1154f31' // Launched(nonce,token,creator,version,mode,quote,pool,tokenId,saleId,windowEnd)
const V2_FROM_BLOCK = 38269916 // v2 部署块
const CHUNK = 100_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// One bounded retry budget, on this endpoint only: switching RPCs can skip logs.
const rpc = createRpc(RPC)
const hex = (n) => '0x' + n.toString(16)
const addr = (topic) => '0x' + topic.slice(26).toLowerCase()
const word = (data, i) => data.slice(2 + i * 64, 2 + (i + 1) * 64)

async function getLogs(address, topic0, from, to, indexed = []) {
  const out = []
  for (let a = from; a <= to; a += CHUNK) {
    const b = Math.min(a + CHUNK - 1, to)
    const logs = await rpc('eth_getLogs', [{ address, topics: [topic0, ...indexed], fromBlock: hex(a), toBlock: hex(b) }])
    out.push(...logs)
    // chunk 之间歇一下 —— 连发一百多个 getLogs 实测会把整台机器的 RPC 配额打穿,
    // 后面的 eth_call 全跟着 429。增量轮只有一两个 chunk,这点延迟无感。
    if (b < to) await sleep(250)
  }
  return out
}

/** ERC20 name()/symbol() —— 只对 v2 新币读一次，v1 的存档里已经有了 */
async function erc20Meta(token) {
  const call = async (sig) => {
    const data = await rpc('eth_call', [{ to: token, data: sig }, 'latest'])
    if (!data || data === '0x') return ''
    const off = parseInt(word(data, 0), 16) * 2
    const len = parseInt(data.slice(2 + off, 2 + off + 64), 16)
    return Buffer.from(data.slice(2 + off + 64, 2 + off + 64 + len * 2), 'hex').toString('utf8')
  }
  return { name: await call('0x06fdde03'), symbol: await call('0x95d89b41') }
}

const RUN_START = Date.now()
const prev = await readFile('data/ours.json', 'utf8').then((t) => JSON.parse(t)).catch(() => null)
/** 旧文件里的 gt 可能还是整份 GT 响应（2MB 那版）—— 沿用时先压成瘦格式，别把胖的又写回去 */
function slimGt(g) {
  if (!g || !g.data) return g ?? undefined
  const a = g.data.attributes ?? {}
  const base = (g.included ?? [])[0]
  const tx = a.transactions?.h24
  const img = base?.attributes?.image_url
  return {
    price: a.base_token_price_usd == null ? null : Number(a.base_token_price_usd),
    c1h: Number(a.price_change_percentage?.h1 ?? 0),
    c24h: Number(a.price_change_percentage?.h24 ?? 0),
    vol: Number(a.volume_usd?.h24 ?? 0),
    fdv: Number(a.fdv_usd ?? 0),
    tx: tx ? Number(tx.buys ?? 0) + Number(tx.sells ?? 0) : 0,
    at: a.pool_created_at ?? null,
    // **这里是压缩旧数据,不能盖新戳。** 写 Date.now() 会把三周前的价标成刚抓的,
    // 这个字段本身就成了谎言 —— 比不加还糟。来源不明就是 null。
    pAt: null,
    name: a.name ?? null,
    dex: g.data.relationships?.dex?.data?.id ?? null,
    img: img && img !== 'missing.png' ? img : null,
  }
}
for (const t of prev?.tokens ?? []) if (t.gt) t.gt = slimGt(t.gt)
const prevByToken = new Map((prev?.tokens ?? []).map((t) => [t.token, t]))
/** 链上扫描有没有失败过。**失败时绝不能用残缺的列表覆盖上一版。** */
let scanFailed = false

/**
 * **扫描游标:记住上次扫到哪个区块,别每轮从头再来。**
 *
 * 改之前,四次发现用的 getLogs 每轮都从各自的起点扫到链头:v1 两次从 37,388,780、
 * v2 两次从 38,269,916,而链头已经 48,800,000+。按 CHUNK=100,000 算,一次扫描 114 个请求,
 * **四次就是 456 个 getLogs,每 30 分钟一遍** —— Robinhood 的 RPC 因此反复回
 * `Too Many Requests`,而扫描一失败,币列表就会残缺(2026-08-28 站上两次丢掉 62 枚币)。
 *
 * 链头每小时走约 25,000 块,所以带游标之后每轮只需要一两个 chunk。
 *
 * **两条规矩:**
 *   1. 只有扫描成功才推进游标。失败就留在原地,下一轮从同一个位置重来 ——
 *      推进一个没扫成的区间,那段里的币就永远不会被发现,而且不会有任何迹象。
 *   2. 每次回退 OVERLAP 个区块再扫。多扫一点是幂等的(token 以地址为键),
 *      而少扫一点会漏币。
 */
const OVERLAP = 5_000
const prevScan = prev?.scan ?? {}
/** 上一轮之前发现的币要带过来 —— 不再每轮重扫历史,它们只存在于上一版里。
 *  v2 的币**完全**靠链上扫描,不带过来就等于每轮都要重扫 1000 万块才能看见它们。 */
const carryPrev = (tokens) => {
  let n = 0
  for (const t of prev?.tokens ?? []) {
    const k = String(t.token ?? '').toLowerCase()
    if (k && !tokens.has(k)) { tokens.set(k, t); n++ }
  }
  return n
}

// ---- v1：存档 + 增量 ----
const archive = await readFile('legacy/dontblink-family/tokens.json', 'utf8').then((t) => JSON.parse(t)).catch(() => [])
const tokens = new Map()
for (const t of archive) {
  tokens.set(t.token.toLowerCase(), {
    token: t.token.toLowerCase(),
    pool: (t.pool ?? '').toLowerCase() || null,
    mode: 'v1',
    creator: (t.deployer ?? '').toLowerCase() || null,
    name: t.name ?? '',
    symbol: t.symbol ?? '',
    // 存档里的 img 已经是站内完整路径（/legacy/dontblink-family/images/….webp），原样用。
    // 第一版又拼了一次前缀 → 双重路径 404 → 首页 v1 币的 logo 全部不显示。
    imageUrl: t.img || null,
    createdBlock: Number(t.createdBlock ?? 0),
    createdAt: t.createdAt ?? null,
  })
}
async function writeScanStatus(reason, head = null) {
  await mkdir('data', { recursive: true })
  await writeFile('data/indexer-status.json', JSON.stringify({
    schema: 'dontblink.indexer-status.v1', checkedAt: Date.now(),
    status: scanFailed ? 'degraded' : 'ok', scanFailed, reason, head,
  }) + '\n')
}
let head
try {
  const value = await rpc('eth_blockNumber', [])
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) throw new Error('Invalid chain head')
  head = Number(value)
  if (!Number.isSafeInteger(head) || head <= 0) throw new Error('Invalid chain head')
} catch (error) {
  scanFailed = true
  await writeScanStatus('chain_head_unavailable')
  console.error('Chain head unavailable after retries; scanFailed:', error.message)
  // No head means no scan. Keep the previous file byte-for-byte (including at
  // and every cursor), skip pricing and the installed lifecycle refresh hook.
  // The runner can still publish boards + a red status, then derive SEO/GMGN
  // from the unchanged source. A first run without a usable source must stop.
  if (!validSnapshot(prev)) throw new Error('Chain head unavailable and no valid previous snapshot')
  console.error('Retaining previous ours.json; no scan cursor or timestamp advanced')
  process.exit(0)
}
const archiveHead = Math.max(0, ...archive.map((t) => Number(t.createdBlock ?? 0)))
console.log(`v1 archive: ${archive.length} tokens up to block ${archiveHead}; head=${head}`)
console.log(`带过来上一版发现的 ${carryPrev(tokens)} 枚(游标 v1=${prevScan.v1 ?? '无'} v2=${prevScan.v2 ?? '无'})`)
/** 从游标往回退一点开始;没有游标(首次)就退回全量,和改之前一样。 */
const v1From = prevScan.v1 ? Math.max(archiveHead + 1, prevScan.v1 - OVERLAP) : archiveHead + 1
let v1ScannedTo = null
try {
  const logs = await getLogs(V1_LAUNCHPAD, V1_TOPIC_CREATED, v1From, head)
  // 存档之后新发的 v1 币没有本地图 —— 从 v1 的 LaunchMetadata 事件里取 imageURI（和 v2 同一个 topic）
  const v1Images = new Map()
  if (logs.length) {
    try {
      for (const lg of await getLogs(V1_LAUNCHPAD, '0x81757bd4a3f7375c9021d3bd561d1a8075d765544734931f26896acacda7ccdc', v1From, head)) {
        const [imageURI] = abiStrings(lg.data, 5)
        const img = imageFromTokenURI(imageURI)
        if (img) v1Images.set(addr(lg.topics[1]), img)
      }
    } catch {}
  }
  for (const lg of logs) {
    const token = addr(lg.topics[1])
    if (tokens.has(token)) continue
    const meta = prevByToken.get(token) ?? (await erc20Meta(token))
    tokens.set(token, {
      token,
      pool: '0x' + word(lg.data, 0).slice(24),
      mode: 'v1',
      source: 'factory',   // 币由 v1 发射器自己 CREATE —— 链上按部署者判得出来
      provenance: launchProvenance(lg, 'LaunchCreated'),
      creator: addr(lg.topics[2]),
      name: meta.name,
      symbol: meta.symbol,
      imageUrl: v1Images.get(token) ?? null,
      createdBlock: parseInt(lg.blockNumber, 16),
      createdAt: null,
    })
  }
  v1ScannedTo = head   // **只有走到这里才算扫成功,游标才推进**
  console.log(`v1 incremental: +${logs.length} (从 ${v1From})`)
} catch (e) {
  scanFailed = true
  console.log('v1 incremental scan failed, keeping archive only:', String(e).slice(0, 120))
}

// ---- v2 ----
// mode=3(Handler,固定价公募等注册表玩法)曾缺映射 → 被记成 instant+null 池,
// 前端把「即时盘却没池子」当异常行吞掉 —— 09-10 APPA 不上榜的病根。
const MODE = ['instant', 'queue', 'curve', 'sale']
const SPLIT_SALE = '0x1edcf858ef8b95bff17d0194016b5169ea0ab3b4'
// 固定价公募的池子在**结算时**才诞生,Launched 事件里恒为 0 —— 每轮补查 saleResult。
async function salePool(token) {
  try {
    const data = await rpc('eth_call', [{ to: SPLIT_SALE, data: '0xa0aa4774' + token.slice(2).toLowerCase().padStart(64, '0') }, 'latest'])
    if (!data || data.length < 130) return null
    const pool = '0x' + data.slice(2 + 64 + 24, 2 + 128)
    return /^0x0+$/.test(pool) ? null : pool
  } catch { return null }
}
const V2_TOPIC_META = '0x81757bd4a3f7375c9021d3bd561d1a8075d765544734931f26896acacda7ccdc' // LaunchMetadata(token, imageURI, xUrl, webUrl, tgUrl, bio)
// amendMetadata 发的是**另一个事件**，不是再发一次 LaunchMetadata —— 只订上面那个 topic
// 就永远看不见改动。实证:POWERPLAY 09-04 用 amendMetadata 换了头像(tx 0xa94af8a8…2f54)，
// 多轮快照后 ours.json 里仍是发射时那张。token/by 是 indexed，data 段同样是 5 个 string。
const V2_TOPIC_META_AMENDED = '0x8d103f034f7a0b44c214bcf40bbfb4e2d41c6e4e40ecc0a4d2566959d0b210d0' // LaunchMetadataAmended(token, by, imageURI, xUrl, webUrl, tgUrl, bio)
/** 解 ABI 里的动态 string（LaunchMetadata 的 data 段：5 个 string，头 5 个 word 是偏移） */
function abiStrings(data, n) {
  const out = []
  for (let i = 0; i < n; i++) {
    const off = parseInt(word(data, i), 16) * 2
    const len = parseInt(data.slice(2 + off, 2 + off + 64), 16)
    out.push(Buffer.from(data.slice(2 + off + 64, 2 + off + 64 + len * 2), 'hex').toString('utf8'))
  }
  return out
}
// imageURI 是 data:application/json;base64,{name,symbol,description,image} —— 取里面的 image（本身也是 data URI，≤8KB）。
// imageFromTokenURI 在 lib/safe-image.mjs：发币是无许可的，image 只认 png/jpg/webp/gif（魔数核对、
// 体积上限）或 http(s) URL；data:image/html、svg、javascript: 之类一律当作没有图。
const v2From = prevScan.v2 ? Math.max(V2_FROM_BLOCK, prevScan.v2 - OVERLAP) : V2_FROM_BLOCK
// amend 事件走自己的游标:v2 游标早已越过历史上的 amend 块,没有这条游标就永远补不回
// 已经错过的改动。首次(prev 里没有 v2meta)从 v2 部署块整段回扫一遍,之后每轮只扫增量。
const metaFrom = prevScan.v2meta ? Math.max(V2_FROM_BLOCK, prevScan.v2meta - OVERLAP) : V2_FROM_BLOCK
let v2ScannedTo = null
let v2MetaScannedTo = null
const v2Images = new Map()
try {
  const metaLogs = [
    ...(await getLogs(V2_PORTAL, V2_TOPIC_META, v2From, head)),
    ...(await getLogs(V2_PORTAL, V2_TOPIC_META_AMENDED, metaFrom, head)),
  ]
  // 同一 token 可能有多条元数据事件(发射一条 + 之后每次 amend 一条)——按链上顺序写入,最新的赢
  metaLogs.sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16))
  for (const lg of metaLogs) {
    const [imageURI] = abiStrings(lg.data, 5) // 两个事件的 indexed 参数都不占 data 段,布局同为 5 个 string
    const img = imageFromTokenURI(imageURI)
    if (img) v2Images.set(addr(lg.topics[1]), img)
  }
  v2MetaScannedTo = head
} catch (e) {
  scanFailed = true
  console.log('v2 metadata scan failed:', String(e).slice(0, 120))
}
try {
  const logs = await getLogs(V2_PORTAL, V2_TOPIC_LAUNCHED, v2From, head)
  for (const lg of logs) {
    const token = addr(lg.topics[2])
    const mode = MODE[parseInt(word(lg.data, 1), 16)] ?? 'instant'
    let pool = '0x' + word(lg.data, 3).slice(24)
    if (mode === 'sale' && /^0x0+$/.test(pool)) pool = (await salePool(token)) ?? pool
    const meta = prevByToken.get(token) ?? (await erc20Meta(token))
    tokens.set(token, {
      token,
      pool: /^0x0+$/.test(pool) ? null : pool,
      poolId: prevByToken.get(token)?.stockCurve?.pool?.poolId ?? null,
      ...(prevByToken.get(token)?.stockCurve ? { stockCurve: prevByToken.get(token).stockCurve, curve: prevByToken.get(token).curve, quote: prevByToken.get(token).quote, gt: prevByToken.get(token).gt } : {}),
      mode,
      source: 'factory',   // 币由 Portal CREATE2 发出 —— 链上按部署者判得出来
      provenance: { ...launchProvenance(lg, 'Launched'), portalMode: parseInt(word(lg.data, 1), 16) },
      creator: addr(lg.topics[3]),
      name: meta.name,
      symbol: meta.symbol,
      // 元数据扫描失败的那一轮 v2Images 是残缺的 —— 重扫 overlap 区间的币时别把上一版的图清成 null
      imageUrl: v2Images.get(token) ?? prevByToken.get(token)?.imageUrl ?? null,
      createdBlock: parseInt(lg.blockNumber, 16),
      createdAt: null,
    })
  }
  v2ScannedTo = head   // 同上:扫成功才推进
  console.log(`v2: ${logs.length} launches, ${v2Images.size} with image (从 ${v2From})`)
} catch (e) {
  scanFailed = true
  console.log('v2 scan failed:', String(e).slice(0, 120))
}

// ---- handler 路(mode==3)的真实玩法名：必须读 LaunchedVia ----
//
// 只读 Launched 会得到 mode=3 → MODE[3]='sale'，看着是对的，**但携带行是坏的**:
// a49136c 修 MODE 映射之前记下的 handler 币停在 mode='instant'，而下面那段治愈
// 只在「没有池子」时补问 saleResult —— **一笔没结算的公募永远没有池子**，
// 于是 DUOS/DUOSX 被无限期留在 instant（2026-09-16 链上核过：4 枚里错 2 枚）。
// 病根是拿「有没有池子」当「是不是公募」的证据。真证据在链上这条事件里。
//
// 顺带把「新玩法没登记」这件事做成**响而不是消失**：modeId 不在清单里就标 'unknown'，
// 币照常出现。拿一个错的具体值（instant）冒充已知，比说不知道更糟。
const V2_TOPIC_LAUNCHED_VIA = '0xe17326ee63967aea3e1e6982764442d7ebf35a1d616567c770ad64eba3dde205' // LaunchedVia(token, modeId, handler)
try {
  // 全史一次扫完：至今只有 4 条，成本忽略不计，而增量游标会漏掉携带的坏行。
  const viaLogs = await getLogs(V2_PORTAL, V2_TOPIC_LAUNCHED_VIA, V2_FROM_BLOCK, head)
  let fixed = 0
  for (const lg of viaLogs) {
    const token = addr(lg.topics[1])
    const modeId = parseInt(lg.topics[2], 16)
    const registered = LINES.find(line => line.modeId === modeId && line.launcher?.toLowerCase() === addr(lg.topics[3]) && line.deployBlock <= parseInt(lg.blockNumber, 16))
    const want = registered?.mode ?? 'unknown'
    const t = tokens.get(token)
    if (t) t.handlerEvidence = { ...launchProvenance(lg, 'LaunchedVia'), modeId, handler: addr(lg.topics[3]) }
    if (t && t.mode !== want) {
      console.log(`handler 玩法名修正: ${t.symbol} ${token} ${t.mode}→${want} (modeId ${modeId})`)
      t.mode = want
      fixed++
    }
    if (want === 'unknown') {
      console.log(`⚠️ modeId ${modeId} 不在清单里(handler ${addr(lg.topics[3])}) —— 新玩法上线没登记，去补 scripts/lib/launchers.json`)
    }
  }
  console.log(`LaunchedVia: ${viaLogs.length} 条，修正 ${fixed} 枚`)
} catch (e) {
  scanFailed = true
  console.log('LaunchedVia scan failed:', String(e).slice(0, 120))
}

// ---- Stock Curve mode 9: Portal provenance + handler metadata + V4 lifecycle ----
// Portal.pool is always zero for mode 9. Only the registered graduator's event
// establishes its 32-byte V4 poolId; never probe SplitSale or use the token as pool.
const stockCurveOpenedTo = prevScan.stockCurveOpened && typeof prevScan.stockCurveOpened === 'object' ? { ...prevScan.stockCurveOpened } : {}
let stockCurveRefreshed = 0
for (const { line, key, fromBlock, toBlock } of stockCurveDiscoveryPlan(LINES, stockCurveOpenedTo, { head, overlap: OVERLAP })) {
  try {
    // Stage the complete handler scan. A malformed event cannot leave half this
    // handler's tokens updated while its cursor and companions stay old.
    const staged = new Map()
    for (const log of await getLogs(line.launcher, SC.opened, fromBlock, toBlock)) {
      const token = addr(log.topics[1])
      staged.set(token, openedStockCurve(tokens.get(token), log, line))
    }
    for (const [token, row] of staged) tokens.set(token, row)
    stockCurveOpenedTo[key] = head
  } catch (error) {
    scanFailed = true
    console.log('StockCurveOpened scan incomplete; retaining cursor:', String(error).slice(0, 160))
  }
}
for (const row of tokens.values()) {
    if (row.handlerEvidence?.modeId !== 9 || row.mode !== 'stockcurve') continue
    row.mode = 'stockcurve'
    row.pool = null
    if (!row.stockCurve) { scanFailed = true; stockCurveOpenedTo[row.handlerEvidence.handler.toLowerCase()] = null; continue }
    try {
      const updated = await refreshStockCurve(row, { rpc, getLogs, head, overlap: OVERLAP })
      tokens.set(row.token, updated)
      stockCurveRefreshed++
    } catch (error) {
      scanFailed = true
      // Old state remains timestamped at its observed block. No failed cursor
      // advance and no invented zero fee, empty ledger or successful graduation.
      console.log(`Stock Curve ${row.token}: snapshot retained:`, String(error).slice(0, 160))
    }
}

// ---- wink 线(A 路)：**只认我们四个发射器发出的 WinkModeLaunched** ----
//
// ⛔ 不要改成「按 Doppler Airlock 一扫全有」，也不要按「克隆了谁」判。
// 2026-09-16 逐个链读查实：wink 的币**不是我们发的** —— WINK
// 0x4Cb8Ad81…dbDBdb 的 create2 调用方是 0x1B37D3a7…b69a(Doppler 工厂)，
// 实现 0x3be8b97f…bc599 与那个工厂**同一笔交易**部署(块 646,841)，
// bankr 等项目用的是同一份。那条轨道上别家的盘 musebook/META 24h $1,234 万、
// INU/AAPL $296 万，比我们大一到两个数量级 —— 一扫进来，Trending 整个是别人的。
// **能把我们的币和别人的币分开的，只有下面这条事件 + emitter 限定这四个地址。**
const WINK = lineOf('wink')
const winkScannedTo = { ...(prevScan.wink ?? {}) }
for (const g of WINK.launchers) {
  const key = g.address.toLowerCase()
  const from = winkScannedTo[key] ? Math.max(g.deployBlock, winkScannedTo[key] - OVERLAP) : g.deployBlock
  try {
    const logs = await getLogs(g.address, WINK.deployEvent.topic0, from, head)
    for (const lg of logs) {
      const token = addr(lg.topics[1])
      const previous = tokens.get(token)
      const meta = previous ?? await erc20Meta(token).catch(() => ({}))
      // Validate emitter + event before accepting the launch; preserve market data
      // on overlap replays, including when GT is unavailable for the entire run.
      tokens.set(token, winkLaunch(lg, WINK, previous, meta))
    }
    winkScannedTo[key] = head
    console.log(`wink ${g.gen}: ${logs.length} launches (from ${from})`)
  } catch (e) {
    scanFailed = true
    console.log(`wink ${g.gen} scan failed, cursor unchanged:`, String(e).slice(0, 120))
  }
}

// Discover V4 pool IDs through token-matched GT results. A token contract (20 bytes)
// must never become a V4 poolId (32 bytes), nor may another token's pool be used.
for (const t of tokens.values()) {
  if (t.mode !== 'wink' || t.poolId) continue
  try {
    const r = await fetch(`${GT}/tokens/${t.token}/pools?include=base_token`, { headers: { accept: 'application/json' } })
    if (r.ok) {
      const updated = applyWinkPool(t, await r.json(), Date.now())
      if (updated.poolId) { tokens.set(t.token, updated); console.log(`wink poolId: ${t.symbol} ${updated.poolId}`) }
    }
  } catch { /* Keep previous evidence; next run retries discovery. */ }
  await sleep(2_500)
}

// ---- 携带行治愈:carryPrev 原样带过来的行永远不会被重算 ----
// mode=sale 映射修上(a49136c)之前发现的固定价公募币,被记成了 instant + 无池,
// 而游标早已越过它们的发射块 —— 常规增量扫描永远到不了那里,坏行就被无限期携带
// (APPA 2026-09-10 就是这么在 Explore 上消失的,链上明明有 $75K/天的量)。
// 治法:对「无池子」的携带行每轮补问一次 saleResult,有结算池的就是被记坏的
// sale 行,当场改正。当前这样的行只有个位数,每行一个 eth_call,幂等,失败即跳过。
for (const t of tokens.values()) {
  if (!t.pool && t.mode !== 'v1' && t.mode !== 'wink' && t.handlerEvidence?.modeId !== 9) {
    const p = await salePool(t.token)
    if (p) {
      console.log(`治愈携带坏行: ${t.symbol} ${t.token} ${t.mode}→sale pool=${p}`)
      t.mode = 'sale'
      t.pool = p
    }
  }
}

// ---- 行情：GT pools/multi，30 个一批 ----
// **v2 的币排在最前面，然后才按区块从新到旧。**
//
// 原来只按 createdBlock 排。看起来合理，实际后果是：v1 还在持续出币（区块比我们大部分
// v2 币都新），于是我们自己的 13 枚要和 1000+ 枚 v1 抢那点新鲜行情的名额。
// 2026-08-18 实测 GT 免费接口在第 3 批就 429：`fresh 58, failed 956` —— 1016 枚里只有
// 58 枚拿到新价，其余全部沿用旧数据，最老的停在 08-09（九天前）。
// GENESIS 就是这么排到几十位开外的：链上真实 FDV 约 $7.7K，首页却显示 $17.2K（34 小时
// 前的化石价），差 123%。
//
// v2 一共十几枚，永远落在第 1 批，而第 1 批从来没被限流过 —— 首页看的就是这些。
// v1 拿不到新行情是可以接受的（老板 2026-08-18：「以 v2 数据为主，v1 可有可无」）。
const isV2 = (t) => t.mode !== 'v1'
// GT 的 pools/multi 对 32 字节 V4 poolId 和 20 字节池地址一视同仁（2026-09-16 实测
// 两种混在一个请求里都能返回）—— 所以这里用 gtKey，而 t.pool 保持「没有就是 null」。
const gtKey = (t) => (t.pool ?? t.poolId)?.toLowerCase() ?? null
const withPool = [...tokens.values()]
  .filter((t) => gtKey(t))
  .sort((a, b) => (isV2(b) ? 1 : 0) - (isV2(a) ? 1 : 0) || b.createdBlock - a.createdBlock)
let fresh = 0
let failed = 0
/**
 * **一个批次失败不再放弃剩下全部。**
 *
 * 原来是「某一批连败三次 → gtDown → 后面 30 多批全部跳过」,理由写的是
 * 「35 批 × 25 秒退避 = 15 分钟,cron 等不起」。**那是 cron 还是每 10 分钟时写的。**
 * 2026-08-29 改成每小时之后,15 分钟完全等得起,而那条规则的代价是:
 * 实测一轮 `fresh 59, failed 1000` —— 它在第 2 批就放弃了整轮,
 * 一千枚币的价因此停在几小时前。
 *
 * 现在要连着 5 批全败才判定 GT 整体不可用。单批失败只影响那 30 枚(它们沿用旧值)。
 */
let gtDown = false
let batchStrikeRun = 0
const GIVE_UP_AFTER = 5
const MAX_BATCHES = Number(process.env.GT_MAX_BATCHES || 0) // 本地验管线用；Actions 上不设 = 全量
for (let i = 0; i < withPool.length; i += 30) {
  const batch = withPool.slice(i, i + 30)
  let j = null
  if (MAX_BATCHES && i / 30 >= MAX_BATCHES) gtDown = true
  if (!gtDown) {
    const url = `${GT}/pools/multi/${batch.map(gtKey).join(',')}?include=base_token`
    let strikes = 0
    for (const wait of [0, 5_000, 20_000]) {
      if (wait) await sleep(wait)
      const r = await fetch(url, { headers: { accept: 'application/json' } }).catch(() => null)
      if (r?.ok) {
        j = await r.json()
        break
      }
      strikes++ // 429、5xx、网络失败一视同仁 —— 三次拿不到就是拿不到
      console.log(`  batch ${i / 30 + 1}: ${r ? r.status : 'fetch failed'}`)
    }
    if (!j && strikes >= 3) {
      batchStrikeRun++
      if (batchStrikeRun >= GIVE_UP_AFTER) {
        gtDown = true
        console.log(`GT 连续 ${GIVE_UP_AFTER} 批全败(第 ${i / 30 + 1}/${Math.ceil(withPool.length / 30)} 批),判定不可用,其余沿用旧行情`)
      }
    } else if (j) {
      batchStrikeRun = 0
    }
  }
  if (!j) {
    failed += batch.length
    for (const t of batch) if (!t.gt && prevByToken.get(t.token)?.gt) t.gt = prevByToken.get(t.token).gt
    continue
  }
  const included = j.included ?? []
  const byPool = new Map((j.data ?? []).map((p) => [p.attributes.address.toLowerCase(), p]))
  for (const t of batch) {
    const p = byPool.get(gtKey(t))
    if (p) {
      // **只存前端用到的字段。** 第一版把整份 GT 响应搬进来，1004 枚 = 2MB，
      // 每个访客每分钟拉一次 → 多刷几下就撞 GitHub Pages 的每 IP 限流，页面整个变成
      // "Rate limit exceeded"。现在每枚 ~200 字节。
      const a = p.attributes
      const baseId = p.relationships?.base_token?.data?.id
      if (t.mode === 'stockcurve' && String(baseId).toLowerCase() !== `robinhood_${t.token}`) continue // never label the stock quote price as the launched token
      const base = included.find((x) => x.id === baseId)
      const tx = a.transactions?.h24
      const img = base?.attributes?.image_url
      t.gt = {
        price: a.base_token_price_usd == null ? null : Number(a.base_token_price_usd),
        c1h: Number(a.price_change_percentage?.h1 ?? 0),
        c24h: Number(a.price_change_percentage?.h24 ?? 0),
        vol: Number(a.volume_usd?.h24 ?? 0),
        fdv: Number(a.fdv_usd ?? 0),
        tx: tx ? Number(tx.buys ?? 0) + Number(tx.sells ?? 0) : 0,
        at: a.pool_created_at ?? null,
        // 这条行情是什么时候抓的。**`at` 是池子创建时间,两回事** ——
        // 没有 pAt 就无从知道某一行的价是十分钟前的还是三周前的。
        pAt: Date.now(),
        name: a.name ?? null,
        dex: p.relationships?.dex?.data?.id ?? null,
        img: img && img !== 'missing.png' ? img : null,
      }
      fresh++
    } else if (!t.gt && prevByToken.get(t.token)?.gt) {
      t.gt = prevByToken.get(t.token).gt
    }
  }
  // **2.5 秒,不是 1.5 秒。** GT 免费档是 30 次/分钟,而 1.5 秒 = 40 次/分钟 ——
  // 那是在自己把自己限流。改成每小时跑之后,36 批 × 2.5 秒 = 90 秒,完全等得起。
  await sleep(2_500)
}
const v2Pools = withPool.filter(isV2)
// **按值比,不能按对象引用比。**
// 原来是 `prevByToken.get(t.token)?.gt !== t.gt`。自从链上发现改成增量之后,上一版发现过的币
// 是被**原对象**带过来的(carryPrev),于是 tokens 里的 t 和 prevByToken 里的是同一个对象 ——
// `t.gt = {...}` 同时改了两边,这个比较永远说「没刷新」。
// 实测:整轮 fresh 1053 / failed 0,它却报 `GT v2: 0/16 fresh` 并触发告警。
// **一个永远会响的告警,比没有告警更糟** —— 它会把真正该响的那次一起淹掉。
// 用 pAt(这一轮抓到价时写的时间戳)按值判,和对象怎么复用无关。
/**
 * **问的是「它的价旧不旧」,不是「这一轮有没有刷到它」。**
 *
 * 第一版判 `pAt >= RUN_START`。一说出名字就露馅了:它把一串 **6 分钟前**刚刷过的币
 * 报成「没拿到新行情」—— 因为这一轮没轮到它们。那不是故障,是正常的批次轮转。
 *
 * 首页展示的是价格本身,不是"刷新动作",所以门槛该按价格年龄定。两小时:
 * cron 每小时一轮,连着两轮没轮到才值得说一句。
 */
const V2_STALE_MS = 2 * 3600_000
const v2Stale = (t) => (RUN_START - (t.gt?.pAt ?? 0)) > V2_STALE_MS
const v2Fresh = v2Pools.filter((t) => !v2Stale(t)).length
console.log(`GT: fresh ${fresh}, failed ${failed}, pools ${withPool.length}, no-pool ${tokens.size - withPool.length}`)
// v2 是首页在看的那一批。它要是没拿满，说明连第 1 批都被限流了，属于要立刻处理的情况。
console.log(`GT v2: ${v2Fresh}/${v2Pools.length} 的价在 2 小时内`)
/**
 * **「从来没有过价」和「有过价但变旧了」是两回事,只有后者该报警。**
 *
 * BB(pool 0xfd2bf0d0…ff92)那个池子建了但**从来没有人交易过** —— 链上最近 20 万块里
 * Swap 事件是 0。GT 没有它的价,是因为没有价可给。这不是故障,而我那条告警为它
 * 每小时响一次,是纯噪音 —— 而噪音会把真正该响的那次一起淹掉。
 *
 * 所以拆开:没有价可给的,记一行普通信息;有过价、现在旧了的,才 WARNING。
 */
const neverPriced = v2Pools.filter((t) => !t.gt || t.gt.price == null)
const wentStale = v2Pools.filter((t) => t.gt?.price != null && v2Stale(t))
if (neverPriced.length) {
  console.log(
    `v2 里有 ${neverPriced.length} 枚还没有价(池子在,但没人交易过,GT 无从定价):` +
    neverPriced.map((t) => t.symbol ?? t.token.slice(0, 8)).join(', '),
  )
}
if (wentStale.length) {
  // **说出是哪一枚。** 原来只说「有 v2 币没拿到新行情」—— 十六枚里哪一枚?
  // 一条不说清对象的告警,只会训练人忽略所有告警;而它一旦每轮都响,
  // 真正该响的那次也会被一起忽略掉。带上符号和它的价有多旧,才谈得上处理。
  const stale = wentStale
    .map((t) => {
      const ageH = t.gt?.pAt ? ((RUN_START - t.gt.pAt) / 3600_000).toFixed(1) + 'h' : '从没抓到过'
      return `${t.symbol ?? t.token.slice(0, 8)}(${ageH})`
    })
  console.log(`WARNING: ${stale.length} 枚 v2 币没拿到新行情,首页会显示过期价格 —— ${stale.join(', ')}`)
}

// ---- 内盘（bonding curve）行情：GT 索引不到，自己从合约算 ----
//
// 内盘币还没建 Uniswap 池，GT 里根本不存在，所以首页一直显示 "On the curve" + 一排横杠。
// 但这些数据我们自己全有：报价是 CurveSale 的纯函数，成交量和笔数在它自己的
// Bought / Sold 事件里。一次 eth_call + 一次 getLogs 就够，不欠任何第三方。
//
// 刻意复用 `gt` 这个字段名和结构 —— 前端照着它渲染，这样内盘币不用改一行前端就能显示。
const CURVE_OF = '0x05adc47e' // curveOf(address)
const NET_IN_FOR = '0x4904ad2f' // netInFor(uint256) —— 买 1 枚要付多少 quote，恒有定义
const TOPIC_BOUGHT = '0x27330bd7589580547b6437e08f9c60653de63691d2d2b2c13bff9ee67da2a68d' // Bought(address,uint256,uint256,uint256,uint256)
const TOPIC_SOLD = '0xe029f26dbcf8c42dd2f352c10214a7fc26773dc62482c6241334a0402ac09a80' // Sold(address,uint256,uint256,uint256)

async function ethCall(to, data) {
  return rpc('eth_call', [{ to, data }, 'latest'])
}

async function curveMarket(t, ethUsd) {
  const curve = '0x' + (await ethCall(V2_PORTAL, CURVE_OF + t.token.slice(2).padStart(64, '0'))).slice(26)
  if (/^0x0+$/.test(curve)) return null
  // 买 1 枚要付多少 quote（wei）→ 这就是当前挂单价
  const oneToken = (10n ** 18n).toString(16).padStart(64, '0')
  const raw = await ethCall(curve, NET_IN_FOR + oneToken).catch(() => null)
  if (!raw || raw === '0x') return null
  const priceEth = Number(BigInt(raw)) / 1e18
  const supRaw = await ethCall(t.token, '0x18160ddd').catch(() => null) // totalSupply()
  const supply = supRaw ? Number(BigInt(supRaw)) / 1e18 : 0
  return { curve, priceUsd: priceEth * ethUsd, fdv: priceEth * ethUsd * supply }
}

// ETH/USD：**从链上的 USDG/WETH 池直接算**，不问 GT。
//
// 第一版写的是找 GT 要 WETH 报价 —— 本地一跑就露馅：GT 对我们直接 429，
// ethUsd = 0，内盘一枚都定不了价。把内盘的显示挂在那个正在限流的接口上，
// 等于把刚修好的毛病原样搬到新功能里。
//
// 这条链上有 USDG（6 位小数），0.01% 档那个池子流动性最好。
// WETH(0x0bd7…) < USDG(0x5fc5…)，所以 WETH 是 token0，
// sqrtPriceX96² 得到的是「每 WETH 原始单位换多少 USDG 原始单位」，
// 再乘 10^(18-6) 换成人类单位。2026-08-18 实测得 $1,897.16，与 GT 口径一致。
const USDG_WETH_POOL = '0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca'
let ethUsd = 0
try {
  const slot0 = await ethCall(USDG_WETH_POOL, '0x3850c7bd') // slot0()
  const sqrtX96 = BigInt('0x' + slot0.slice(2, 66))
  const ratio = Number(sqrtX96) / 2 ** 96
  ethUsd = ratio * ratio * 10 ** 12
} catch (e) {
  console.log(`ETH 价读取失败: ${String(e).slice(0, 80)}`)
}
if (!(ethUsd > 100 && ethUsd < 100_000)) {
  // 读出个离谱的数就当没读到 —— 宁可内盘不显示，也不能把错价挂到首页上
  console.log(`ETH 价异常 (${ethUsd})，内盘行情本轮跳过`)
  ethUsd = 0
}

const curveTokens = [...tokens.values()].filter((t) => !t.pool && t.mode === 'curve')
let curveOk = 0
if (curveTokens.length && ethUsd > 0) {
  for (const t of curveTokens) {
    try {
      const m = await curveMarket(t, ethUsd)
      if (!m) continue
      const head2 = Number(await rpc('eth_blockNumber', []))
      const logs = [...(await getLogs(m.curve, TOPIC_BOUGHT, V2_FROM_BLOCK, head2)), ...(await getLogs(m.curve, TOPIC_SOLD, V2_FROM_BLOCK, head2))]
      // Bought(buyer, quoteIn, tokensOut, fee, refund) / Sold(seller, tokensIn, quoteOut, fee)
      // 只数条数与 quote 侧金额；两个事件的第 1 个非索引参数都是 quote 或 token 数量，
      // 这里按 topic 区分，认不出的就不计入，宁可少算也不瞎算。
      let vol = 0
      let tx = 0
      for (const lg of logs) {
        const t0 = lg.topics?.[0]
        if (t0 === TOPIC_BOUGHT) {
          // Bought(buyer, amountIn, tokensOut, fee+tax, refund)
          // **要减掉 refund**：amountIn 是用户发出的总额，超过单账号配额的部分会在同一笔里
          // 原路退回。直接拿 amountIn 当成交额会虚报 —— CURVE 这一枚实测能虚报出好几倍。
          const sent = BigInt('0x' + word(lg.data, 0))
          const refund = BigInt('0x' + word(lg.data, 3))
          vol += Number(sent > refund ? sent - refund : 0n) / 1e18
          tx++
        } else if (t0 === TOPIC_SOLD) {
          vol += Number(BigInt('0x' + word(lg.data, 1))) / 1e18
          tx++
        }
      }
      t.gt = {
        price: m.priceUsd,
        c1h: 0,
        c24h: 0,
        vol: vol * ethUsd,
        fdv: m.fdv,
        tx,
        at: null,
        // 这条行情是什么时候抓的。**`at` 是池子创建时间,两回事** ——
        // 没有 pAt 就无从知道某一行的价是十分钟前的还是三周前的。
        pAt: Date.now(),
        name: `${t.symbol} · curve`,
        dex: 'dontblink-curve',
        img: null,
      }
      curveOk++
    } catch (e) {
      console.log(`curve ${t.symbol}: ${String(e).slice(0, 80)}`)
    }
  }
}
console.log(`curve: ${curveOk}/${curveTokens.length} priced (ETH=$${ethUsd})`)

if (fresh === 0 && tokens.size === 0) {
  console.error('nothing to write')
  process.exit(1)
}

// 被同名靓号版取代的旧发行 —— 链上永远在，但不进首页。只放这里、不放前端：改名单不用发版。
const SUPERSEDED = new Set([
  '0x51b5b3f3e3c4c2c6fe71e584ed91dcff61c738ff', // DONTBLINK Genesis（08-16 首发，非靓号）→ 0x50DA…CDbDb
  '0x49fcfa44d30f1e279954f82a321676d2e77640b9', // DONTBLINK Curve → 0x6f72…6dBDb
  '0xc11788e9e7199c662813574ab7e2018dd27c4d01', // DONTBLINK Drop → 0x4C7E…7dbdb
  '0x1635df31006e4b1020b27a548d6c614960e1dbdb', // DONTBLINK Vault 误绑 @dontblinkfamily（前团队号）→ 0x4e95…f0DbDb 绑 @dontblink_cto
])
// **扫描失败过就把上一版里缺掉的补回来。**
//
// 2026-08-28 实测:Robinhood RPC 回 `Too Many Requests`,三个链上扫描全挂,
// 而 v1 只剩静态存档的 999 枚、v2 一枚不剩 —— 脚本照样把这份残缺列表写出去并发布,
// 站点因此少了 60 枚币(包括全部 v2,也就是我们现在真正在发的那些),一句报错都没有。
//
// 扫描失败的意思是「这一轮我们没看清」,不是「这些币没了」。上一版是我们看清过的,
// 拿它补上;下一轮扫描成功时自然会覆盖回来。
if (scanFailed) {
  let restored = 0
  for (const t of prev?.tokens ?? []) {
    const key = String(t.token ?? '').toLowerCase()
    if (key && !tokens.has(key)) { tokens.set(key, t); restored++ }
  }
  console.log(`链上扫描失败,从上一版补回 ${restored} 枚 —— 不用残缺的覆盖完整的`)
}

// **元数据更新要落到已知的币上,不能只落到本轮 Launched 日志里的币上。**
// amendMetadata 改的多半是老币 —— 老币是 carryPrev 从上一版原样带过来的,不会再过
// Launched 循环;只在那个循环里应用 v2Images,老币的头像就永远停在发射那一刻。
let amended = 0
for (const [token, img] of v2Images) {
  const t = tokens.get(token)
  if (t && t.imageUrl !== img) { t.imageUrl = img; amended++ }
}
if (amended) console.log(`元数据更新落到 ${amended} 枚已知币上`)

// Recompute even when GT falls back to a carried price; its timestamp remains
// unchanged. A failed live supply read leaves valuation unknown, never at 1B.
const list = [...tokens.values()].map(row => withStockCurveSupply(row, head)).filter((t) => !SUPERSEDED.has(t.token)).sort((a, b) => b.createdBlock - a.createdBlock)

// **写出前对 imageUrl 再过一遍闸。** carryPrev 带过来的行不会再经过 imageFromTokenURI ——
// 修复之前记下的坏值（或别的写入者写进来的）会被无限期携带，而 SPA、seo.mjs、tokenlist.mjs
// 都直接读这个字段。只放行合格的栅格 data URI、http(s) URL 与站内路径，其余置 null。
let scrubbedImages = 0
for (const row of list) {
  if (row.imageUrl == null) continue
  const safe = sanitizeImageRef(row.imageUrl)
  if (safe !== row.imageUrl) { row.imageUrl = safe; scrubbedImages++ }
}
if (scrubbedImages) console.log(`imageUrl: ${scrubbedImages} 条不合格的图片引用已置空`)

// 最后一道闸:扫描失败时列表**不许比上一版短**。补回逻辑应该已经保证了这一点,
// 但这个判断是免费的,而它挡住的是「站上少了几十枚币」这种没人会立刻发现的事故。
if (scanFailed && prev?.tokens?.length && list.length < prev.tokens.length) {
  console.log(`拒绝写入:扫描失败且列表从 ${prev.tokens.length} 缩到 ${list.length},保留上一版`)
  await writeScanStatus('partial_scan_snapshot_retained', head)
  process.exit(0)
}
await mkdir('data', { recursive: true })
// 游标:扫成功的那条才前进,失败的沿用上一版的位置。
const scan = {
  v1: v1ScannedTo ?? prevScan.v1 ?? null,
  v2: v2ScannedTo ?? prevScan.v2 ?? null,
  v2meta: v2MetaScannedTo ?? prevScan.v2meta ?? null,
  wink: winkScannedTo,
  stockCurveOpened: stockCurveOpenedTo,
}
await writeFile('data/ours.json', JSON.stringify({ at: fresh > 0 || stockCurveRefreshed > 0 ? Date.now() : (prev?.at ?? Date.now()), scan, tokens: list }))
console.log(`游标 → v1=${scan.v1} v2=${scan.v2}`)
console.log(`ours.json written: ${list.length} tokens`)

await writeScanStatus(scanFailed ? 'partial_scan' : null, head)

// GMGN API: derived from exactly the ours.json written above; failure aborts the snapshot.
console.log("verified API:", await (await import("./gmgn-api/run.mjs")).updateRegistry(process.cwd(), undefined, { refreshLifecycle: true }));
