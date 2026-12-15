import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { homedir as homedirPath } from 'node:os'

/**
 * 官方平台的余额与配额查询。
 *
 * 与 `balance.js` 里那套「中转站通用探测」不同：官方平台的接口各不相同，
 * 响应结构也没有统一标准，只能一家一个适配器。
 *
 * 两类结果：
 *
 *  1. **余额型**（DeepSeek / OpenRouter / SiliconFlow / Novita）
 *     给一个美元数额，页面显示 `余额 $12.34`。
 *
 *  2. **配额型**（Kimi / GLM 的 Coding Plan）
 *     给若干「时间窗口 + 已用/上限」，页面画进度条并显示重置时间，
 *     例如 `5-hour 40% used  2h 后重置`。
 *
 * 设计约束：不抛异常。查询失败只返回 `{ ok:false, error }`，
 * 因为余额是辅助信息，不该让整个页面挂掉。
 */

/** 平台识别：按 baseURL 的主机名匹配。顺序重要，更具体的放前面。 */
const HOST_PATTERNS = [
  { id: 'deepseek', test: /(^|\.)api\.deepseek\.com$/ },
  { id: 'kimi', test: /(^|\.)api\.kimi\.com$/ },
  { id: 'glm', test: /(^|\.)(open\.bigmodel\.cn|api\.z\.ai)$/ },
  { id: 'minimax', test: /(^|\.)api\.minimax\.(io|chat)$/ },
  { id: 'openrouter', test: /(^|\.)openrouter\.ai$/ },
  { id: 'siliconflow', test: /(^|\.)api\.siliconflow\.(cn|com)$/ },
  { id: 'novita', test: /(^|\.)api\.novita\.ai$/ },
  { id: 'stepfun', test: /(^|\.)api\.stepfun\.(ai|com)$/ },
  // OpenCode Go（opencode.ai）：订阅制，配额在 `{base}/usage`，
  // 返回 rolling / weekly / monthly 三个窗口的已用百分比与重置时间。
  // 主机只有一个，路径前缀（/inference/go/v1、/zen/go/v1）两种都存在。
  { id: 'opencode-go', test: /(^|\.)opencode\.ai$/ },
  // 火山方舟（豆包）：余额在 /api/v3/billing/balance，需 AK/SK 或 API Key
  { id: 'volcano', test: /(^|\.)ark\.cn-beijing\.volces\.com$/ },
  // 阿里百炼（通义千问）：官方没有公开的余额接口，只识别以便给出准确说明
  { id: 'qwen', test: /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/ },
  // 小米 MiMo：api 与 token-plan 两个域名。余额接口实测全部 404，
  // 识别它们是为了给出准确提示，而不是让用户对着 404 猜。
  { id: 'mimo', test: /(^|\.)(api|token-plan-cn)\.xiaomimimo\.com$/ },
  { id: 'anthropic', test: /(^|\.)api\.anthropic\.com$/ },
  { id: 'openai', test: /(^|\.)api\.openai\.com$/ },
  // 下面两个能识别但**不支持查询**，识别它们只是为了给出准确说明，
  // 而不是让用户对着一个含糊的 404 猜。
  // ChatGPT 订阅额度绑定在账号 OAuth token 上，API key 请求会返回 403；
  // Gemini 没有公开的配额接口。
  { id: 'codex', test: /(^|\.)(chatgpt\.com|chat\.openai\.com)$/ },
  { id: 'gemini', test: /(^|\.)(generativelanguage\.googleapis\.com|aistudio\.google\.com)$/ },
]

/**
 * 从 baseURL 识别官方平台。
 *
 * @returns {string|undefined} 平台 id；识别不出返回 undefined（走中转站探测）
 */
export function detectProvider(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl === '') return undefined
  let host
  try {
    host = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).hostname
  } catch {
    return undefined
  }
  for (const pattern of HOST_PATTERNS) {
    if (pattern.test.test(host)) return pattern.id
  }
  return undefined
}

/** 各平台的展示名，供页面标注。 */
export const PROVIDER_LABELS = {
  deepseek: 'DeepSeek',
  kimi: 'Kimi (Moonshot)',
  glm: '智谱 GLM',
  minimax: 'MiniMax',
  openrouter: 'OpenRouter',
  siliconflow: 'SiliconFlow',
  novita: 'Novita AI',
  stepfun: '阶跃星辰',
  volcano: '火山方舟（豆包）',
  qwen: '阿里百炼（通义千问）',
  mimo: '小米 MiMo',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  codex: 'ChatGPT (Codex)',
  gemini: 'Google Gemini',
  'opencode-go': 'OpenCode Go',
}

/**
 * 从 pi-ai 的模型目录读取模型能力。
 *
 * 目录文件在 `@earendil-works/pi-ai/dist/providers/data/*.json`，每个模型带：
 *   - `reasoning`：是否推理模型
 *   - `thinkingLevelMap`：支持的思考档位（值为 null 表示该档不支持）
 *   - `contextWindow` / `maxTokens`：容量
 *   - `input`：接受的输入类型（text / image）
 *
 * 这些是权威数据，比让用户逐个手填准确得多，也省掉二次配置。
 *
 * 读取失败不抛异常——目录是可选增强，读不到就返回空映射，页面退回手填。
 */
