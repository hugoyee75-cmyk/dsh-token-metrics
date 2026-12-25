/**
 * 余额模块自检：端点探测、响应解析、配置持久化、密钥不落盘。
 *
 * 这里全部用注入的假 fetch——真实中转站需要密钥且域名各异，
 * 不适合放进自动化测试。
 */

import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  probeBalance, normalizeBaseUrl, parseNewApiBalance, parseOneApiSubscription,
  parseOneApiUsage, parseSub2ApiUsage, BalanceBook, discoverModels, normalizeModelList,
  normalizeGeminiModelList,
} from '../src/balance.js'

const failures = []

function check(label, actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

function checkTrue(label, condition, detail = '') {
  if (condition !== true) failures.push(`${label}${detail === '' ? '' : `：${detail}`}`)
}

//#region baseURL 归一化

check('去掉末尾斜杠', normalizeBaseUrl('https://x.com/'), 'https://x.com')
check('去掉 /v1', normalizeBaseUrl('https://x.com/v1'), 'https://x.com')
check('去掉 /v1 与斜杠', normalizeBaseUrl('https://x.com/v1/'), 'https://x.com')
check('保留子路径', normalizeBaseUrl('https://x.com/api'), 'https://x.com/api')
check('空值安全', normalizeBaseUrl(''), '')
check('非字符串安全', normalizeBaseUrl(null), '')

//#endregion

//#region 响应解析

{
  // new-api：quota 以 500000 为 1 美元
  const parsed = parseNewApiBalance({ data: { quota: 2_500_000, used_quota: 500_000, username: 'u1' } })
  check('new-api 余额换算', parsed.usd, 5)
  check('new-api 已用换算', parsed.usedUsd, 1)
  check('new-api 用户名', parsed.username, 'u1')

  // 顶层字段也接受（有些版本不打 data 包装）
  check('兼容无 data 包装', parseNewApiBalance({ quota: 500_000 }).usd, 1)
  // 没有 quota 时返回 undefined，让调用方继续试下一个端点
  check('缺字段返回 undefined', parseNewApiBalance({ foo: 1 }), undefined)
  check('null 安全', parseNewApiBalance(null), undefined)

  // Sub2API 系（实测自 sub.100xlabs.space 的 /v1/usage）
  const sub2 = parseSub2ApiUsage({
    balance: 60.0941164, isValid: true, mode: 'unrestricted',
    daily_usage: [{ cost: 0.5 }, { cost: 0.25 }],
  })
  check('sub2api 余额', sub2.usd, 60.0941164)
  check('sub2api 已用累加', sub2.usedUsd, 0.75)
  check('sub2api 有效标记', sub2.isValid, true)
  // 兼容 remaining / quota.remaining 变体
  check('sub2api 兼容 remaining', parseSub2ApiUsage({ remaining: 5 }).usd, 5)
  check('sub2api 兼容 quota.remaining', parseSub2ApiUsage({ quota: { remaining: 7 } }).usd, 7)
  check('sub2api 无余额字段返回 undefined', parseSub2ApiUsage({ foo: 1 }), undefined)

  check('one-api 额度解析', parseOneApiSubscription({ hard_limit_usd: 20 }).limitUsd, 20)
  // total_usage 单位是美分
  check('one-api 用量按美分', parseOneApiUsage({ total_usage: 1500 }).usedUsd, 15)
}

//#endregion

//#region 探测：多种响应形态

{
  const makeFetch = (routes) => async (url) => {
    const target = String(url)
    for (const [fragment, handler] of Object.entries(routes)) {
      if (target.includes(fragment)) return handler()
    }
    return { ok: false, status: 404, async json() { return {} } }
  }

  // sub2api 系：/v1/usage 优先命中
  const sub2Fetch = makeFetch({
    '/v1/usage': () => ({
      ok: true, status: 200,
      async json() { return { balance: 12.5, isValid: true, daily_usage: [{ cost: 1 }] } },
    }),
  })
  const r0 = await probeBalance({ baseUrl: 'https://s2.test', apiKey: 'sk-x', fetchImpl: sub2Fetch })
  check('sub2api 探测成功', r0.ok, true)
  check('sub2api 识别类型', r0.kind, 'sub2api')
  check('sub2api 余额', r0.usd, 12.5)

  // new-api 成功：第一个端点就命中
  const newApi = makeFetch({
    '/api/user/self': () => ({
      ok: true, status: 200,
      async json() { return { data: { quota: 1_000_000, used_quota: 200_000, username: 'me' } } },
    }),
  })
  const r1 = await probeBalance({ baseUrl: 'https://relay.test', apiKey: 'sk-x', fetchImpl: newApi })
  check('new-api 探测成功', r1.ok, true)
  check('new-api 识别类型', r1.kind, 'new-api')
  check('new-api 余额', r1.usd, 2)
  check('new-api 上限=余额+已用', r1.limitUsd, 2.4)

  // new-api 失败 -> 回退到 one-api
  const fallback = makeFetch({
    '/api/user/self': () => ({ ok: false, status: 404, async json() { return {} } }),
    '/v1/dashboard/billing/subscription': () => ({
      ok: true, status: 200, async json() { return { hard_limit_usd: 30 } },
    }),
    '/dashboard/billing/usage': () => ({
      ok: true, status: 200, async json() { return { total_usage: 1000 } },
    }),
  })
  const r2 = await probeBalance({ baseUrl: 'https://relay.test', apiKey: 'sk-x', fetchImpl: fallback })
  check('回退到 one-api', r2.ok, true)
  check('one-api 识别类型', r2.kind, 'one-api')
  check('one-api 用量', r2.usedUsd, 10)
  check('one-api 剩余=额度-用量', r2.usd, 20)

  // 全部失败：返回错误而不是抛异常
  const allFail = async () => ({ ok: false, status: 500, async json() { return {} } })
  const r3 = await probeBalance({ baseUrl: 'https://relay.test', apiKey: 'sk-x', fetchImpl: allFail })
  check('全部失败返回 ok:false', r3.ok, false)
  checkTrue('失败带错误信息', typeof r3.error === 'string' && r3.error !== '')

  // 网络异常也不能抛出去
  const throwing = async () => { throw new Error('ECONNREFUSED') }
  const r4 = await probeBalance({ baseUrl: 'https://relay.test', apiKey: 'sk-x', fetchImpl: throwing })
  check('网络异常被捕获', r4.ok, false)

  // 上游返回非 JSON 时不崩
  const notJson = async () => ({ ok: true, status: 200, async json() { throw new Error('bad json') } })
  const r5 = await probeBalance({ baseUrl: 'https://relay.test', apiKey: 'sk-x', fetchImpl: notJson })
  check('非 JSON 响应被处理', r5.ok, false)

  // 指定 balanceKind 时只试对应端点，不在错误端点上白等
  {
    const tried = []
    const spy = async (url) => {
      tried.push(String(url))
      return { ok: false, status: 404, async json() { return {} } }
    }
    await probeBalance({ baseUrl: 'https://r.test', apiKey: 'k', fetchImpl: spy, balanceKind: 'sub2api' })
    check('只请求 sub2api 端点', tried.length, 1)
    checkTrue('请求的是 /v1/usage', tried[0].endsWith('/v1/usage'), tried[0])

    tried.length = 0
    await probeBalance({ baseUrl: 'https://r.test', apiKey: 'k', fetchImpl: spy, balanceKind: 'newapi' })
    check('只请求 new-api 端点', tried.length, 1)
    checkTrue('请求的是 /api/user/self', tried[0].endsWith('/api/user/self'), tried[0])
  }

  // 缺参数时直接拒绝，不发请求
  let called = false
  const spy = async () => { called = true; return { ok: false } }
  const r6 = await probeBalance({ baseUrl: '', apiKey: 'sk', fetchImpl: spy })
  check('缺地址时不发请求', called, false)
  check('缺地址返回错误', r6.ok, false)
}

//#endregion

//#region BalanceBook：持久化与密钥安全

{
  const dir = mkdtempSync(join(tmpdir(), 'dtu-bal-'))
  const path = join(dir, 'balance.json')
  const book = new BalanceBook({ dataDir: dir, now: () => 5000 })

  // 回归：新增站点时 upsertSite 必须返回新站点（早先返回 undefined，
  // 导致同步流程误判为「缺少 id」）
  const created = book.upsertSite({
    id: 'relay-a', label: '中转 A', baseUrl: 'https://a.test/v1',
    keyRef: 'dsh-token-metrics/relay-a',
  })
  check('新增返回站点对象', created?.id, 'relay-a')
  check('新增返回含 models 字段', Array.isArray(created?.models), true)
  book.upsertSite({ id: 'relay-b', label: '中转 B', baseUrl: 'https://b.test' })
  check('站点数量', book.sites.length, 2)
  // 保存时**保留**用户填的 /v1：早先这里会剥掉，导致地址里的 v1 凭空消失，
  // 之后拉 /v1/models、同步 DSH 都会用错地址。归一化只在发请求时做。
  check('baseUrl 保留用户填写的 /v1', book.sites[0].baseUrl, 'https://a.test/v1')

  // 但发请求时必须归一化（余额接口不在 /v1 下）
  check('探测时仍会归一化', normalizeBaseUrl('https://a.test/v1'), 'https://a.test')

  // —— 获取模型失败要分类（借鉴 PiDesktop）——
  // 笼统的「获取失败」让用户不知道该改地址、换密钥还是重试。
  const failKinds = []
  for (const [status, expect] of [[404,'not-found'],[401,'unauthorized'],[403,'unauthorized'],[500,'bad-status']]) {
    const r = await discoverModels({
      baseUrl: 'https://x.test',
      apiKey: 'k',
      fetchImpl: async () => ({ ok: false, status, json: async () => ({}) }),
    })
    failKinds.push([status, r.kind, expect, r.kind === expect])
  }
  check('404 归类为 not-found', failKinds[0][1], 'not-found')
  check('401 归类为 unauthorized', failKinds[1][1], 'unauthorized')
  check('403 归类为 unauthorized', failKinds[2][1], 'unauthorized')
  check('500 归类为 bad-status', failKinds[3][1], 'bad-status')

  // —— Gemini 原生模型发现：协议、请求头、解析与过滤 ——
  {
    const calls = []
    const geminiFetch = async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers ?? {} })
      return {
        ok: true, status: 200,
        async json() {
          return {
            models: [
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                inputTokenLimit: 1048576,
                outputTokenLimit: 65536,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Text Embedding 004',
                inputTokenLimit: 2048,
                supportedGenerationMethods: ['embedContent'],
              },
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Duplicate',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }
        },
      }
    }
    const gemini = await discoverModels({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
      apiKey: 'gemini-test-key',
      api: 'google-generative-ai',
      fetchImpl: geminiFetch,
    })
    check('Gemini 发现成功', gemini.ok, true)
    check('Gemini 模型列表只保留 generateContent 并去重',
      gemini.models, [{
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        contextWindow: 1048576,
        maxOutput: 65536,
      }])
    check('Gemini 请求只走原生模型端点',
      calls.map((call) => call.url),
      ['https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'])
    check('Gemini 使用 x-goog-api-key', calls[0]?.headers['x-goog-api-key'], 'gemini-test-key')
    check('Gemini 不使用 Bearer', calls[0]?.headers.authorization, undefined)

    const parsed = normalizeGeminiModelList({
      models: [
        { name: 'models/a', displayName: 'A', inputTokenLimit: 100, outputTokenLimit: 20, supportedGenerationMethods: ['generateContent'] },
        { name: 'models/b', displayName: 'B', supportedGenerationMethods: ['embedContent'] },
      ],
    })
    check('Gemini 响应归一化容量字段', parsed,
      [{ id: 'a', name: 'A', contextWindow: 100, maxOutput: 20 }])
    check('Gemini 响应不用 name 当显示名', parsed[0]?.name, 'A')
  }

  // 默认 OpenAI 兼容协议仍保持 Bearer 与 /v1/models 优先。
  {
    const calls = []
    const openai = await discoverModels({
      baseUrl: 'https://relay.test/v1',
      apiKey: 'relay-key',
      api: 'openai-responses',
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers ?? {} })
        return {
          ok: true, status: 200,
          async json() { return { data: [{ id: 'relay-model', name: 'Relay Model' }] } },
        }
      },
    })
    check('OpenAI 兼容发现仍成功', openai.ok, true)
    check('OpenAI 兼容发现请求 /v1/models', calls[0]?.url, 'https://relay.test/v1/models')
    check('OpenAI 兼容发现使用 Bearer', calls[0]?.headers.authorization, 'Bearer relay-key')
    check('OpenAI 兼容发现不发送 Gemini 头', calls[0]?.headers['x-goog-api-key'], undefined)
  }

  book.recordResult('relay-a', { ok: true, usd: 12.5, useUsd: 0, usedUsd: 1.5, limitUsd: 14, kind: 'new-api', username: 'u' })
  check('记录余额', book.sites[0].lastBalance.usd, 12.5)
  check('记录时间', book.sites[0].lastCheckedAt, 5000)

  book.recordResult('relay-b', { ok: false, error: 'HTTP 401' })
  check('记录失败原因', book.sites[1].error, 'HTTP 401')

  book.saveTo(path)

  // 关键：磁盘上绝不能出现密钥
  const raw = readFileSync(path, 'utf8')
  checkTrue('磁盘不含密钥字段', !/"(apiKey|token|secret|password)"/i.test(raw), raw.slice(0, 200))

  const reloaded = new BalanceBook({ dataDir: dir }).loadFrom(path)
  check('重启后站点仍在', reloaded.sites.length, 2)
  check('重启后余额仍在', reloaded.sites[0].lastBalance.usd, 12.5)
  check('keyRef 保留', reloaded.sites[0].keyRef, 'dsh-token-metrics/relay-a')

  // 试图塞密钥进来必须被过滤掉
  reloaded.upsertSite({ id: 'evil', apiKey: 'sk-should-not-persist', label: 'x' })
  const evil = reloaded.sites.find((s) => s.id === 'evil')
  check('apiKey 未写入', evil.apiKey, undefined)
  reloaded.saveTo(path)
  checkTrue('磁盘仍不含 sk- 前缀的密钥', !readFileSync(path, 'utf8').includes('sk-should-not-persist'))

  // 回归：models 与 keyEnv 必须在白名单里存活
  // 早先 sanitizeSite 漏了它们，导致模型列表被剥掉、同步到 DSH 必然失败。
  reloaded.removeSite('evil')
  reloaded.upsertSite({
    id: 'with-models',
    label: '带模型',
    baseUrl: 'https://m.test/v1',
    keyEnv: 'MY_KEY',
    models: [
      { id: 'm1', name: 'M1', contextWindow: 131072, maxOutput: 8192, junk: 'drop-me' },
      { id: 'm2' },
      { notId: 'ignored' },
    ],
  })
  const withModels = reloaded.sites.find((s) => s.id === 'with-models')
  check('模型列表被保留', withModels.models.length, 2)
  check('模型 id 保留', withModels.models[0].id, 'm1')
  check('模型名称保留', withModels.models[0].name, 'M1')
  check('上下文窗口保留', withModels.models[0].contextWindow, 131072)
  check('最大输出保留', withModels.models[0].maxOutput, 8192)
  check('多余字段被丢弃', withModels.models[0].junk, undefined)
  check('keyEnv 被保留', withModels.keyEnv, 'MY_KEY')

  const modalities = [
    { id: 'vision', image: true, input: ['text', 'image'] },
    { id: 'text', image: false, input: ['text'] },
    { id: 'legacy-vision', input: ['image', 'invalid', 'text', 'image'] },
    { id: 'legacy-text', input: ['text'] },
    { id: 'unknown' },
  ]
  const modelPath = join(dir, 'modalities.json')
  const modalityBook = new BalanceBook({})
  modalityBook.upsertSite({ id: 'modalities', models: modalities })
  modalityBook.saveTo(modelPath)
  const persisted = new BalanceBook({}).loadFrom(modelPath).status().sites[0].models
  check('图片开关 true 可持久化并返回前端', persisted[0].image, true)
  check('图片开关 false 可持久化并返回前端', persisted[1].image, false)
  check('图片 input 可持久化并返回前端', persisted[0].input, ['text', 'image'])
  check('纯文本 input 可持久化并返回前端', persisted[1].input, ['text'])
  check('历史 input 保留有效项并去重', persisted[2].input, ['image', 'text'])
  check('历史纯文本 input 不丢失', persisted[3].input, ['text'])
  check('未知图片能力不自动改成 true', persisted[4].image, undefined)
  check('未知 input 不擅自增加覆盖', persisted[4].input, undefined)

  // 自定义协议值必须能存下来（否则同步时映射会丢）
  reloaded.upsertSite({
    id: 'wire-test', label: 'W', baseUrl: 'https://w.test/v1',
    models: [{
      id: 'm', thinkingLevels: [
        'low',
        { level: 'max', wire: 'ultra' },
        { level: 'high', wire: 'high' },  // 同档位名 -> 退化成字符串
        { level: '' },                     // 非法 -> 丢弃
      ],
    }],
  })
  const wireSite = reloaded.sites.find((s) => s.id === 'wire-test')
  check('自定义协议值被保留', wireSite.models[0].thinkingLevels[1], { level: 'max', wire: 'ultra' })
  check('同档位名退化为字符串', wireSite.models[0].thinkingLevels[2], 'high')
  check('非法条目被丢弃', wireSite.models[0].thinkingLevels.length, 3)

  // 重启后仍在（持久化不能丢）
  reloaded.saveTo(path)
  const afterSave = new BalanceBook({ dataDir: dir }).loadFrom(path)
  const roundTrip = afterSave.sites.find((s) => s.id === 'with-models')
  check('模型列表可持久化', roundTrip.models.length, 2)
  check('keyEnv 可持久化', roundTrip.keyEnv, 'MY_KEY')

  // 删除（此时有四个：relay-a、relay-b、with-models、wire-test）
  check('删除存在站点', reloaded.removeSite('with-models'), true)
  check('删除自定义协议值站点', reloaded.removeSite('wire-test'), true)
  check('删除不存在的返回 false', reloaded.removeSite('nope'), false)
  check('删除后数量', reloaded.sites.length, 2)

  // 状态视图不含 keyRef 之外的可疑字段
  const status = reloaded.status()
  check('状态含站点', status.sites.length, 2)

  // —— 模型字段扩展（借鉴 PiDesktop）——
  book.upsertSite({
    id: 'relay-c', label: '中转 C', baseUrl: 'https://c.test',
    models: [{
      id: 'm1', name: '模型一',
      contextWindow: 128000, contextWindowSource: 'manual',
      maxOutput: 8192, maxOutputSource: 'auto',
      supportsImages: true, supportsDocuments: false,
      nativeWebSearch: true, availableForSubagents: true,
      reasoningEffortParameter: 'reasoning_effort',
    }],
  })
  const cSite = book.sites.find((x) => x.id === 'relay-c')
  const m1 = cSite?.models?.[0] ?? {}
  check('保留 contextWindowSource', m1.contextWindowSource, 'manual')
  check('保留 maxOutputSource', m1.maxOutputSource, 'auto')
  check('保留 supportsImages', m1.supportsImages, true)
  check('保留 supportsDocuments=false', m1.supportsDocuments, false)
  check('保留 nativeWebSearch', m1.nativeWebSearch, true)
  check('保留 availableForSubagents', m1.availableForSubagents, true)
  check('保留 reasoningEffortParameter', m1.reasoningEffortParameter, 'reasoning_effort')
  check('状态不含 keyRef 值以外的密钥', JSON.stringify(status).includes('sk-'), false)

  rmSync(dir, { recursive: true, force: true })
}

