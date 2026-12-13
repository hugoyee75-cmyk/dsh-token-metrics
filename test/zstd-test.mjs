/**
 * 多帧 zstd 解压自检。
 *
 * 重点不是「能解压」，而是「帧内伪 magic 时不能把后面的真帧丢掉」。
 * Node 对截断帧不抛错、静默返回前缀，所以用注入的假解压器精确模拟这个
 * 行为，构造一份「第二帧内部含 magic」的日志。
 */

import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { decompressZstdFrames, parseZstdFrameEnd, scanZstdFrames, ZSTD_MAGIC } from '../src/zstd.js'

const failures = []
function check(label, actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}
function checkTrue(label, condition, detail = '') {
  if (condition !== true) failures.push(`${label}${detail === '' ? '' : `：${detail}`}`)
}

//#region 真实 zstd：多帧拼接

{
  const first = zstdCompressSync(Buffer.from('{"a":1}\n'))
  const second = zstdCompressSync(Buffer.from('{"b":2}\n'))
  const output = decompressZstdFrames(Buffer.concat([first, second]))
  check('两帧拼接', output.toString('utf8'), '{"a":1}\n{"b":2}\n')
}

{
  // 单帧不能被切坏。
  const single = zstdCompressSync(Buffer.from('only-one-frame'))
  check('单帧', decompressZstdFrames(single).toString('utf8'), 'only-one-frame')
}

{
  // 单个完整 frame 直接解码，不做多帧候选/尾部重复尝试。
  const single = zstdCompressSync(Buffer.from('single-call'))
  let calls = 0
  const output = decompressZstdFrames(single, (input) => {
    calls += 1
    return zstdDecompressSync(input)
  })
  check('单帧 decoder 调用一次', calls, 1)
  check('单帧注入 decoder 输出', output.toString(), 'single-call')
}

{
  // 单独的截断 zstd frame：Node 26 的原生 decoder 可能不抛错，而是返回解码前缀；
  // wrapper 必须以 frameEnd 结构校验为准，不能把不完整内容交给 raw fallback。
  const full = zstdCompressSync(Buffer.from('truncated-payload'))
  const truncated = full.subarray(0, full.length - 1)
  check('单独截断 frame 的结构结束为 null', parseZstdFrameEnd(truncated, 0), null)
  check('单独截断 frame 不泄漏原生解压前缀',
    decompressZstdFrames(truncated).length, 0)
}

{
  // 帧尾后面跟一段魔法数垃圾：不能因此丢掉前面的真帧。
  const frame = zstdCompressSync(Buffer.from('payload'))
  const raw = Buffer.concat([frame, ZSTD_MAGIC, Buffer.from([0, 0, 0, 0])])
  const output = decompressZstdFrames(raw)
  check('尾部伪 magic 不影响真帧', output.toString('utf8'), 'payload')
}

{
  // 完全不是 zstd：返回空而不是抛异常，调用方会退回纯文本。
  const output = decompressZstdFrames(Buffer.from('not-zstd-at-all'))
  check('非 zstd 输入', output.length, 0)
}

//#endregion

//#region RFC 合法帧边界、帧内伪 magic、损坏恢复

/**
 * 构造合法的 zstd single-segment raw-block frame。
 * FHD=0xA0（FCS flag=2，singleSegment=1），随后 4-byte content size，
 * 最后一个 raw block 的 3-byte header + payload。
 * 这样可精确把 ZSTD_MAGIC 放进 frame payload，测试 parser 不会误切。
 */
function rawFrame(content) {
  const payload = Buffer.from(content)
  if (payload.length > 128 * 1024) throw new Error('raw frame payload too large')
  const fcs = Buffer.alloc(4)
  fcs.writeUInt32LE(payload.length)
  const blockHeader = Buffer.alloc(3)
  blockHeader.writeUIntLE((payload.length << 3) | 1, 0, 3) // last=1, raw block
  return Buffer.concat([ZSTD_MAGIC, Buffer.from([0xa0]), fcs, blockHeader, payload])
}

function makeFrameDecoder(entries) {
  return (input) => {
    const found = entries.find((entry) => input.equals(entry.frame))
    if (found === undefined) throw new Error('input is not an exact frame')
    return Buffer.from(found.content)
  }
}

