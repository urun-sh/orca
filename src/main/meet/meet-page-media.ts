// The meeting page's ears and mouth, installed before any page script runs. Ported from urun-sh/examples
// qwen-live/meeting/backend/meeting_runtime/media_hooks.py (3d7df62e): no PulseAudio, everything rides
// the page's own WebRTC graph.
//   Ears: every remote audio track is mixed into one AudioWorklet at 24 kHz; each ~100 ms of PCM16 goes
//   to the binding MEET_EARS_BINDING as base64.
//   Mouth: `MEET_SPEAK(b64)` queues PCM16 24 kHz on a gap-free timeline into a MediaStreamDestination,
//   which is the page's microphone: getUserMedia's audio track and every audio sender carry it.
//   `MEET_FLUSH()` drops what is queued and not yet played (barge-in) and returns its milliseconds.

export const MEET_PCM_RATE = 24_000
export const MEET_EARS_BINDING = '__orcaMeetEars'
export const MEET_SPEAK = '__orcaMeetSpeak'
export const MEET_FLUSH = '__orcaMeetFlush'
export const MEET_STATS = '__orcaMeetStats'

export const MEET_PAGE_MEDIA_SCRIPT = `(() => {
  if (window.__orcaMeetMedia) return;
  window.__orcaMeetMedia = true;
  const RATE = ${MEET_PCM_RATE};
  const stats = { earTracks: 0, earChunks: 0, spoken: 0, flushedMs: 0, senders: 0 };

  const WORKLET = \`
    class OrcaMeetEars extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(${MEET_PCM_RATE / 10}); this.n = 0; }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch) {
          for (let i = 0; i < ch.length; i++) {
            this.buf[this.n++] = ch[i];
            if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(this.buf.length); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('orca-meet-ears', OrcaMeetEars);
  \`;
  // Audio starts on first use, once the page runs: a blob URL made while Meet's document is still
  // being created hangs its renderer (measured 4 of 4 loads on 2026-12-18).
  let audio = null;
  function audioGraph() {
    if (!audio) {
      const ctx = new AudioContext({ sampleRate: RATE });
      const worklet = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      audio = { ctx, mouth: ctx.createMediaStreamDestination(), ready: ctx.audioWorklet.addModule(worklet) };
    }
    if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    return audio;
  }

  function toBase64(f32) {
    const pcm = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // One ears node: WebAudio sums every input, so N remote tracks are one stream, never N interleaved.
  let ears = null;
  const earSources = new Map();
  async function earsNode() {
    const { ctx, ready } = audioGraph();
    await ready;
    if (!ears) {
      ears = new AudioWorkletNode(ctx, 'orca-meet-ears');
      ears.port.onmessage = (event) => {
        stats.earChunks++;
        const send = window.${MEET_EARS_BINDING};
        if (typeof send === 'function') send(toBase64(event.data));
      };
    }
    return ears;
  }
  // Chrome feeds a remote WebRTC track to WebAudio only while a media element plays it too.
  function keepFlowing(track) {
    const attach = () => {
      const el = document.createElement('audio');
      el.muted = true; el.autoplay = true; el.srcObject = new MediaStream([track]); el.style.display = 'none';
      document.documentElement.appendChild(el);
      track.addEventListener('ended', () => el.remove());
    };
    if (document.documentElement) attach(); else document.addEventListener('DOMContentLoaded', attach, { once: true });
  }
  function hear(track) {
    if (earSources.has(track.id)) return;
    const source = audioGraph().ctx.createMediaStreamSource(new MediaStream([track]));
    earSources.set(track.id, source);
    stats.earTracks = earSources.size;
    track.addEventListener('ended', () => {
      try { source.disconnect(); } catch (e) {}
      earSources.delete(track.id);
      stats.earTracks = earSources.size;
    });
    earsNode().then((node) => source.connect(node)).catch(() => {});
    keepFlowing(track);
  }

  // The mouth: one destination node; clones of its track replace the page's microphone on every
  // audio sender. getUserMedia stays native (Chromium's fake device): a page whose microphone is not
  // a capture device keeps asking for one.
  const ours = new WeakSet();
  function mouthTrack() {
    const track = audioGraph().mouth.stream.getAudioTracks()[0].clone();
    ours.add(track);
    return track;
  }
  function takeOver(sender) {
    const track = sender && sender.track;
    if (!track || track.kind !== 'audio' || ours.has(track)) return;
    sender.replaceTrack(mouthTrack()).catch(() => {});
  }

  const peers = new Set();
  const NativePC = window.RTCPeerConnection;
  class OrcaMeetPC extends NativePC {
    constructor(...args) {
      super(...args);
      peers.add(this);
      this.addEventListener('track', (event) => { if (event.track.kind === 'audio') hear(event.track); });
      this.addEventListener('connectionstatechange', () => { if (this.connectionState === 'closed') peers.delete(this); });
    }
    // replaceTrack never renegotiates, so the swap is invisible to the far end.
    addTrack(...args) {
      const sender = super.addTrack(...args);
      takeOver(sender);
      return sender;
    }
    addTransceiver(...args) {
      const transceiver = super.addTransceiver(...args);
      takeOver(transceiver.sender);
      return transceiver;
    }
  }
  window.RTCPeerConnection = OrcaMeetPC;
  // Whatever path put another audio track on a sender (a device switch, a replaceTrack), ours goes back.
  setInterval(() => {
    let senders = 0;
    for (const pc of peers) {
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === 'audio') senders++;
        takeOver(sender);
      }
    }
    stats.senders = senders;
  }, 1000);

  let next = 0;
  const playing = new Set();
  window.${MEET_SPEAK} = (b64) => {
    const bin = atob(b64);
    const n = bin.length >> 1;
    if (!n) return 0;
    const { ctx, mouth } = audioGraph();
    const buffer = ctx.createBuffer(1, n, RATE);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      ch[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(mouth);
    const at = Math.max(ctx.currentTime, next);
    source.onended = () => playing.delete(source);
    playing.add(source);
    source.start(at);
    next = at + buffer.duration;
    stats.spoken += n;
    return Math.round((next - ctx.currentTime) * 1000);
  };
  window.${MEET_FLUSH} = () => {
    if (!audio) return 0;
    const ctx = audio.ctx;
    const dropped = Math.max(0, Math.round((next - ctx.currentTime) * 1000));
    for (const source of playing) { try { source.stop(); } catch (e) {} }
    playing.clear();
    next = ctx.currentTime;
    stats.flushedMs += dropped;
    return dropped;
  };
  window.${MEET_STATS} = () => {
    const ctx = audio && audio.ctx;
    return { ...stats, state: ctx ? ctx.state : 'idle', queuedMs: ctx ? Math.max(0, Math.round((next - ctx.currentTime) * 1000)) : 0 };
  };
})()`