//#endregion

//#region 端点推理能力解析

{
  // 多种网关写法都要能识别（模型能力目录在 DSH 0.21 起已不可用，
  // 端点响应成了唯一的自动填充来源）
  const r1 = normalizeModelList([{ id: 'a', reasoning: true }])[0]
  check('reasoning:true 识别为推理模型', r1.reasoning, true)
  check('reasoning:true 给出默认档位', (r1.thinkingLevels ?? []).length > 0, true)

  const r2 = normalizeModelList([{ id: 'b', reasoning: { efforts: ['low', 'high'] } }])[0]
  check('reasoning.efforts 被采用', (r2.thinkingLevels ?? []).join(','), 'low,high')

  const r3 = normalizeModelList([{ id: 'c', thinking_levels: ['off', 'max'] }])[0]
  check('thinking_levels 被采用', (r3.thinkingLevels ?? []).join(','), 'off,max')

  const r4 = normalizeModelList([{ id: 'd', supported_reasoning_efforts: ['low'] }])[0]
  check('supported_reasoning_efforts 被采用', (r4.thinkingLevels ?? []).join(','), 'low')

  // 带协议拼写的档位要保留成 {level, wire}
  const r5 = normalizeModelList([{ id: 'e', thinking_levels: [{ level: 'max', wire: 'ultra' }] }])[0]
  check('档位协议拼写保留', JSON.stringify(r5.thinkingLevels[0]), '{"level":"max","wire":"ultra"}')

  // 非推理模型不能瞎猜
  const r6 = normalizeModelList([{ id: 'f' }])[0]
  check('无推理信息时不臆造', r6.reasoning, undefined)
  check('无推理信息时档位为空', r6.thinkingLevels, undefined)

  const textOnly = normalizeModelList([{ id: 'text-only', input: ['text'] }])[0]
  check('端点 text input 被保留', textOnly.input, ['text'])
  check('端点 text input 推导图片关闭', textOnly.image, false)
  const vision = normalizeModelList([{ id: 'vision', input: ['text', 'image', 'text'] }])[0]
  check('端点 image input 去重保留', vision.input, ['text', 'image'])
  check('端点 image input 推导图片开启', vision.image, true)
  const imageFlag = normalizeModelList([{ id: 'flag', supportsImages: true }])[0]
  check('supportsImages 兼容字段保留', imageFlag.image, true)
}