export function loadModelCatalog({ dataDir, home } = {}) {
  const catalog = {}
  try {
    
    const dir = dataDir ?? findCatalogDir({ home })
    if (dir === null) return catalog
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      let parsed
      try { parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
      // 结构：{ <api>: { 'chat:<id>': { id, reasoning, thinkingLevelMap, ... } } }
      for (const models of Object.values(parsed)) {
        if (models === null || typeof models !== 'object') continue
        for (const entry of Object.values(models)) {
          if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') continue
          // 同一个 id 可能在多个 provider 下出现，合并时以「能力更全」的为准
          const existing = catalog[entry.id]
          const info = {
            reasoning: entry.reasoning === true,
            thinkingLevels: levelsFromMap(entry.thinkingLevelMap),
            contextWindow: numberOrUndefined(entry.contextWindow),
            maxTokens: numberOrUndefined(entry.maxTokens),
            input: Array.isArray(entry.input) ? entry.input : undefined,
          }
          catalog[entry.id] = existing === undefined ? info : mergeCapability(existing, info)
        }
      }
    }
  } catch { /* 目录不可读时返回空映射 */ }
  return catalog
}

const catalogEndpointCache = new Map()
const CATALOG_ENDPOINT_TTL_MS = 300_000

/**
 * pi-ai 目录里每个 provider 的默认端点。
 *
 * 目录文件是 `providers/data/<provider>.json`，形如：
 *   { "openai-completions": { "chat:deepseek-v4.1-flash": { baseUrl, api, … } } }
 * 同一 provider 下的模型可能分属多个 api，**也可能分属多个 baseUrl**
 * （opencode-go 就有 24 个模型在 `…/go/v1`、5 个在 `…/go`）。所以按出现
 * 次数投票：用得最多的那个才是该 provider 的默认端点，api 跟着它走。
 *
 * 为什么需要：DSH 允许 provider 只写 `apiKeyEnv` 而不写 `baseURL`，地址由
 * pi-ai 内置目录在运行时补齐。token-metrics 的「模型接入 → 可添加」早先只
 * 读配置文本，这类 provider（例如 opencode-go）会被整条漏掉。
 *
 * `modelIds` 是这个 provider 在目录里收录的全部模型 id。带出来是为了让同步
 * 侧判断「配置里的模型是否都认得」：只有全部认得，才能把协议与地址完全交给
 * 目录（见 sync.js 的 `catalogRoutePlan()`）。只要有一个不认得就必须显式写
 * `api`/`baseURL`，否则 DSH 解析该模型时拿不到协议，strict 校验会拒绝写入。
 *
 * @returns {Record<string, {baseUrl: string, api?: string, modelIds: string[]}>}
 */
export function loadCatalogEndpoints({ dataDir, home, ttlMs = CATALOG_ENDPOINT_TTL_MS } = {}) {
  try {
    const dir = dataDir ?? findCatalogDir({ home })
    if (dir === null) return {}
    const cached = catalogEndpointCache.get(dir)
    if (ttlMs > 0 && cached !== undefined && Date.now() - cached.at < ttlMs) return cached.endpoints
    const endpoints = {}
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      let parsed
      try { parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
      // baseUrl -> { count, apis }：同一 provider 内按模型数投票
      const votes = new Map()
      const modelIds = new Set()
      for (const models of Object.values(parsed)) {
        if (models === null || typeof models !== 'object') continue
        for (const entry of Object.values(models)) {
          if (entry === null || typeof entry !== 'object') continue
          // 模型 id 与 baseUrl 分开收集：id 认得就算「目录知道这个模型」，
          // 与它是否声明了地址无关。
          if (typeof entry.id === 'string' && entry.id !== '') modelIds.add(entry.id)
          if (typeof entry.baseUrl !== 'string' || entry.baseUrl === '') continue
          let vote = votes.get(entry.baseUrl)
          if (vote === undefined) {
            vote = { count: 0, apis: new Map() }
            votes.set(entry.baseUrl, vote)
          }
          vote.count += 1
          if (typeof entry.api === 'string' && entry.api !== '') {
            vote.apis.set(entry.api, (vote.apis.get(entry.api) ?? 0) + 1)
          }
        }
      }
      let best
      for (const [baseUrl, vote] of votes) {
        if (best === undefined || vote.count > best.vote.count) best = { baseUrl, vote }
      }
      if (best === undefined) continue
      // api 也按模型数投票：同一个 baseUrl 下混着多种协议时，取占比最大的那种
      let api = ''
      let apiCount = -1
      for (const [candidate, count] of best.vote.apis) {
        if (count > apiCount) { api = candidate; apiCount = count }
      }
      const endpoint = { baseUrl: best.baseUrl, modelIds: [...modelIds].sort() }
      if (api !== '') endpoint.api = api
      endpoints[name.slice(0, -'.json'.length)] = endpoint
    }
    catalogEndpointCache.set(dir, { at: Date.now(), endpoints })
    return endpoints
  } catch {
    // 目录不可读时返回空映射：页面退回「只认配置里显式写了地址的 provider」
    return {}
  }
}

