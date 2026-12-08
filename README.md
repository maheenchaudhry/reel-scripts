# Reel Scripts

A Chrome extension for content research on Instagram. Open a profile and Reel Scripts sorts its posts by views, likes, comments or outlier score. It can also pull timestamped transcripts, download videos and export everything to CSV.

Built for Close With Copy's content team to find high-performing reels and study their hooks and scripts.

It runs in desktop Chrome (version 111 or later). It doesn't work on phones.

## Features

- Sort a profile's posts by views, likes, comments or outlier score
- Get timestamped transcripts through Groq or OpenAI Whisper, using your own API key
- Download videos
- Export everything to CSV

## Install

1. Download or clone this repo.
2. Put the folder somewhere permanent, such as Documents. Chrome loads the extension from this folder every time, so don't delete it.
3. In Chrome, go to `chrome://extensions`.
4. Turn on **Developer mode** (top right).
5. Click **Load unpacked** and choose this folder.
6. Click the puzzle-piece icon in Chrome's toolbar and pin **Reel Scripts**.

## Set up transcripts (once)

1. Open Instagram and click the Reel Scripts icon. A panel opens on the right.
2. Click the gear icon.
3. Paste an API key into **API key** and click **Save**. You can create a free Groq key at [console.groq.com/keys](https://console.groq.com/keys).

The key is saved in Chrome's local storage on your machine and isn't sent anywhere except the transcription API.

## Use it

1. Open an Instagram profile and click its **Reels** tab. Instagram only shows view counts there.
2. Reload the page, then click the Reel Scripts icon.
3. Click **Load posts** to collect more posts.
4. Sort with the first menu. Click **Transcript** on any video, or **Transcribe top 5**.

## Troubleshooting

- **The icon does nothing:** reload the Instagram tab.
- **The list is empty:** make sure you're on the Reels tab, then reload the page.
- **"Add a transcription API key in Settings first":** follow the transcript setup above.
- **Chrome asks about developer-mode extensions on startup:** choose to keep the extension.

## Updating

Pull the latest version, then click the reload arrow on the Reel Scripts card in `chrome://extensions` and reload Instagram.