//#endregion

//#region recordResult 必须保留原生币种余额

// 回归点（PR #4 发现的盲区）：push/client 测试都**直接构造** lastBalance，
// 绕过了 recordResult。于是「适配器返回 CNY 余额 → recordResult 保存 →
// 页面读取」这条真实链路从未被覆盖 —— 回退 raw 保存后测试依然全绿。
// 这里补上真正跑通整条链路的断言。
{
  const dir = mkdtempSync(join(tmpdir(), 'tm-recb-'))
  try {
    const book = new BalanceBook({ dataDir: dir })
    book.upsertSite({ id: 'cny-site', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com' })

    // 适配器对非美元余额返回 raw + currency，不做汇率换算（无 usd 字段）
    book.recordResult('cny-site', {
      ok: true, raw: 20.5, currency: 'CNY', kind: 'deepseek',
    })
    const saved = book.sites.find((x) => x.id === 'cny-site').lastBalance

    check('探测成功时 ok 为 true', saved.ok, true)
    check('CNY 余额的 raw 被保存', saved.raw, 20.5)
    check('CNY 余额的 currency 被保存', saved.currency, 'CNY')
    check('CNY 余额没有 usd', saved.usd, undefined)
    // 页面判断「有无余额」用的就是这个：有 raw 才有数值
    check('保存后有可显示的数值',
      typeof saved.raw === 'number' || typeof saved.usd === 'number', true)

    // 美元余额仍走 usd，不受影响
    book.recordResult('cny-site', { ok: true, usd: 12.5, kind: 'deepseek' })
    const usdSaved = book.sites.find((x) => x.id === 'cny-site').lastBalance
    check('美元余额的 usd 被保存', usdSaved.usd, 12.5)

    // 落盘再读回：raw 必须能持久化（否则重启后 CNY 站点又变「无余额」）。
    // 注意 recordResult 是**整体替换** lastBalance，所以要先回到 CNY 状态再落盘；
    // 且 recordResult 只改内存，需要显式 saveTo（与 Host 侧调用方式一致）。
    book.recordResult('cny-site', { ok: true, raw: 20.5, currency: 'CNY', kind: 'deepseek' })
    book.saveTo(join(dir, 'balance.json'))
    const persisted = JSON.parse(readFileSync(join(dir, 'balance.json'), 'utf8'))
      .sites.find((x) => x.id === 'cny-site')
    check('raw 能落盘', typeof persisted.lastBalance.raw === 'number', true)
    check('落盘后币种也在', persisted.lastBalance.currency, 'CNY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

//#endregion

//#region 手动余额记录（issue #12）

// 无余额接口的站点由用户手填金额。若只存静态值，产生消耗后余额永远不动。
// 实现上要连「设置时的累计成本基线」一起存，前端才能按差额扣减。
// 三个环节任何一处漏掉都会让功能静默失效：
//   ① sanitizeSite 白名单（保存时保留）
//   ② status() 输出白名单（前端拿得到）
//   ③ 未传时不覆盖（只改名字不会清空跟踪）
{
  const dir = mkdtempSync(join(tmpdir(), 'tm-mb-'))
  try {
    const book = new BalanceBook({ dataDir: dir })
    book.upsertSite({
      id: 'mb-site', label: '手填余额', baseUrl: 'https://x.test',
      manualBalance: { usd: 100, baselineUsd: 5, at: 1_700_000_000_000 },
    })
    const saved = book.sites.find((x) => x.id === 'mb-site')
    check('manualBalance.usd 被保存', saved.manualBalance?.usd, 100)
    check('manualBalance.baselineUsd 被保存', saved.manualBalance?.baselineUsd, 5)

    // status() 必须把它给到前端，否则前端算不出扣减
    const out = book.status().sites.find((x) => x.id === 'mb-site')
    check('status 输出 manualBalance', out?.manualBalance?.usd, 100)

    // 只改名字、不传 manualBalance：不能被清空
    book.upsertSite({ id: 'mb-site', label: '改个名', baseUrl: 'https://x.test' })
    const after = book.sites.find((x) => x.id === 'mb-site')
    check('未传时不覆盖已有记录', after.manualBalance?.usd, 100)
    check('名字确实改了', after.label, '改个名')

    // 无效输入不应写入
    book.upsertSite({ id: 'mb-site', label: '改名2', manualBalance: { usd: 'abc' } })
    check('无效值不破坏原记录', book.sites.find((x) => x.id === 'mb-site').manualBalance?.usd, 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

//#endregion

if (failures.length > 0) {
  console.log('失败：')
  for (const line of failures) console.log(`  ✗ ${line}`)
  process.exit(1)
}
console.log('✓ 余额模块全部断言通过')
console.log('  归一化 / 解析 / 探测回退 / 持久化 / 密钥不落盘')