/**
 * 把 DSH 配置行里的 provider 端点摊平，供「模型接入 → 可添加」使用。
 *
 * 配置有两层：用户 override 与继承值。两层都要看，否则会漏掉写在 profile
 * 里的 providers（实测就是这种情况）。provider 的 baseURL 允许省略，此时用
 * pi-ai 目录里的默认端点兜底，并在 `source` 上标明来源，便于排查。
 *
 * 纯函数，不碰 ctx，便于单测。
 *
 * `apiKeyEnv` 是 DSH 里该 provider 的凭据引用名（形如 `OPENCODE_GO_API_KEY`）。
 * 带出来是为了让「添加」表单不必再让用户粘贴一遍已经存在的 key —— 宿主侧
 * `resolveSiteKey()` 本来就是按这个名字读 DSH 凭据服务的。
 *
 * @param {object} [options]
 * @param {Array} [options.rows] `configEditor.configuration()` 的结果
 * @param {Record<string, {baseUrl: string, api?: string, modelIds?: string[]}>} [options.catalog]
 *   `loadCatalogEndpoints()` 的结果
 * @returns {Array<{id:string,label:string,baseUrl:string,configRow:string,
 *   source:'config'|'catalog',apiKeyEnv?:string,api?:string}>}
 */
export function collectProviderEndpoints({ rows, catalog } = {}) {
  const out = []
  const seen = new Set()
  const fallback = catalog !== null && typeof catalog === 'object' ? catalog : {}
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = row?.entry?.options?.id ?? ''
    for (const layer of [row?.override, row?.inherited]) {
      if (layer === null || typeof layer !== 'object') continue
      const providers = layer.providers
      if (providers !== null && typeof providers === 'object') {
        for (const [name, entry] of Object.entries(providers)) {
          if (seen.has(name)) continue
          const configured = entry?.baseURL ?? entry?.baseUrl ?? entry?.base_url
          const fromConfig = typeof configured === 'string' && configured !== ''
          const base = fromConfig ? configured : fallback[name]?.baseUrl
          if (typeof base !== 'string' || base === '') continue
          seen.add(name)
          // 凭据引用名与协议：配置里有就用配置的，没有就用目录推断的
          const keyEnv = entry?.apiKeyEnv ?? entry?.apiKey_env
          const api = entry?.api ?? fallback[name]?.api
          out.push({
            id: name,
            label: String(entry?.displayName ?? entry?.display_name ?? name),
            // **不要**归一化：这里是从 DSH 已有配置**读回**给用户看，
            // 必须如实反映存的是什么。早先调了 normalizeBaseUrl，
            // DSH 里写的 `https://x/v1` 会被显示成 `https://x`，
            // 用户看到的和实际配置不一致。
            baseUrl: String(base).trim(),
            configRow: id,
            source: fromConfig ? 'config' : 'catalog',
            ...(typeof keyEnv === 'string' && keyEnv !== '' ? { apiKeyEnv: keyEnv } : {}),
            ...(typeof api === 'string' && api !== '' ? { api } : {}),
          })
        }
      }
      // 单 provider 形态：baseURL 直接挂在配置顶层
      const direct = layer.baseURL ?? layer.baseUrl ?? layer.base_url
      if (typeof direct === 'string' && direct !== '' && id !== '' && !seen.has(id)) {
        seen.add(id)
        const keyEnv = layer.apiKeyEnv ?? layer.apiKey_env
        const api = layer.api ?? fallback[id]?.api
        out.push({
          id,
          label: String(layer.displayName ?? id),
          // 同上：读回时保留原样，不剥 /v1
          baseUrl: String(direct).trim(),
          configRow: id,
          source: 'config',
          ...(typeof keyEnv === 'string' && keyEnv !== '' ? { apiKeyEnv: keyEnv } : {}),
          ...(typeof api === 'string' && api !== '' ? { api } : {}),
        })
      }
    }
  }
  return out
}

/**
 * 判断一条凭据引用名在宿主凭据服务里是否**已经配好**。
 *
 * 只读、只取布尔值，不碰密钥内容（`describe` 返回的是脱敏状态）。
 * 用途：新增供应商时，如果 DSH 里已经有同名凭据，就不必让用户把同一把
 * key 再粘贴一遍 —— 运行时的 `resolveSiteKey()` 本来就是按这个名字取值。
 *
 * @param {{describe?: Function}} [credentials] 宿主的 credentials 服务
 * @param {string} name 凭据引用名（形如 `OPENCODE_GO_API_KEY`）
 * @returns {Promise<boolean>}
 */
export async function credentialConfigured(credentials, name) {
  if (credentials === undefined || credentials === null) return false
  if (typeof name !== 'string' || name === '') return false
  try {
    const info = await credentials.describe?.(name)
    return info?.configured === true
  } catch {
    return false
  }
}

/** 把 thinkingLevelMap 转成「支持哪些档位」。 */
function levelsFromMap(map) {
  if (map === null || map === undefined || typeof map !== 'object') return undefined
  // 值为 null 表示该档不支持；有非 null 值才算支持。
  // `off` 特殊：值为 'none' 之类也算支持（能关掉推理）。
  return Object.entries(map)
    .filter(([, wire]) => wire !== null && wire !== undefined)
    .map(([level]) => level)
}

/** 合并两个能力信息，取更完整的。 */
function mergeCapability(a, b) {
  return {
    reasoning: a.reasoning || b.reasoning,
    thinkingLevels: a.thinkingLevels ?? b.thinkingLevels,
    contextWindow: a.contextWindow ?? b.contextWindow,
    maxTokens: a.maxTokens ?? b.maxTokens,
    input: a.input ?? b.input,
  }
}

