/**
 * DSH 会话日志的多帧 zstd 解压。
 *
 * 会话日志以独立 zstd frame 追加写入。旧实现逐个魔数候选点重复解压长前缀，
 * 帧数多时退化为 O(N²)，且 Node 22/24/26 对拼接帧的原生处理行为不同。这里按
 * RFC 8878 §3.1.1 解析帧头和块头，再逐帧解码，不依赖 Node 版本差异。
 *
 * 正常帧按真实边界跳过，所以压缩体内伪 magic 不参与切分。遇到非法头或 decoder
 * 拒绝的候选后尽力重新同步；截断输入的恢复属于 best-effort。skippable frame
 * 仅在可信边界按 RFC 长度跳过；损坏恢复态不信任其长度，避免吞掉后续真实帧。
 */
import { zstdDecompressSync } from 'node:zlib'

/** zstd 标准帧魔数（小端 0xFD2FB528）。 */
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIPPABLE_MAGIC_START = 0x50
const SKIPPABLE_MAGIC_END = 0x5f
const ZSTD_MAX_BLOCK_SIZE = 128 * 1024

function isZstdMagic(raw, offset) {
  return offset >= 0 && offset + 4 <= raw.length
    && raw[offset] === 0x28 && raw[offset + 1] === 0xb5
    && raw[offset + 2] === 0x2f && raw[offset + 3] === 0xfd
}

function isSkippableMagic(raw, offset) {
  return offset >= 0 && offset + 4 <= raw.length
    && raw[offset] >= SKIPPABLE_MAGIC_START && raw[offset] <= SKIPPABLE_MAGIC_END
    && raw[offset + 1] === 0x2a && raw[offset + 2] === 0x4d && raw[offset + 3] === 0x18
}

function findNextMagic(raw, from) {
  // 单趟向前扫描两类 magic。有效 frame 被 scanZstdFrames 按解析出的 end
  // 整段跳过；无效候选只把 cursor 前进一字节，所以任何字节最多被检查常数次，
  // 即使损坏输入里有大量伪 magic 也不会退化成 O(N²)。
  for (let i = Math.max(0, from); i + 4 <= raw.length; i += 1) {
    if (isZstdMagic(raw, i) || isSkippableMagic(raw, i)) return i
  }
  return -1
}

/**
 * 解析一个标准 zstd frame 的结尾 offset。
 * 返回 null 表示截断，undefined 表示非法头/块。
 * RFC 8878 §3.1.1：魔数、FHD、可选窗口/dict/content size、块序列、可选 checksum。
 */
export function parseZstdFrameEnd(raw, start, blockBudget) {
  if (!isZstdMagic(raw, start)) return undefined
  const descriptorOffset = start + 4
  if (descriptorOffset >= raw.length) return null
  const descriptor = raw[descriptorOffset]
  // bit 4 unused 和 bit 3 reserved 必须为 0
  if ((descriptor & 0x18) !== 0) return undefined

  const fcsFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksumSize = (descriptor & 0x04) !== 0 ? 4 : 0
  const dictIdSize = [0, 1, 2, 4][descriptor & 0x03]
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0)
    : fcsFlag === 1 ? 2
      : fcsFlag === 2 ? 4 : 8
  const windowSize = singleSegment ? 0 : 1
  let cursor = descriptorOffset + 1 + windowSize + dictIdSize + fcsSize
  if (cursor > raw.length) return null

  while (true) {
    if (blockBudget !== undefined) {
      if (blockBudget.remaining <= 0) return undefined
      blockBudget.remaining -= 1
    }
    if (cursor + 3 > raw.length) return null
    const header = raw.readUIntLE(cursor, 3)
    const lastBlock = (header & 1) !== 0
    const blockType = (header >>> 1) & 0x03
    const blockSize = header >>> 3
    if (blockType === 3 || blockSize > ZSTD_MAX_BLOCK_SIZE) return undefined
    // raw/compressed block stores blockSize bytes; RLE stores exactly one byte
    const payloadSize = blockType === 1 ? 1 : blockSize
    cursor += 3 + payloadSize
    if (cursor > raw.length) return null
    if (lastBlock) break
  }

  cursor += checksumSize
  return cursor <= raw.length ? cursor : null
}

