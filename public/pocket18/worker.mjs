/* Pocket 18M local synthesis worker. Kyutai Pocket TTS (CC BY 4.0), October
 * 18M reflection model ONNX export by Maxime Vidal. Tokenizer by vlapky (MIT).
 * https://huggingface.co/maxime/pocket-tts-18m-onnx
 * Voice inputs, embeddings, book text and generated speech never leave this worker
 * except via same-device postMessage. Only public assets are fetched. */
import { SentencePieceTokenizer } from 'https://cdn.jsdelivr.net/gh/vlapky/pocket-tts-js@7d7a27423b0845eb0425c81a8aa5ed3f3d973eef/src/tokenizer.js'
import { parseNpyFloat32 } from 'https://cdn.jsdelivr.net/gh/vlapky/pocket-tts-js@7d7a27423b0845eb0425c81a8aa5ed3f3d973eef/src/binary.js'
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/ort.min.mjs'

const BASE = 'https://huggingface.co/maxime/pocket-tts-18m-onnx/resolve/9b874ef8e0be4a95a352a0fe0455e064e75404e0/english_18m_refl_2026-10/'
const RATE = 24000, MAX_TOKENS = 50, MAX_FRAMES = 250
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/'
ort.env.wasm.numThreads = 1
ort.env.wasm.proxy = false
let bundle, tokenizer, voice, snapshot, snapshotCapacity = 0
const sessions = {}
let running = false, cancelled = false
const say = text => postMessage({ type: 'progress', text })
const tensor = (data, shape, dtype = 'float32') => new ort.Tensor(dtype, data, shape)
const empty = n => tensor(new Float32Array(0), [1, 0, n])
const check = () => { if (cancelled) throw new DOMException('Cancelled', 'AbortError') }
const delay = () => new Promise(resolve => setTimeout(resolve, 0))