function numberOrUndefined(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 定位 pi-ai 的模型目录。
 *
 * 不能只靠 `createRequire` 从插件目录解析：pi-ai 装在 DSH profile 的
 * node_modules 下，插件目录里看不到它。所以按优先级依次尝试：
 *   1. 插件自己的解析路径
 *   2. `$DSH_HOME/profiles/<profile>/node_modules/...`
 *   3. `$DSH_HOME/node_modules/...`
 *
 * @param {object} [options]
 * @param {string} [options.home] DSH home，默认读环境变量
 * @returns {string|null}
 */
export function findCatalogDir({ home } = {}) {
  const candidates = []
  const root = home ?? process.env.DSH_HOME ?? join(homedirPath(), '.dsh')
  const rel = 'node_modules/@earendil-works/pi-ai/dist/providers/data'
  /**
   * DSH 0.3 bundles its own pi-ai 1.9 catalog at the DSH installation root.
   * Older plugin code checked only the profile's shared node_modules, where a
   * stale npx pi-ai (0.85.1) may remain and advertise model IDs removed by the
   * running DSH. Sync could then omit api/baseURL for a model DSH no longer knows,
   * and strict route validation rejects it ("model ... needs an api").
   *
   * DSH_INSTALL_DIR points at <dsh>/node_modules/@deepseek-ai/dsh, so two parent
   * directories reach <dsh>/node_modules. Prefer this runtime-matched catalog over
   * plugin-local/profile caches; retain old locations as fallbacks for older hosts.
   */
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    candidates.push(join(dirname(dirname(installDir)), '@earendil-works/pi-ai/dist/providers/data'))
  }
  // The active DSH catalog is authoritative. Only use a package-local copy if the
  // runtime did not expose its installation path or has no bundled pi-ai catalog.
  try {
    const requireFn = createRequire(import.meta.url)
    for (const spec of ['@earendil-works/pi-ai/package.json', 'pi-ai/package.json']) {
      try {
        candidates.push(join(dirname(requireFn.resolve(spec)), 'dist/providers/data'))
        break
      } catch { /* 换下一个 spec */ }
    }
  } catch { /* 无 createRequire */ }

  // pnpm 把多数组依赖提升到 `profiles/node_modules`（所有 profile 共用）。
  // 开发时用 `link:` 装的插件按 realpath 解析，上面第 1 步（从插件目录
  // require）会失败，所以这里必须显式看一眼共享位置。
  candidates.push(join(root, 'profiles', 'node_modules',
    '@earendil-works/pi-ai/dist/providers/data'))
  const profileName = process.env.DSH_PROFILE
  if (profileName !== undefined && profileName !== '') {
    candidates.push(join(root, 'profiles', profileName, rel))
  }
  // 环境变量没给 profile 时，直接扫 profiles 目录下的每个 profile。
  // 宿主不一定把 DSH_PROFILE 传进来，靠环境变量会漏。
  try {
    const profilesDir = join(root, 'profiles')
    if (existsSync(profilesDir)) {
      for (const name of readdirSync(profilesDir)) {
        const candidate = join(profilesDir, name, rel)
        if (existsSync(candidate)) candidates.push(candidate)
      }
    }
  } catch { /* 没有 profiles 目录 */ }
  candidates.push(join(root, rel))

  for (const candidate of candidates) {
    try { if (existsSync(candidate)) return candidate } catch { /* 继续 */ }
  }
  return null
}

/**
 * 模型能力目录的可用性说明。
 *
 * 背景：插件原本从 `@earendil-works/pi-ai` 的 `dist/providers/data/*.json`
 * 读取 1241 个模型的能力（上下文窗口、输出上限、思考档位、附件支持）。
 * 实测 DSH 0.21 起该包**不再安装到 profile 的 node_modules**，目录已不可得。
 *
 * 这不是崩溃性问题：`loadModelCatalog` 找不到目录时返回空表，用户手动填写
 * 能力仍然可用。但「勾选模型自动填好能力」这项便利功能会失效，所以要能
 * 明确告诉用户原因，而不是让他以为是插件坏了。
 *
 * @param {object} [options]
 * @param {string} [options.home] DSH_HOME
 * @returns {{available: boolean, dir: string|null, reason: string}}
 */
export function catalogStatus({ home } = {}) {
  const dir = findCatalogDir({ home })
  if (dir !== null) return { available: true, dir, reason: '' }
  return {
    available: false,
    dir: null,
    reason: '模型能力目录不可用（@earendil-works/pi-ai 未安装到 profile）；'
      + '可手动填写上下文窗口与输出上限，功能不受影响',
  }
}