/**
 * 解析输入中结构完整的 frame ranges，单趟线性扫描。
 * 非法头后尝试重新同步；截断帧之后的候选帧会标记 recovery，最终仍须由 decoder
 * 验证。正常帧按真实 frameEnd 跳过，所以压缩体内伪 magic 不参与切分。
 */
export function scanZstdFrames(raw, validateFrame) {
  const ranges = []
  let cursor = 0
  let firstOffset = -1
  let recovering = false
  let validatedBytes = 0
  // A corrupt input may contain overlapping plausible frame headers. Cap total block
  // headers parsed to the input byte length to keep even adversarial parsing O(N).
  const blockBudget = { remaining: raw.length }

  while (cursor + 4 <= raw.length && blockBudget.remaining > 0) {
    const candidate = findNextMagic(raw, cursor)
    if (candidate < 0) break
    if (firstOffset < 0) firstOffset = candidate

    if (isSkippableMagic(raw, candidate)) {
      if (recovering) {
        // Skippable payload 可任意包含数据且没有 decoder 校验；损坏后它不能
        // 作为可信恢复锚点，不能按其长度跳过后续可能存在的 zstd frame。
        cursor = candidate + 1
        continue
      }
      if (candidate + 8 > raw.length) break
      const payloadSize = raw.readUInt32LE(candidate + 4)
      const end = candidate + 8 + payloadSize
      if (end > raw.length) {
        // Skippable frame 不含 checksum，payload 可任意包含 magic；安全起见停止。
        break
      }
      ranges.push({ start: candidate, end, type: 'skippable' })
      cursor = end
      continue
    }

    if (isZstdMagic(raw, candidate)) {
      const end = parseZstdFrameEnd(raw, candidate, blockBudget)
      if (end !== undefined && end !== null && end > candidate) {
        const frame = raw.subarray(candidate, end)
        let decoded
        let valid = true
        if (typeof validateFrame === 'function') {
          // Bound total decoder input for overlapping/adversarial candidates.
          // Healthy frames are disjoint, so total bytes is <= input size.
          if (validatedBytes + frame.length > raw.length * 2) {
            valid = false
          } else {
            validatedBytes += frame.length
            decoded = validateFrame(frame)
            valid = decoded !== undefined && decoded !== false
          }
        }
        if (valid) {
          ranges.push({
            start: candidate,
            end,
            type: 'frame',
            recovery: recovering,
            ...(typeof validateFrame === 'function' ? { decoded } : {}),
          })
          cursor = end
          continue
        }
        // Structurally plausible but decoder-invalid outer frame may have swallowed
        // later valid data. Resync at the next magic; candidate frame must decode.
      }
      recovering = true
      cursor = candidate + 1
      continue
    }

    cursor = candidate + 1
  }

  Object.defineProperty(ranges, 'firstOffset', { value: firstOffset, enumerable: false })
  return ranges
}

function safeDecode(decode, input) {
  try {
    const out = decode(input)
    return Buffer.isBuffer(out) ? out : Buffer.from(out ?? [])
  } catch {
    return undefined
  }
}

function defaultDecompress(input) {
  return zstdDecompressSync(input)
}

/**
 * 解压拼接的 zstd frames。使用 RFC 解析出的精确 ranges，每个完整 frame
 * 仅交给 decoder 一次；不依赖 Node 版本对拼接 frame 的不同处理行为。
 *
 * @param {Buffer} raw 可能是多帧拼接的原始字节
 * @param {(input: Buffer) => Buffer} [decompress] 可注入，便于测试旧 Node 与损坏帧
 * @returns {Buffer} 所有可完整识别 frame 的解压结果
 */
export function decompressZstdFrames(raw, decompress) {
  const decode = typeof decompress === 'function' ? decompress : defaultDecompress
  // Validate while scanning and cache each decoded frame. Healthy inputs decode every
  // frame once; corrupt candidates can be rejected and the scanner resynchronizes.
  const ranges = scanZstdFrames(raw, (frame) => safeDecode(decode, frame))
  const frames = ranges.filter((range) => range.type === 'frame')
  return Buffer.concat(frames.map((range) => range.decoded ?? Buffer.alloc(0)))
}
