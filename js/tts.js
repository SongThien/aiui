import { blobFromDataUrl, mediaGet, mediaPut } from './media-store.js';
import { guestMode, serverMode } from './server-api.js';
import { resolveTts, ttsEndpoint } from './tts-config.mjs';

let current;
const pending = new Map();
const recentClips = new Map();
const RECENT_CLIPS = 4;

function stopSpeech() {
  if (!current) return;
  const previous = current;
  current = null;
  if (!previous.key) previous.controller.abort();
  previous.audio?.pause();
  if (previous.url) URL.revokeObjectURL(previous.url);
}

async function requestSpeech(config, input, signal) {
  const endpoint = ttsEndpoint(config.endpoint).href;
  const response = await fetch('/api/tts', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', ...(serverMode() ? { 'x-aiui-account': 'owner' } : {}) },
    body: JSON.stringify({ config: { ...config, endpoint }, input: input.trim().slice(0, 20_000).replace(/[\uD800-\uDBFF]$/, '') }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error?.message || `TTS request failed (HTTP ${response.status}).`);
  }
  return response.blob();
}

function saveClip(blob, key, chatId) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  }).then((dataUrl) => mediaPut({ kind: 'audio', id: key, dataUrl, mime: blob.type }, { chatId, keepId: true, src: 'tts' }));
}

async function loadClip(config, input, { key, chatId, controller }) {
  if (!key) return requestSpeech(config, input, controller.signal);
  const recent = recentClips.get(key);
  if (recent) return recent;
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const validMediaKey = /^[a-zA-Z0-9_-]{1,100}$/.test(key);
  const load = async () => {
    const saved = validMediaKey ? await mediaGet(key).catch(() => null) : null;
    if (saved?.dataUrl) return blobFromDataUrl(saved.dataUrl);
    const blob = await requestSpeech(config, input);
    recentClips.set(key, blob);
    if (recentClips.size > RECENT_CLIPS) recentClips.delete(recentClips.keys().next().value);
    if (validMediaKey) await saveClip(blob, key, chatId).catch(() => {});
    return blob;
  };
  const task = load().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

async function startAudio(playback, automatic) {
  try {
    await playback.audio.play();
    return current === playback;
  } catch (error) {
    if (current !== playback) return false;
    if (error.name === 'NotAllowedError') {
      if (automatic) return false;
      throw new Error('Audio is ready. Click Read aloud again to play it.');
    }
    stopSpeech();
    throw error;
  }
}

export async function playSpeech(config, input, { key, chatId, automatic = false } = {}) {
  if (key && current?.key === key) {
    const playback = current;
    if (!playback.audio) return playback.started;
    if (playback.audio.paused || playback.audio.ended) return startAudio(playback, automatic);
    playback.audio.pause();
    playback.audio.currentTime = 0;
    return false;
  }
  stopSpeech();
  const playback = { key, chatId, controller: new AbortController() };
  current = playback;
  playback.started = loadClip(config, input, playback).then((blob) => {
    if (current !== playback) return false;
    playback.url = URL.createObjectURL(blob);
    playback.audio = new Audio(playback.url);
    return startAudio(playback, automatic);
  }, (error) => {
    if (current !== playback) return false;
    stopSpeech();
    throw error;
  });
  return playback.started;
}

export function messageSpeech(settings, message, chatId, round = message?.rounds?.findLast((item) => item.speech)) {
  if (!chatId || guestMode() || typeof round?.speech?.text !== 'string' || !round.speech.text.trim()) return null;
  const agent = settings.agents.find(({ id }) => id === round.speech.agentId);
  const config = resolveTts(settings.ttsProviders, agent?.tts);
  if (!config?.enabled || !config.endpoint) return null;
  return { config, input: round.speech.text, chatId, key: `tts_${chatId.length}_${chatId}_${message.id}_${message.rounds.indexOf(round)}` };
}