//#region 工具

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** 发一个 GET 并尽力解析 JSON；失败返回 undefined。 */
async function getJson(url, apiKey, fetchImpl, extraHeaders = {}, timeoutMs = 12_000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timer = controller === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = {
      accept: 'application/json',
      'user-agent': 'dsh-token-metrics',
      ...extraHeaders,
    }
    if (typeof apiKey === 'string' && apiKey !== '') {
      headers.authorization = `Bearer ${apiKey}`
    }
    const response = await fetchImpl(url, { headers, signal: controller?.signal, redirect: 'error' })
    if (!response.ok) return { status: response.status }
    const body = await response.json().catch(() => undefined)
    return { status: response.status, body }
  } catch (error) {
    return { status: 0, error: error?.message ?? String(error) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 把一个「已用 / 上限」窗口归一化成配额条目。
 *
 * `used` 与 `limit` 必须同单位。页面据此算百分比。
 */
function quota(label, used, limit, resetsAt, unit) {
  const usedNum = num(used)
  const limitNum = num(limit)
  if (usedNum === undefined && limitNum === undefined) return undefined
  return {
    label,
    used: usedNum,
    limit: limitNum,
    resetsAt: num(resetsAt),
    unit: typeof unit === 'string' ? unit : undefined,
  }
}

//#endregion

//#region 余额型适配器

/** DeepSeek：/user/balance 返回 balance_infos 数组。 */
async function probeDeepseek({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const result = await getJson(`${origin}/user/balance`, apiKey, fetchImpl)
  if (result.body === undefined) {
    return { ok: false, error: result.error ?? `HTTP ${result.status}` }
  }
  const infos = Array.isArray(result.body.balance_infos) ? result.body.balance_infos : []
  // 优先取 USD，其次取第一条（有的账号只有 CNY）
  const usd = infos.find((entry) => String(entry?.currency ?? '').toUpperCase() === 'USD')
  const picked = usd ?? infos[0]
  const total = num(picked?.total_balance)
  if (total === undefined) return { ok: false, error: '响应里没有 total_balance' }
  return {
    ok: true,
    kind: 'balance',
    // 非美元的金额不做换算（汇率因平台而异），标注原始币种
    usd: String(picked?.currency ?? '').toUpperCase() === 'USD' ? total : undefined,
    raw: total,
    currency: String(picked?.currency ?? '').toUpperCase() || undefined,
    isAvailable: result.body.is_available !== false,
  }
}

/** OpenRouter：/api/v1/credits 返回 total_credits / total_usage。 */
async function probeOpenrouter({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const result = await getJson(`${origin}/api/v1/credits`, apiKey, fetchImpl)
  const data = result.body?.data ?? result.body
  const total = num(data?.total_credits)
  const used = num(data?.total_usage)
  if (total === undefined) return { ok: false, error: result.error ?? '响应里没有 total_credits' }
  return {
    ok: true,
    kind: 'balance',
    usd: used === undefined ? total : total - used,
    usedUsd: used,
    limitUsd: total,
  }
}

/** SiliconFlow：返回 totalBalance（字符串金额）。 */
async function probeSiliconflow({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  // 官方接口在 /v1/user/info
  for (const path of ['/v1/user/info', '/user/info']) {
    const result = await getJson(`${origin}${path}`, apiKey, fetchImpl)
    const data = result.body?.data ?? result.body
    const total = num(data?.totalBalance ?? data?.balance)
    if (total !== undefined) {
      return { ok: true, kind: 'balance', usd: total, currency: 'CNY' }
    }
  }
  return { ok: false, error: '没有找到余额字段' }
}

/** Novita：/v1/user/balance 返回 balance_infos 或可用余额。 */
async function probeNovita({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  // Novita 的余额接口在 v3 下（实测自 CC Switch 的实现）
  for (const path of ['/v3/user/balance', '/v1/user/balance', '/user/balance']) {
    const result = await getJson(`${origin}${path}`, apiKey, fetchImpl)
    const body = result.body
    if (body === undefined) continue
    const infos = Array.isArray(body.balance_infos) ? body.balance_infos : []
    const usd = infos.find((entry) => String(entry?.currency ?? '').toUpperCase() === 'USD')
    const total = num(usd?.total_balance ?? body.balance ?? body.total_balance)
    if (total !== undefined) {
      return {
        ok: true, kind: 'balance',
        usd: usd !== undefined || !infos.length ? total : undefined,
        raw: total,
        currency: usd === undefined && infos.length ? String(infos[0]?.currency ?? '') : 'USD',
      }
    }
  }
  return { ok: false, error: '没有找到余额字段' }
}

/** 阶跃星辰：/v1/accounts 或 /user/balance。 */
async function probeStepfun({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  // 阶跃星辰的余额在 /v1/accounts 下（实测自 CC Switch 的实现）
  for (const path of ['/v1/accounts', '/v1/user/balance', '/user/balance']) {
    const result = await getJson(`${origin}${path}`, apiKey, fetchImpl)
    const data = result.body?.data ?? result.body
    const total = num(data?.balance ?? data?.total_balance)
    if (total !== undefined) {
      return { ok: true, kind: 'balance', usd: total, currency: 'CNY' }
    }
  }
  return { ok: false, error: '没有找到余额字段' }
}

/**
 * 火山方舟（豆包）：/api/v3/billing/balance。
 *
 * 实测该端点存在（无鉴权返回 401），返回结构未公开文档化，
 * 所以按多个可能的字段名尝试；都拿不到就明确说「没找到余额字段」，
 * 而不是编一个 0。
 */
async function probeVolcano({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const candidate = [
    '/api/v3/billing/balance',
    '/api/v3/account/balance',
    '/api/v3/billing/account',
  ]
  for (const path of candidate) {
    const result = await getJson(`${origin}${path}`, apiKey, fetchImpl)
    if (result.body === undefined) continue
    const data = result.body?.data ?? result.body?.result ?? result.body
    const total = num(data?.balance ?? data?.available_balance ?? data?.total_balance ?? data?.remain)
    if (total !== undefined) {
      return { ok: true, kind: 'balance', usd: total, currency: 'CNY' }
    }
  }
  return { ok: false, error: '没有找到余额字段' }
}

//#endregion

//#region 配额型适配器

/**
 * 配额窗口名归一化。
 *
 * 不能只认写死的几个键：不同账号/版本会返回不同窗口（five_hour、
 * weekly_limit、monthly、甚至自定义名）。用写死白名单会静默丢限额——
 * 「只看得到 5 小时限额、看不到周限额」就是这么来的。
 */
const WINDOW_LABELS = {
  five_hour: '5-hour',
  five_hourly: '5-hour',
  hourly: 'Hourly',
  // OpenCode Go 的短窗口叫 rolling：滚动窗口 + 5 小时重置，
  // 与 Kimi/GLM 的 five_hour 是同一类东西，展示名统一。
  rolling: '5-hour',
  daily: 'Daily',
  weekly_limit: 'Weekly',
  weekly: 'Weekly',
  monthly: 'Monthly',
}

/** 把任意窗口标识（字符串或单键对象）转成展示名。 */
export function windowLabel(window) {
  if (window === undefined || window === null) return 'Quota'
  if (typeof window === 'string') return WINDOW_LABELS[window] ?? window
  if (typeof window === 'object') {
    const keys = Object.keys(window)
    if (keys.length === 0) return 'Quota'
    return WINDOW_LABELS[keys[0]] ?? keys[0]
  }
  return 'Quota'
}


/**
 * Kimi（Moonshot）Coding Plan：`/coding/v1/usages`。
 *
 * 响应里 `limits[]` 每项给出一个时间窗口：
 *   { detail: { remaining, resetTime }, window: { five_hour | weekly_limit } }
 * 或旧的扁平形态 `usage` / `limits`。这里两种都兼容。
 */
async function probeKimi({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const result = await getJson(`${origin}/coding/v1/usages`, apiKey, fetchImpl)
  if (result.body === undefined) {
    return { ok: false, error: result.error ?? `HTTP ${result.status}` }
  }
  const body = result.body
  // 有的版本把数据包在 data 里
  const payload = body.data ?? body
  const quotas = []



  // 形态 A：limits 数组
  if (Array.isArray(payload.limits)) {
    for (const entry of payload.limits) {
      const detail = entry?.detail ?? entry
      const remaining = num(detail?.remaining)
      const limit = num(detail?.limit ?? detail?.total)
      // Kimi 只给 remaining 时，用 remaining 与「已用」推上限
      const used = num(detail?.used)
      const resetsAt = num(detail?.resetTime ?? detail?.resets_at)
      const q = quota(
        windowLabel(entry?.window),
        used ?? (remaining !== undefined && limit !== undefined ? limit - remaining : undefined),
        limit ?? (remaining !== undefined && used !== undefined ? remaining + used : undefined),
        resetsAt,
        detail?.unit,
      )
      if (q !== undefined) quotas.push(q)
    }
  }

  // 形态 B：usage 下平铺多个窗口。遍历全部键，避免漏掉未列举的窗口。
  const usage = payload.usage ?? payload
  if (usage !== null && typeof usage === 'object') {
    for (const [key, entry] of Object.entries(usage)) {
      if (entry === null || typeof entry !== 'object') continue
      const used = num(entry.used_value_usd ?? entry.used)
      const limit = num(entry.max_value_usd ?? entry.limit)
      const q = quota(
        WINDOW_LABELS[key] ?? key,
        used, limit,
        num(entry.resets_at ?? entry.resetTime),
        entry.unit ?? 'USD',
      )
      if (q !== undefined && !quotas.some((item) => item.label === q.label)) quotas.push(q)
    }
  }

  if (quotas.length === 0) {
    // 没有 Coding Plan 配额时，回退查按量计费余额。
    // 很多用户是「有充值、没订阅」，只查配额会误报「无订阅」而错过余额。
    const balance = await probeKimiBalance({ baseUrl, apiKey, fetchImpl })
    if (balance.ok === true) return balance
    // 明确的「没有订阅」比含糊的解析失败更有用
    if (String(body.msg ?? body.message ?? '').toLowerCase().includes('coding plan')) {
      return { ok: false, error: '该账号没有 Coding Plan 订阅，也没有可查的余额', noPlan: true }
    }
    return balance.ok === false && balance.error !== undefined
      ? balance
      : { ok: false, error: '响应里没有配额字段' }
  }
  return { ok: true, kind: 'quota', quotas }
}

/**
 * Kimi 按量计费余额：`/v1/users/me/balance`。
 *
 * 实测端点存在（无鉴权返回 401）。与 Coding Plan 配额是两套体系：
 * 订阅走窗口限流，充值余额按量扣减，两者可以同时存在。
 */
async function probeKimiBalance({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const result = await getJson(`${origin}/v1/users/me/balance`, apiKey, fetchImpl)
  if (result.body === undefined) {
    return { ok: false, error: result.error ?? `HTTP ${result.status}` }
  }
  const data = result.body?.data ?? result.body
  const total = num(data?.available_balance ?? data?.balance ?? data?.total_balance)
  if (total === undefined) return { ok: false, error: '没有找到余额字段' }
  // 上游金额单位不确定，先按元处理；页面会标注币种
  return { ok: true, kind: 'balance', usd: total, currency: 'CNY' }
}

/**
 * 智谱 GLM Coding Plan：`/api/monitor/usage/quota/limit`。
 *
 * 返回形如 `{ code, msg, success, data: { limits: [...] } }`。
 * 账号没有 coding plan 时 `code` 非 0 并给出说明——那是有效信息，不是错误。
 */
async function probeGlm({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  // 用户可能填的是 /api/anthropic 这种子路径，配额接口在根下
  const result = await getJson(`${origin}/api/monitor/usage/quota/limit`, apiKey, fetchImpl)
  if (result.body === undefined) {
    return { ok: false, error: result.error ?? `HTTP ${result.status}` }
  }
  const body = result.body
  if (body.success === false || (body.code !== undefined && body.code !== 0 && body.code !== 200)) {
    const message = String(body.msg ?? body.message ?? '')
    return {
      ok: false,
      error: message === '' ? `平台返回 code=${body.code}` : message,
      noPlan: /coding plan|不存在/i.test(message),
    }
  }
  const data = body.data ?? body
  const quotas = []
  const list = Array.isArray(data?.limits) ? data.limits : Array.isArray(data) ? data : []
  for (const entry of list) {
    const rawLabel = entry?.type ?? entry?.window ?? entry?.label
    const used = num(entry?.used ?? entry?.current ?? entry?.usage)
    const limit = num(entry?.limit ?? entry?.total ?? entry?.max)
    const resetsAt = num(entry?.resetTime ?? entry?.resets_at ?? entry?.reset_time)
    const q = quota(windowLabel(rawLabel), used, limit, resetsAt, entry?.unit)
    if (q !== undefined) quotas.push(q)
  }
  if (quotas.length === 0) return { ok: false, error: '响应里没有配额字段' }
  return { ok: true, kind: 'quota', quotas }
}

/**
 * MiniMax：AFP usage。
 *
 * 响应外层有 `base_resp.status_code` 表示成败，业务数据在 `data` 里。
 */
async function probeMinimax({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  const result = await getJson(`${origin}/v1/usage`, apiKey, fetchImpl)
  if (result.body === undefined) {
    return { ok: false, error: result.error ?? `HTTP ${result.status}` }
  }
  const body = result.body
  const statusCode = num(body?.base_resp?.status_code)
  if (statusCode !== undefined && statusCode !== 0) {
    return {
      ok: false,
      error: String(body?.base_resp?.status_msg ?? `status_code=${statusCode}`),
    }
  }
  const data = body.data ?? body
  const quotas = []

  // limits 数组形态
  if (Array.isArray(data?.limits)) {
    for (const entry of data.limits) {
      const q = quota(
        windowLabel(entry?.type ?? entry?.window),
        num(entry?.used ?? entry?.current),
        num(entry?.limit ?? entry?.total),
        num(entry?.resetTime ?? entry?.resets_at),
        entry?.unit,
      )
      if (q !== undefined) quotas.push(q)
    }
  }

  // 平铺形态：遍历全部窗口键，不写死白名单
  if (quotas.length === 0 && data !== null && typeof data === 'object') {
    for (const [key, entry] of Object.entries(data)) {
      if (entry === null || typeof entry !== 'object') continue
      // 跳过明显的非窗口字段
      if (key === 'base_resp' || key === 'balance' || key === 'remaining') continue
      const q = quota(
        windowLabel(key),
        num(entry.used_value_usd ?? entry.used),
        num(entry.max_value_usd ?? entry.limit),
        num(entry.resets_at ?? entry.resetTime),
        entry.unit ?? 'USD',
      )
      if (q !== undefined) quotas.push(q)
    }
  }
  const balance = num(data?.balance ?? data?.remaining)
  if (quotas.length === 0) {
    if (balance !== undefined) return { ok: true, kind: 'balance', usd: balance }
    return { ok: false, error: '响应里没有余额或配额字段' }
  }
  return { ok: true, kind: 'quota', quotas }
}

//#endregion

/**
 * OpenAI 平台余额。
 *
 * 官方没有公开的「查询账户余额」接口，只有用量接口（需要 organization
 * admin key）。所以这里尝试 billing 端点，失败就明确说明需要什么权限。
 */
async function probeOpenai({ baseUrl, apiKey, fetchImpl }) {
  const origin = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).origin
  // 用量接口：需要 sk-admin- 开头的组织密钥
  const result = await getJson(
    `${origin}/v1/organization/costs?start_time=${Math.floor(Date.now() / 1000) - 30 * 86400}`,
    apiKey, fetchImpl,
  )
  if (result.body !== undefined && Array.isArray(result.body.data)) {
    const usedUsd = result.body.data.reduce((total, bucket) => {
      const amount = num(bucket?.results?.[0]?.amount?.value) ?? 0
      return total + amount
    }, 0)
    return {
      ok: true, kind: 'quota',
      quotas: [quota('30-day', usedUsd, undefined, undefined, 'USD')].filter(Boolean),
    }
  }
  return {
    ok: false,
    error: result.status === 401 || result.status === 403
      ? '需要组织管理员密钥（sk-admin-）才能查询用量'
      : (result.error ?? `HTTP ${result.status}`),
  }
}

/**
 * 已知无法用 API key 查询余额的平台，以及原因。
 *
 * 这些平台的额度绑定在**账号登录态**（OAuth / 订阅）上，而不是 API key。
 * 用 key 去请求只会得到 403 或登录页——与其让用户以为「插件坏了」，
 * 不如直接说明为什么查不了。
 */
const UNSUPPORTED_REASONS = {
  // 阿里百炼没有公开的余额接口：控制台里的额度只在网页端可见
  qwen: '阿里百炼没有公开的余额查询接口，请到百炼控制台查看',
  mimo: '小米 MiMo 没有公开的余额查询接口（实测各候选端点均 404），请到 MiMo 控制台查看',
  codex: 'ChatGPT 订阅额度绑定在账号登录态上，API key 无法查询。请在 ChatGPT 官网查看用量。',
  gemini: 'Google 未提供公开的配额查询接口，API key 无法查询余额。',
}

/**
 * OpenCode Go（opencode.ai）：订阅制配额，没有「余额」概念。
 *
 * 端点：`GET {baseURL}/usage`，实测两种前缀都通：
 *   https://opencode.ai/inference/go/v1/usage
 *   https://opencode.ai/zen/go/v1/usage
 * 响应形如：
 *   { usage: { rolling: { status, percent, resetsAt },
 *              weekly:  { status, percent, resetsAt },
 *              monthly: { status, percent, resetsAt } } }
 *
 * `percent` 是**已用**百分比，因此换算成 used=percent / limit=100 / unit='%'，
 * 页面据此画进度条并显示重置倒计时。任何失败都只返回 error，不抛异常。
 */
async function probeOpencodeGo({ baseUrl, apiKey, fetchImpl }) {
  const url = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`)
  const origin = url.origin
  const base = baseUrl.trim().replace(/\/+$/, '')
  // 只用同源地址：站点地址本身 + 官方两个已知前缀，不跨域探测。
  const candidates = [
    `${base}/usage`,
    `${origin}/inference/go/v1/usage`,
    `${origin}/zen/go/v1/usage`,
  ]
  const tried = new Set()
  let lastError = '响应里没有配额字段'
  for (const candidate of candidates) {
    if (tried.has(candidate)) continue
    tried.add(candidate)
    const result = await getJson(candidate, apiKey, fetchImpl)
    if (result.body === undefined) {
      lastError = result.error ?? `HTTP ${result.status}`
      continue
    }
    const quotas = parseOpencodeUsage(result.body)
    if (quotas !== undefined) return { ok: true, kind: 'quota', quotas }
    lastError = '响应里没有配额字段'
  }
  return { ok: false, error: lastError }
}

/** 解析 OpenCode 的 /usage 响应，转成页面用的配额条目。 */
export function parseOpencodeUsage(body) {
  const usage = body?.usage
  if (usage === null || typeof usage !== 'object') return undefined
  const quotas = []
  // 窗口顺序固定：由短到长，和页面上的阅读顺序一致。
  for (const window of ['rolling', 'weekly', 'monthly']) {
    const entry = usage[window]
    if (entry === null || typeof entry !== 'object') continue
    const percent = num(entry.percent)
    if (percent === undefined) continue
    const resetsAt = num(Date.parse(String(entry.resetsAt ?? '')))
    const q = quota(windowLabel(window), percent, 100, resetsAt, '%')
    if (q !== undefined) quotas.push(q)
  }
  return quotas.length === 0 ? undefined : quotas
}

/** 平台 id -> 探测函数。 */
const ADAPTERS = {
  deepseek: probeDeepseek,
  kimi: probeKimi,
  glm: probeGlm,
  minimax: probeMinimax,
  openrouter: probeOpenrouter,
  siliconflow: probeSiliconflow,
  novita: probeNovita,
  stepfun: probeStepfun,
  volcano: probeVolcano,
  openai: probeOpenai,
  'opencode-go': probeOpencodeGo,
}

/**
 * 查询官方平台的余额或配额。
 *
 * 识别不出平台时返回 `{ ok:false, unsupported:true }`，调用方据此回退到
 * 中转站的通用探测（`probeBalance`）。
 */
export async function probeOfficial({ baseUrl, apiKey, fetchImpl, provider }) {
  const id = provider ?? detectProvider(baseUrl)
  if (id === undefined) return { ok: false, unsupported: true, error: '无法识别平台' }
  const adapter = ADAPTERS[id]
  if (adapter === undefined) {
    return {
      ok: false,
      unsupported: true,
      error: UNSUPPORTED_REASONS[id]
        ?? `${PROVIDER_LABELS[id] ?? id} 暂不支持余额查询`,
      provider: id,
      label: PROVIDER_LABELS[id] ?? id,
    }
  }
  const doFetch = fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') return { ok: false, error: '当前环境没有 fetch', provider: id }
  try {
    const result = await adapter({ baseUrl, apiKey, fetchImpl: doFetch })
    return { ...result, provider: id, label: PROVIDER_LABELS[id] ?? id }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error), provider: id }
  }
}

/** 该平台是否支持查询（页面据此决定是否显示按钮）。 */
export function isSupportedProvider(baseUrl) {
  const id = detectProvider(baseUrl)
  return id !== undefined && ADAPTERS[id] !== undefined
}
