// The voice page a link opens: mic to the host as PCM16 at 24 kHz, the bot's voice played back, and
// the words both ways. Inline and dependency-free, so any Orca serving its runtime serves it.
import { GPT_LIVE_SAMPLE_RATE } from './gpt-live-protocol'

/** Video the page may show beside the voice. Only `none` is built; `ltx` (an avatar the bot's voice
 *  drives, as the admin panel's LTX playground does) is reserved for VoiceVideoSink. */
export type VoiceVideoMode = 'none' | 'ltx'

export function voiceVideoMode(param: string | null): VoiceVideoMode {
  return param === 'ltx' ? 'ltx' : 'none'
}

export const VOICE_PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  // The token is in the URL: never send it anywhere as a referrer.
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:"
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

export function voiceRefusedPage(reason: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Voice link</title><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;margin:40px;color:#222">This voice link ${escapeHtml(reason)}. Ask the bot for a new one.</body>`
}

export function voicePage(botName: string, video: VoiceVideoMode): string {
  const bot = escapeHtml(botName)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Talk to ${bot}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font:15px system-ui,sans-serif;margin:0;background:#fafafa;color:#1a1a1a}
main{max-width:640px;margin:0 auto;padding:32px 20px}
h1{font-size:20px;margin:0 0 4px}
p.status{color:#666;margin:0 0 20px}
button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer}
button.primary{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
#video{display:none;width:100%;aspect-ratio:16/9;background:#000;border-radius:8px;margin-bottom:16px}
#log{margin-top:20px;white-space:pre-wrap;line-height:1.5}
.you{color:#1a1a1a}.bot{color:#2557d6}.note{color:#888;font-size:13px}
</style></head>
<body><main>
<h1>Talk to ${bot}</h1>
<p class="status" id="status">Press start and allow the microphone.</p>
<video id="video" playsinline autoplay muted></video>
<button class="primary" id="start">Start talking</button>
<button id="stop" hidden>Hang up</button>
<div id="log"></div>
</main>
<script>
const RATE = ${GPT_LIVE_SAMPLE_RATE}
const VIDEO = ${JSON.stringify(video)}
const BOT = ${JSON.stringify(botName).replaceAll('<', '\\u003c')}
const statusEl = document.getElementById('status')
const log = document.getElementById('log')
let socket, ctx, stream, playAt = 0, line = null
const say = (text) => { statusEl.textContent = text }
function write(who, text) {
  if (!line || line.dataset.who !== who) {
    line = document.createElement('div')
    line.dataset.who = who
    line.className = who
    line.textContent = who === 'you' ? 'You: ' : who === 'bot' ? BOT + ': ' : ''
    log.appendChild(line)
  }
  line.textContent += text
  window.scrollTo(0, document.body.scrollHeight)
}
function note(text) { line = null; write('note', text); line = null }
// Video hook: an LTX avatar driven by the bot's voice attaches here once it is built.
if (VIDEO === 'ltx') note('Video is not available yet; this call is voice only.')
const worklet = 'registerProcessor("mic",class extends AudioWorkletProcessor{process(i){const c=i[0][0];if(c)this.port.postMessage(c.slice(0));return true}})'
function play(buffer) {
  const pcm = new Int16Array(buffer)
  const audio = ctx.createBuffer(1, pcm.length, RATE)
  const out = audio.getChannelData(0)
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768
  const source = ctx.createBufferSource()
  source.buffer = audio
  source.connect(ctx.destination)
  playAt = Math.max(playAt, ctx.currentTime)
  source.start(playAt)
  playAt += audio.duration
}
async function start() {
  document.getElementById('start').hidden = true
  say('Connecting…')
  ctx = new AudioContext({ sampleRate: RATE })
  stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' })))
  const mic = new AudioWorkletNode(ctx, 'mic')
  ctx.createMediaStreamSource(stream).connect(mic)
  socket = new WebSocket(location.href.replace(/^http/, 'ws').replace(/[?#].*$/, '') + '/socket')
  socket.binaryType = 'arraybuffer'
  let pending = []
  mic.port.onmessage = (event) => {
    if (socket.readyState !== 1) return
    pending.push(event.data)
    if (pending.length < 8) return
    const size = pending.reduce((n, c) => n + c.length, 0)
    const pcm = new Int16Array(size)
    let at = 0
    for (const chunk of pending) for (let i = 0; i < chunk.length; i++) pcm[at++] = Math.max(-1, Math.min(1, chunk[i])) * 32767
    pending = []
    socket.send(pcm.buffer)
  }
  socket.onmessage = (event) => {
    if (typeof event.data !== 'string') return play(event.data)
    const notice = JSON.parse(event.data)
    if (notice.type === 'ready') say('Connected. Talk to ' + BOT + '.')
    else if (notice.type === 'transcript') write(notice.who, notice.text)
    else if (notice.type === 'working') { say(BOT + ' is working on it…'); note('Asked ' + BOT + ': ' + notice.request) }
    else if (notice.type === 'answered') say('Connected. Talk to ' + BOT + '.')
    else if (notice.type === 'ended') { say('Call ended: ' + notice.reason); hangUp() }
  }
  socket.onclose = () => { say('Call ended.'); hangUp() }
  document.getElementById('stop').hidden = false
}
function hangUp() {
  document.getElementById('stop').hidden = true
  stream?.getTracks().forEach((track) => track.stop())
  if (socket && socket.readyState <= 1) socket.close(1000)
}
document.getElementById('start').onclick = () => start().catch((error) => { say('Could not start: ' + error.message); hangUp() })
document.getElementById('stop').onclick = hangUp
</script>
</body></html>`
}