{
  // 多帧路径必须按 frame 次数线性调用 decoder，不能每帧反复解压到文件尾的前缀。
  // 这个调用计数断言与计时无关，在不同 CPU/Node 版本上稳定。
  const count = 600
  const frames = Array.from({ length: count }, (_, i) => rawFrame(`event-${i}\n`))
  const raw = Buffer.concat(frames)
  let calls = 0
  let inputBytes = 0
  const decoder = (frame) => {
    calls += 1
    inputBytes += frame.length
    return Buffer.from('x')
  }
  const ranges = scanZstdFrames(raw).filter((r) => r.type === 'frame')
  const out = decompressZstdFrames(raw, decoder)
  check('大量 frame 数量完整识别', ranges.length, count)
  check('大量 frame 每帧只解一次', calls, count)
  check('decoder 输入总字节数线性等于文件大小', inputBytes, raw.length)
  check('大量 frame 输出数正确', out.length, count)
}

{
  // 两个 RFC 合法帧拼接：注入 decoder 模拟只解单帧的旧 Node。
  const entries = [
    { frame: rawFrame('header\\n'), content: 'header\\n' },
    { frame: rawFrame('event-1\\n'), content: 'event-1\\n' },
    { frame: rawFrame('event-2\\n'), content: 'event-2\\n' },
  ]
  const raw = Buffer.concat(entries.map((entry) => entry.frame))
  const out = decompressZstdFrames(raw, makeFrameDecoder(entries)).toString()
  check('旧 Node 逐帧解压合法 frames', out, 'header\\nevent-1\\nevent-2\\n')
  check('扫描到全部 frame', scanZstdFrames(raw).filter((r) => r.type === 'frame').length, 3)
}

{
  // frame payload 内含完全相同的 zstd magic：扫描器必须按已解析的 frameEnd 跳过，
  // 不能把 payload 内伪 magic 当成新 frame 起点。
  const payload = Buffer.concat([Buffer.from('before|'), ZSTD_MAGIC, Buffer.from('|after')])
  const entries = [
    { frame: rawFrame(payload), content: payload },
    { frame: rawFrame('next-frame'), content: Buffer.from('next-frame') },
  ]
  const raw = Buffer.concat(entries.map((entry) => entry.frame))
  const ranges = scanZstdFrames(raw).filter((r) => r.type === 'frame')
  check('payload 内伪 magic 不增加 frame 数', ranges.length, 2)
  check('payload 内伪 magic 不丢后续 frame',
    decompressZstdFrames(raw, makeFrameDecoder(entries)), Buffer.concat([payload, Buffer.from('next-frame')]))
}

{
  // 中间截断/损坏的 frame 后面仍有合法 frame：扫描器应重新同步并保住后续数据。
  const first = { frame: rawFrame('first'), content: 'first' }
  const damaged = rawFrame('damaged payload with enough bytes')
  const truncated = damaged.subarray(0, 9) // header 不完整
  // 不带 checksum 也必须能够恢复：由注入 decoder 验证完整 frame 边界。
  const last = { frame: rawFrame('last'), content: 'last' }
  const raw = Buffer.concat([first.frame, truncated, last.frame])
  const entries = [first, last]
  const ranges = scanZstdFrames(raw).filter((r) => r.type === 'frame')
  check('截断 frame 后恢复扫描', ranges.length, 2)
  check('截断 frame 不丢后续合法 frame',
    decompressZstdFrames(raw, makeFrameDecoder(entries)).toString(), 'firstlast')
}

{
  // 一个结构完整但 decoder 校验失败的 frame 后接有效 frame：坏 frame 跳过，
  // 后续 frame 必须只输出一次（不能在 failed-range recovery 和正常范围循环里重复）。
  const bad = rawFrame('bad-frame')
  const good = rawFrame('good-frame')
  const raw = Buffer.concat([bad, good])
  let goodCalls = 0
  const decoder = (input) => {
    if (input.equals(bad)) throw new Error('corrupt checksum/content')
    if (input.equals(good)) { goodCalls += 1; return Buffer.from('good-frame') }
    throw new Error('unexpected candidate')
  }
  const output = decompressZstdFrames(raw, decoder)
  check('坏完整 frame 后续有效 frame 被保留且只出现一次', output.toString(), 'good-frame')
  check('后续有效 frame 只解码一次', goodCalls, 1)
}

