import { parentOf } from '../Fs.ts'
import { CommandError, type CommandHandler } from '../Shell.ts'
import { mkdirs } from './files.ts'

type Codec = 'pcm_f32le' | 'pcm_s16le'

function resampleChannel(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || input.length === 0) return input
  const outLength = Math.max(1, Math.round((input.length * dstRate) / srcRate))
  const output = new Float32Array(outLength)
  const ratio = srcRate / dstRate
  const radius = 8
  const cutoff = dstRate < srcRate ? dstRate / srcRate : 1

  for (let i = 0; i < outLength; i++) {
    const center = i * ratio
    const base = Math.floor(center)
    const start = Math.max(0, base - radius + 1)
    const end = Math.min(input.length - 1, base + radius)
    let acc = 0
    let weightSum = 0

    for (let j = start; j <= end; j++) {
      const d = center - j
      if (d === 0) {
        acc += input[j]!
        weightSum += 1
        continue
      }
      const x = Math.PI * d * cutoff
      const sinc = Math.sin(x) / x
      const win = Math.sin((Math.PI * d) / radius) / ((Math.PI * d) / radius)
      const w = sinc * win
      acc += input[j]! * w
      weightSum += w
    }
    output[i] = weightSum !== 0 ? acc / weightSum : 0
  }
  return output
}

function mixChannels(
  channels: readonly Float32Array[],
  targetChannels: number,
): readonly Float32Array[] {
  const first = channels[0]
  if (!first) return []
  if (channels.length === targetChannels) return channels

  if (targetChannels === 1) {
    const out = new Float32Array(first.length)
    const scale = 1 / channels.length
    for (let i = 0; i < first.length; i++) {
      let sum = 0
      for (const ch of channels) sum += ch[i] ?? 0
      out[i] = sum * scale
    }
    return [out]
  }

  if (targetChannels === 2 && channels.length === 1) return [first, new Float32Array(first)]
  return channels.slice(0, targetChannels)
}

function encodeWav(
  channels: readonly Float32Array[],
  sampleRate: number,
  codec: Codec,
): Uint8Array {
  const numChannels = channels.length
  const numFrames = channels[0]?.length ?? 0
  const bytesPerSample = codec === 'pcm_f32le' ? 4 : 2
  const formatTag = codec === 'pcm_f32le' ? 3 : 1
  const blockAlign = numChannels * bytesPerSample
  const byteRate = sampleRate * blockAlign
  const dataSize = numFrames * blockAlign
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)

  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  view.setUint32(4, 36 + dataSize, true)
  bytes.set([0x57, 0x41, 0x56, 0x45], 8)
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12)
  view.setUint32(16, 16, true)
  view.setUint16(20, formatTag, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bytesPerSample * 8, true)
  bytes.set([0x64, 0x61, 0x74, 0x61], 36)
  view.setUint32(40, dataSize, true)

  let offset = 44
  if (codec === 'pcm_f32le') {
    for (let i = 0; i < numFrames; i++) {
      for (let c = 0; c < numChannels; c++) {
        view.setFloat32(offset, channels[c]![i] ?? 0, true)
        offset += 4
      }
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const s = Math.max(-1, Math.min(1, channels[c]![i] ?? 0))
        const int16 =
          s < 0 ? Math.max(-32768, Math.round(s * 32768)) : Math.min(32767, Math.round(s * 32767))
        view.setInt16(offset, int16, true)
        offset += 2
      }
    }
  }
  return bytes
}

export const ffmpeg: CommandHandler = async (ctx) => {
  const args = ctx.args
  let inputPath: string | undefined
  let outputPath: string | undefined
  let overwrite = false
  let noOverwrite = false
  let targetChannels: number | undefined
  let targetRate: number | undefined
  let codec: Codec = 'pcm_s16le'

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-version' || arg === '--version') {
      ctx.stdout.write('ffmpeg version 7.0 (nanocode-ts embedded MP3->WAV)\n')
      return 0
    }
    if (arg === '-h' || arg === '-help' || arg === '--help') {
      ctx.stdout.write(
        'usage: ffmpeg [-nostdin] [-v LEVEL] [-y] -i INPUT.mp3 [-ac 1|2] [-ar RATE] [-c:a pcm_f32le|pcm_s16le] OUTPUT.wav\n',
      )
      return 0
    }
    if (
      arg === '-nostdin' ||
      arg === '-hide_banner' ||
      arg === '-vn' ||
      arg === '-sn' ||
      arg === '-dn'
    )
      continue
    if (arg === '-y') {
      overwrite = true
      continue
    }
    if (arg === '-n') {
      noOverwrite = true
      continue
    }
    if (arg === '-v' || arg === '-loglevel' || arg === '-f' || arg === '-map') {
      i++
      continue
    }
    if (arg === '-i') {
      inputPath = args[++i]
      if (inputPath === undefined) throw new CommandError('missing argument for -i', 1)
      continue
    }
    if (arg === '-ac') {
      const raw = args[++i]
      const parsed = Number(raw)
      if (parsed !== 1 && parsed !== 2)
        throw new CommandError("invalid audio channel count '" + (raw ?? '') + "'", 1)
      targetChannels = parsed
      continue
    }
    if (arg === '-ar') {
      const raw = args[++i]
      const parsed = Number(raw)
      if (!Number.isFinite(parsed) || parsed <= 0)
        throw new CommandError("invalid sample rate '" + (raw ?? '') + "'", 1)
      targetRate = Math.round(parsed)
      continue
    }
    if (arg === '-c:a' || arg === '-acodec' || arg === '-codec:a') {
      const raw = args[++i]
      if (raw !== 'pcm_f32le' && raw !== 'pcm_s16le')
        throw new CommandError("unsupported audio codec '" + (raw ?? '') + "'", 1)
      codec = raw
      continue
    }
    if (arg.startsWith('-')) continue
    outputPath = arg
  }

  if (!inputPath) throw new CommandError('missing input file (-i)', 1)
  if (!outputPath) throw new CommandError('missing output file', 1)

  const resolvedIn = ctx.resolve(inputPath)
  const inStat = await ctx.fs.stat(resolvedIn)
  if (!inStat || inStat.kind !== 'file')
    throw new CommandError(inputPath + ': No such file or directory', 1)

  const resolvedOut = ctx.resolve(outputPath)
  if (noOverwrite && !overwrite && (await ctx.fs.stat(resolvedOut)))
    throw new CommandError("File '" + outputPath + "' already exists. Exiting.", 1)

  const mp3Bytes = await ctx.fs.read(resolvedIn)
  const moduleName = 'mpg123-decoder'
  const { MPEGDecoder } = (await import(moduleName)) as typeof import('mpg123-decoder')
  const decoder = new MPEGDecoder()
  await decoder.ready
  let decoded
  try {
    decoded = decoder.decode(mp3Bytes)
  } finally {
    decoder.free()
  }

  if (!decoded.channelData.length || decoded.samplesDecoded === 0)
    throw new CommandError(inputPath + ': failed to decode MP3 audio', 1)

  const desiredChannels = targetChannels ?? decoded.channelData.length
  const desiredRate = targetRate ?? decoded.sampleRate
  const mixed = mixChannels(decoded.channelData, desiredChannels)
  const resampled = mixed.map((ch) => resampleChannel(ch, decoded.sampleRate, desiredRate))
  const wav = encodeWav(resampled, desiredRate, codec)

  await mkdirs(ctx.fs, parentOf(resolvedOut))
  await ctx.fs.write(resolvedOut, wav)
  return 0
}
