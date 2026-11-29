import * as ort from 'onnxruntime-web'
import modelUrl from './ocr_korean.onnx?url'
import dictionary from './ppocrv5_korean_dict.txt?raw'
import { findInkBounds } from './inkBounds.js'

ort.env.wasm.numThreads = 1
const height = 48
const chars = ['', ...dictionary.replace(/\r?\n$/, '').split(/\r?\n/), ' ']
let session

function prepare(bitmap) {
  const source = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
  source.drawImage(bitmap, 0, 0)
  const bounds = findInkBounds(source.getImageData(0, 0, bitmap.width, bitmap.height))
  if (!bounds) return null

  const pad = Math.max(1, Math.round(bounds.height * 0.06))
  const width = Math.min(3200, Math.max(8,
    Math.ceil(height * (bounds.width + 2 * pad) / (bounds.height + 2 * pad))))
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, width, height)
  ctx.imageSmoothingQuality = 'high'
  const sx = width / (bounds.width + 2 * pad)
  const sy = height / (bounds.height + 2 * pad)
  ctx.drawImage(source.canvas, bounds.x, bounds.y, bounds.width, bounds.height,
    pad * sx, pad * sy, bounds.width * sx, bounds.height * sy)

  // PaddleOCR expects planar BGR normalized to [-1, 1].
  const { data } = ctx.getImageData(0, 0, width, height)
  const plane = width * height
  const pixels = new Float32Array(plane * 3)
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < plane; i++) {
      pixels[c * plane + i] = data[i * 4 + 2 - c] / 127.5 - 1
    }
  }
  return { tensor: new ort.Tensor('float32', pixels, [1, 3, height, width]), bounds }
}

function decodeWord(scores, classCount) {
  if (classCount !== chars.length) throw new Error('OCR 문자 사전이 모델과 일치하지 않습니다.')
  let previous = 0
  let text = ''
  for (let offset = 0; offset < scores.length; offset += classCount) {
    let best = 0
    for (let id = 1; id < classCount; id++) {
      if (scores[offset + id] > scores[offset + best]) best = id
    }
    if (best !== previous) text += chars[best]
    previous = best
  }
  return text.trim().normalize('NFC')
}

export async function recognizeWord(bitmap) {
  const input = prepare(bitmap)
  if (!input) return { text: '', bounds: null }

  session ??= ort.InferenceSession.create(modelUrl, { executionProviders: ['wasm'] }).catch(error => {
    session = undefined
    throw error
  })
  const model = await session
  const values = await model.run({ [model.inputNames[0]]: input.tensor })
  const output = values[model.outputNames[0]]
  return { text: decodeWord(output.data, output.dims[2]), bounds: input.bounds }
}