async function fetchAsset(name, validate = true) {
  const url = BASE + name
  let cache
  try { cache = await caches.open('pocket18-lab-model-v1') } catch { /* nonfatal */ }
  let response = await cache?.match(url)
  if (!response) {
    response = await fetch(url, { signal: AbortSignal.timeout(90000) })
    if (!response.ok) throw Error(`${name}: HTTP ${response.status}`)
    try { await cache?.put(url, response.clone()) } catch { /* nonfatal */ }
  }
  const bytes = await response.arrayBuffer()
  if (validate) {
    const info = bundle.files[name]
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), v => v.toString(16).padStart(2, '0')).join('')
    if (!info || hash !== info.sha256) {
      await cache?.delete(url)
      throw Error(`Integrity check failed: ${name}`)
    }
  }
  return bytes
}
async function load(name, file = name + '.onnx') {
  say('Loading Pocket 18M ' + name.replaceAll('_', ' ') + '…')
  return ort.InferenceSession.create(await fetchAsset(file), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' })
}
async function prepare(reference, embedding) {
  bundle = JSON.parse(new TextDecoder().decode(await fetchAsset('bundle.json', false)))
  if (bundle.model !== 'english_18m_refl_2026-10' || bundle.dims.text_embedding !== 512) throw Error('Unexpected Pocket 18M model bundle')
  tokenizer = SentencePieceTokenizer.fromBytes(new Uint8Array(await fetchAsset('tokenizer.model')))
  let newEmbedding = null
  if (embedding instanceof Float32Array && embedding.length >= 512 && embedding.length % 512 === 0 && embedding.length <= 512 * 160) {
    voice = tensor(embedding, [1, embedding.length / 512, 512])
  } else {
    if (!reference?.length) throw Error('Install Leo in Settings → Voice before playing.')
    const encoder = await load('mimi_encoder')
    try {
      say('Preparing Leo locally…')
      const enc = (await encoder.run({ audio: tensor(reference, [1, 1, reference.length]) })).conditioning
      const bos = parseNpyFloat32(await fetchAsset('bos_before_voice.npy'))
      const data = new Float32Array(bos.data.length + enc.data.length)
      data.set(bos.data); data.set(enc.data, bos.data.length)
      if (!data.every(Number.isFinite)) throw Error('Voice reference encoding failed')
      voice = tensor(data, [1, data.length / 512, 512])
      newEmbedding = data.slice()
      enc.dispose()
    } finally { await encoder.release() }
  }
  for (const name of ['text_conditioner', 'flow_lm_main', 'flow_lm_flow', 'mimi_decoder']) {
    sessions[name] = await load(name, name === 'flow_lm_main' ? 'flow_lm_main_int8.onnx' : name + '.onnx')
  }
  return newEmbedding
}
function zero(graph, capacity = 0) {
  return Object.fromEntries(bundle.graphs[graph].states.map(spec => {
    const dims = spec.shape.map(n => n < 0 ? capacity : n), size = dims.reduce((a, x) => a * x, 1)
    return [spec.name, tensor(spec.dtype === 'int64' ? new BigInt64Array(size) : new Float32Array(size), dims, spec.dtype)]
  }))
}
function takeState(graph, r) { return Object.fromEntries(bundle.graphs[graph].states.map(spec => [spec.name, r[spec.output]])) }
function copyState(s) { return Object.fromEntries(Object.entries(s).map(([name, t]) => [name, tensor(t.data.slice(), t.dims, t.type)])) }
function disposeState(s) { if (s) for (const t of Object.values(s)) t.dispose() }
function disposeResultExcept(result, keep) { const kept = new Set(Object.values(keep)); for (const t of Object.values(result)) if (!kept.has(t)) t.dispose() }
function noise() { return Math.sqrt(-2 * Math.log(Math.max(Math.random(), Number.EPSILON))) * Math.cos(2 * Math.PI * Math.random()) * Math.sqrt(bundle.temperature) }
async function voiceState(capacity) {
  if (!snapshot || snapshotCapacity < capacity) {
    disposeState(snapshot); snapshot = null
    snapshotCapacity = Math.ceil(capacity / 64) * 64
    const z = zero('flow_lm_main', snapshotCapacity), seq = empty(32)
    try {
      const r = await sessions.flow_lm_main.run({ sequence: seq, text_embeddings: voice, ...z })
      snapshot = takeState('flow_lm_main', r); disposeResultExcept(r, snapshot)
    } finally { seq.dispose(); disposeState(z) }
  }
  return copyState(snapshot)
}
function promptParts(text) {
  const normalized = text.trim().replace(/[—–]/g, ', ').replace(/[‘’]/g, "'").replace(/\s+/g, ' ')
  if (!normalized) throw Error('No text to narrate')
  const input = /[.!?]$/.test(normalized) ? normalized : normalized + '.'
  const ids = tokenizer.encodeIds(input)
  if (ids.length <= MAX_TOKENS) return [{ text: input, ids }]
  const result = []; let current = ''
  for (const word of input.split(' ')) {
    const next = current ? `${current} ${word}` : word
    if (tokenizer.encodeIds(next).length <= MAX_TOKENS) { current = next; continue }
    if (current) result.push({ text: current, ids: tokenizer.encodeIds(current) })
    const wordIds = tokenizer.encodeIds(word)
    if (wordIds.length > MAX_TOKENS) {
      for (let i = 0; i < wordIds.length; i += MAX_TOKENS) result.push({ text: word, ids: wordIds.slice(i, i + MAX_TOKENS) })
      current = ''
    } else current = word
  }
  if (current) result.push({ text: current, ids: tokenizer.encodeIds(current) })
  return result
}
function wav(parts, total) {
  const ab = new ArrayBuffer(44 + 2 * total), v = new DataView(ab), s = (i, t) => { for (const c of t) v.setUint8(i++, c.charCodeAt(0)) }
  s(0, 'RIFF'); v.setUint32(4, 36 + total * 2, true); s(8, 'WAVE'); s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, total * 2, true)
  let i = 0; for (const a of parts) for (const x of a) { const y = Math.max(-1, Math.min(1, x)); v.setInt16(44 + i++ * 2, Math.round(y * (y < 0 ? 32768 : 32767)), true) }
  return ab
}
async function speak(text) {
  if (!voice || !sessions.mimi_decoder) throw Error('Pocket 18M is not initialized')
  const start = performance.now(), parts = []
  let total = 0, first = 0
  const prompts = promptParts(text)
  for (const { text: part, ids } of prompts) {
    check()
    const maxFrames = Math.min(MAX_FRAMES, Math.ceil((ids.length / 3 + 2) * 12.5))
    let f = await voiceState(voice.dims[1] + ids.length + maxFrames + 8), d = zero('mimi_decoder'), seq = new Float32Array(32).fill(NaN), eos = null
    try {
      const tokens = tensor(BigInt64Array.from(ids.map(BigInt)), [1, ids.length], 'int64')
      const te = (await sessions.text_conditioner.run({ token_ids: tokens })).embeddings
      tokens.dispose()
      const zeroSequence = empty(32)
      const cond = await sessions.flow_lm_main.run({ sequence: zeroSequence, text_embeddings: te, ...f })
      disposeState(f); f = takeState('flow_lm_main', cond); disposeResultExcept(cond, f); te.dispose(); zeroSequence.dispose()
      const zeroText = empty(512)
      try {
        for (let n = 0; n < maxFrames; n++) {
          check()
          const inSeq = tensor(seq, [1, 1, 32])
          const r = await sessions.flow_lm_main.run({ sequence: inSeq, text_embeddings: zeroText, ...f })
          inSeq.dispose(); disposeState(f); f = takeState('flow_lm_main', r)
          const gaussian = tensor(Float32Array.from({ length: 32 }, noise), [1, 32])
          const latent = (await sessions.flow_lm_flow.run({ c: r.conditioning, x: gaussian })).latent
          seq = latent.data.slice(); latent.dispose(); gaussian.dispose()
          if (n >= 6 && r.eos_logit.data[0] > bundle.eos.threshold && eos === null) eos = n
          disposeResultExcept(r, f)
          const inLatent = tensor(seq, [1, 1, 32])
          const decoded = await sessions.mimi_decoder.run({ latent: inLatent, ...d })
          inLatent.dispose(); disposeState(d); d = takeState('mimi_decoder', decoded)
          const data = decoded.audio.data.slice(); disposeResultExcept(decoded, d)
          if (!first) first = performance.now() - start
          if (n === 0) for (let i = 0; i < Math.min(120, data.length); i++) data[i] *= i / 120
          for (const x of data) if (!Number.isFinite(x)) throw Error('Invalid audio output')
          parts.push(data); total += data.length
          if (eos !== null && n >= eos + (part.split(/\s+/).length <= 4 ? 5 : 3)) break
          if (n % 4 === 0) await delay() // allow seek/cancel to interrupt the worker
        }
      } finally { zeroText.dispose() }
      if (eos === null) throw Error('Pocket 18M reached its speech limit before finishing the passage. Try a shorter chunk.')
    } finally { disposeState(f); disposeState(d) }
  }
  check()
  if (!total) throw Error('Pocket 18M returned no audio')
  const seconds = (performance.now() - start) / 1000, duration = total / RATE
  return { wav: wav(parts, total), duration, seconds, rtfx: duration / seconds, firstMs: first }
}
self.onmessage = async ({ data: m }) => {
  if (m.type === 'cancel') { cancelled = true; return }
  if (running) { postMessage({ type: 'error', id: m.id, message: 'Pocket 18M worker busy' }); return }
  running = true; cancelled = false
  try {
    if (m.type === 'init') {
      const embedding = await prepare(m.reference, m.embedding)
      postMessage({ type: 'result', id: m.id, embedding }, embedding ? [embedding.buffer] : [])
    } else if (m.type === 'generate') {
      const result = await speak(m.text)
      postMessage({ type: 'result', id: m.id, ...result }, [result.wav])
    }
  } catch (e) { postMessage({ type: 'error', id: m.id, message: e.message || String(e), aborted: e.name === 'AbortError' }) }
  finally { running = false }
}
