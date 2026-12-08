const PROVIDERS = {
  groq: { base: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' },
  openai: { base: 'https://api.openai.com/v1', model: 'whisper-1' },
};
const MAX_BYTES = 24 * 1024 * 1024;

chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {
    // Not an Instagram tab, or the tab was open before the extension was loaded.
    if (!/^https:\/\/www\.instagram\.com\//.test(tab.url || '')) {
      chrome.tabs.create({ url: 'https://www.instagram.com/' });
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'download') {
    (async () => {
      let started = 0;
      for (const file of message.files || []) {
        try {
          await chrome.downloads.download({ url: file.url, filename: file.filename, conflictAction: 'uniquify', saveAs: false });
          started += 1;
        } catch (error) { /* skip a file that will not start */ }
      }
      sendResponse({ ok: true, started });
    })();
    return true;
  }
  if (!message || message.type !== 'transcribe') return;
  transcribe(message)
    .then((text) => sendResponse({ ok: true, text }))
    .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
  return true;
});

async function download(url) {
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error('Could not download the video (' + response.status + '). Reload the page and try again.');
  return response.blob();
}

async function transcribe({ videoUrl, audioUrl }) {
  const saved = await chrome.storage.local.get(['provider', 'apiKey', 'model']);
  const provider = PROVIDERS[saved.provider] ? saved.provider : 'groq';
  if (!saved.apiKey) throw new Error('Add a transcription API key in Settings first.');
  if (!videoUrl && !audioUrl) throw new Error('No video file seen for this post yet. Open the post once, then try again.');

  let blob = await download(videoUrl || audioUrl);
  if (blob.size > MAX_BYTES && videoUrl && audioUrl) blob = await download(audioUrl);
  if (blob.size > MAX_BYTES) throw new Error('This video is too large to transcribe (over 24 MB).');

  const form = new FormData();
  form.append('file', blob, 'reel.mp4');
  form.append('model', saved.model || PROVIDERS[provider].model);
  form.append('response_format', 'verbose_json');

  const response = await fetch(PROVIDERS[provider].base + '/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + saved.apiKey },
    body: form,
  });
  const body = await response.text();
  if (!response.ok) throw new Error('Transcription failed (' + response.status + '): ' + body.slice(0, 200));
  const data = JSON.parse(body);
  const segments = Array.isArray(data.segments) ? data.segments : [];
  const lines = segments
    .map((segment) => ({ start: Number(segment.start) || 0, text: String(segment.text || '').trim() }))
    .filter((segment) => segment.text)
    .map((segment) => '[' + clock(segment.start) + '] ' + segment.text);
  const text = lines.length ? lines.join('\n') : (data.text || '').trim();
  return text || '(no speech found)';
}

function clock(seconds) {
  const total = Math.floor(seconds);
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}