{
  // 伪造的外层 raw frame 声明 payload 覆盖了后续有效 frame 的 magic/end。
  // decoder 拒绝外层后必须在文件尾内重新同步，并恢复内嵌的合法 frame。
  const outer = Buffer.concat([
    ZSTD_MAGIC,
    Buffer.from([0xa0]),       // single segment, FCS flag 2
    Buffer.from([1, 0, 0, 0]), // content size 1
    Buffer.from([0x81, 0, 0]),// last raw block, declares 16-byte payload
    Buffer.from('badprefix'),
  ])
  const good = rawFrame('LAST')
  const raw = Buffer.concat([outer, good])
  const decoder = (input) => {
    if (input.equals(good)) return Buffer.from('LAST')
    throw new Error('invalid outer/candidate frame')
  }
  const output = decompressZstdFrames(raw, decoder)
  check('错误外层范围吞掉 magic 后恢复合法 frame', output.toString(), 'LAST')
}

{
  // 损坏 header 后出现伪 skippable magic，伪长度覆盖后续真实 frame。
  // recovery 态不能信任 skippable payload 长度；必须继续搜并验证后续 zstd frame。
  const bad = Buffer.concat([ZSTD_MAGIC, Buffer.from([0x08])]) // reserved FHD bit
  const good = rawFrame('LATER')
  const fakeSkip = Buffer.alloc(8)
  fakeSkip.writeUInt32LE(0x184d2a50, 0)
  fakeSkip.writeUInt32LE(good.length, 4)
  const raw = Buffer.concat([bad, fakeSkip, good])
  const decoder = (input) => {
    if (input.equals(good)) return Buffer.from('LATER')
    throw new Error('bad candidate')
  }
  check('recovery 不信任伪 skippable 长度',
    decompressZstdFrames(raw, decoder).toString(), 'LATER')
}

{
  // 截断 frame 的剩余压缩 payload 里含有 zstd magic：不能把这个伪 magic
  // 当作下一帧并输出乱码；只保留截断前已完整解析的帧。
  const first = rawFrame('valid-before-truncation')
  const truncatedPayload = Buffer.concat([
    ZSTD_MAGIC,
    Buffer.from([0xa0, 0, 0, 0, 0]), // 合法 single-segment header 起始
    Buffer.from([0x01, 0x00, 0x01]), // 声明 0 字节 last raw block（给足后缀以便扫描）
    Buffer.from('payload-prefix'),
    ZSTD_MAGIC,
    Buffer.from('fake-frame-body'),
  ])
  // 把伪 magic 放在 header 声明的 block payload 里，并截断真实 frame；
  // parser 应认出 frame 未完整，不进入未知 payload 搜索。
  const raw = Buffer.concat([first, truncatedPayload.subarray(0, 13 + 5)])
  const ranges = scanZstdFrames(raw).filter((r) => r.type === 'frame')
  check('截断 frame 不会扫描 payload 内伪 magic', ranges.length, 1)
  check('截断 frame 前的完整数据保留',
    decompressZstdFrames(raw, (frame) => {
      if (frame.equals(first)) return Buffer.from('valid-before-truncation')
      throw new Error('must not try malformed/truncated payload')
    }).toString(), 'valid-before-truncation')
}

{
  // RFC skippable frame（0x184D2A50..5F）应按声明长度跳过，不交给 zstd decoder。
  const a = { frame: rawFrame('A'), content: 'A' }
  const b = { frame: rawFrame('B'), content: 'B' }
  const skip = Buffer.alloc(8 + 5)
  skip.writeUInt32LE(0x184d2a50, 0)
  skip.writeUInt32LE(5, 4)
  skip.write('skip!', 8)
  const raw = Buffer.concat([a.frame, skip, b.frame])
  const ranges = scanZstdFrames(raw)
  check('skippable frame 被识别', ranges.some((r) => r.type === 'skippable'), true)
  check('skippable frame 两侧的 frame 保留',
    decompressZstdFrames(raw, makeFrameDecoder([a, b])).toString(), 'AB')
}

//#endregion

{
  // 大量随机伪 magic：扫描不能对每个候选重扫剩余后缀。
  const count = 20_000
  const raw = Buffer.alloc(count * 8)
  for (let i = 0; i < count; i += 1) {
    ZSTD_MAGIC.copy(raw, i * 8)
    raw[i * 8 + 4] = 0x08 // reserved FHD bit: parser must reject each candidate
    raw.writeUIntBE(i, i * 8 + 5, 3)
  }
  const started = performance.now()
  const ranges = scanZstdFrames(raw)
  const elapsed = performance.now() - started
  check('损坏伪 magic 不产生可解 frame', ranges.filter((r) => r.type === 'frame').length, 0)
  checkTrue('大量伪 magic 线性扫描（< 2s）', elapsed < 2000, `${elapsed.toFixed(1)} ms`)
}

if (failures.length > 0) {
  console.error(`zstd-test 失败 ${failures.length} 项：`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log('zstd-test 通过')
