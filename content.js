// The panel. Receives post details from inject.js, sorts and filters them, and
// asks the background worker for transcripts and downloads.
(() => {
  const TAG = 'reel-scripts';
  const RESERVED = new Set([
    'p', 'reel', 'reels', 'explore', 'direct', 'stories', 'accounts', 'tv', 'about',
    'legal', 'developer', 'challenge', 'web', 'api', 'graphql', 'your_activity', 'emails',
  ]);
  const DAY = 86400;
  const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  const items = new Map();
  let transcripts = {};
  let saved = {};
  const busy = new Set();
  const errors = {};
  const selected = new Set();
  const state = {
    open: false, sort: 'views', videosOnly: true, scope: 'page', days: 0, target: 100,
    settings: false, scrolling: false, batch: false, playing: null, speed: 1, note: '',
  };
  let ui = null;
  let renderTimer = null;
  let lastHref = location.href;

  chrome.storage.local.get(['transcripts', 'saved']).then((stored) => {
    transcripts = stored.transcripts || {};
    saved = stored.saved || {};
    queueRender();
  });

  // ---- data ---------------------------------------------------------------

  function pageInfo() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (!parts.length) return { kind: 'other' };
    if ((parts[0] === 'p' || parts[0] === 'reel' || parts[0] === 'reels') && parts[1]) {
      return { kind: 'post', code: parts[1] };
    }
    if ((parts[1] === 'p' || parts[1] === 'reel') && parts[2]) return { kind: 'post', code: parts[2] };
    if (!RESERVED.has(parts[0]) || parts[1] === 'saved') {
      if (parts[1] === 'saved') return { kind: 'other' };
      return { kind: 'profile', user: parts[0].toLowerCase(), tab: parts[1] || '' };
    }
    return { kind: 'other' };
  }

  // Instagram post codes carry the time the post was made.
  function timeFromCode(code) {
    try {
      let id = 0n;
      for (const ch of code.slice(0, 11)) {
        const index = CODE_ALPHABET.indexOf(ch);
        if (index < 0) return null;
        id = id * 64n + BigInt(index);
      }
      const ms = Number((id >> 23n) + 1314220021721n);
      if (ms < 1.28e12 || ms > Date.now() + DAY * 1000) return null;
      return Math.floor(ms / 1000);
    } catch (e) {
      return null;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== TAG) return;
    if (event.data.type !== 'items' || !Array.isArray(event.data.items)) return;
    const page = pageInfo();
    for (const incoming of event.data.items) {
      if (!incoming || typeof incoming.code !== 'string') continue;
      const merged = items.get(incoming.code) || { code: incoming.code };
      Object.assign(merged, incoming);
      if (!merged.ts) merged.ts = timeFromCode(merged.code);
      if (!merged.seenOn && page.kind === 'profile') merged.seenOn = page.user;
      if (!merged.seenPath) merged.seenPath = location.pathname;
      items.set(incoming.code, merged);
    }
    queueRender();
  });
  window.postMessage({ source: TAG, type: 'replay' }, location.origin);

  const account = (it) => (it.owner || it.seenOn || '').toLowerCase();

  function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // Outlier score: how many times a post beat the account's typical recent post.
  // Typical = the median of its 25 most recent posts, leaving out pinned posts and
  // posts under 3 days old. Views are used when known, otherwise likes.
  function outlierScores(pool) {
    const byAccount = new Map();
    for (const it of pool) {
      const key = account(it);
      if (!key) continue;
      if (!byAccount.has(key)) byAccount.set(key, []);
      byAccount.get(key).push(it);
    }
    const cutoff = Date.now() / 1000 - 3 * DAY;
    const scores = new Map();
    for (const list of byAccount.values()) {
      const settled = list
        .filter((it) => !it.pinned && it.ts && it.ts < cutoff)
        .sort((a, b) => b.ts - a.ts);
      const typical = {};
      for (const metric of ['views', 'likes']) {
        const values = settled.filter((it) => typeof it[metric] === 'number' && it[metric] > 0)
          .slice(0, 25).map((it) => it[metric]);
        typical[metric] = values.length >= 5 ? median(values) : null;
      }
      for (const it of list) {
        const metric = typeof it.views === 'number' && typical.views ? 'views'
          : typeof it.likes === 'number' && typical.likes ? 'likes' : null;
        if (!metric) continue;
        scores.set(it.code, { score: it[metric] / typical[metric], metric, typical: typical[metric] });
      }
    }
    return scores;
  }

  function currentView() {
    const page = pageInfo();
    const pool = state.scope === 'saved' ? Object.values(saved) : [...items.values()];
    const scores = outlierScores(pool);
    let list = pool;
    if (state.scope === 'page') {
      if (page.kind === 'post') list = list.filter((it) => it.code === page.code);
      else if (page.kind === 'profile') list = list.filter((it) => account(it) === page.user);
      else list = list.filter((it) => it.seenPath === location.pathname);
    }
    const single = state.scope === 'page' && page.kind === 'post';
    if (state.videosOnly && !single) list = list.filter((it) => it.isVideo);
    if (state.days && !single) {
      const since = Date.now() / 1000 - state.days * DAY;
      list = list.filter((it) => it.ts && it.ts >= since);
    }
    const key = state.sort;
    if (key === 'oldest') list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    else if (key === 'outlier') {
      list.sort((a, b) => ((scores.get(b.code) || {}).score || 0) - ((scores.get(a.code) || {}).score || 0));
    } else list.sort((a, b) => (b[key] || 0) - (a[key] || 0));
    return { list, scores, page };
  }

  const postUrl = (it) => 'https://www.instagram.com/' + (it.isVideo ? 'reel' : 'p') + '/' + it.code + '/';

  function audioFromDash(xml) {
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      for (const rep of doc.getElementsByTagName('Representation')) {
        const parent = rep.parentElement;
        const kind = (rep.getAttribute('mimeType') || '') + ' ' +
          ((parent && parent.getAttribute('contentType')) || '') + ' ' +
          ((parent && parent.getAttribute('mimeType')) || '');
        if (!/audio/i.test(kind)) continue;
        const base = rep.getElementsByTagName('BaseURL')[0];
        if (base && base.textContent) return base.textContent.trim();
      }
    } catch (e) { /* fall back to the full video */ }
    return null;
  }

  const lookup = (code) => items.get(code) || saved[code];

  async function transcribe(code) {
    const it = lookup(code);
    if (!it || busy.has(code)) return;
    busy.add(code);
    delete errors[code];
    render();
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'transcribe',
        videoUrl: it.videoUrl || null,
        audioUrl: it.dash ? audioFromDash(it.dash) : null,
      });
      if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'No reply from the extension. Reload the page.');
      transcripts[code] = reply.text;
      chrome.storage.local.set({ transcripts });
    } catch (error) {
      errors[code] = String((error && error.message) || error);
    }
    busy.delete(code);
    render();
  }

  // Bulk actions use the ticked posts, or the top of the list when none are ticked.
  function targets(fallbackCount) {
    const { list } = currentView();
    if (selected.size) return list.filter((it) => selected.has(it.code));
    return list.slice(0, fallbackCount);
  }

  async function transcribeMany() {
    if (state.batch) { state.batch = false; render(); return; }
    state.batch = true;
    const queue = targets(5).filter((it) => it.isVideo && !transcripts[it.code]);
    for (const it of queue) {
      if (!state.batch) break;
      await transcribe(it.code);
    }
    state.batch = false;
    render();
  }

  const safeName = (text) => String(text || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'post';

  function mediaFiles(it, prefix) {
    const folder = 'reel-scripts/' + safeName(account(it) || 'instagram') + '/';
    const base = folder + (prefix || '') + safeName(it.code);
    if (it.slides && it.slides.length) {
      return it.slides.map((slide, index) => ({ url: slide.url, filename: base + '-' + (index + 1) + (slide.video ? '.mp4' : '.jpg') }));
    }
    if (it.videoUrl) return [{ url: it.videoUrl, filename: base + '.mp4' }];
    if (it.imageUrl || it.thumb) return [{ url: it.imageUrl || it.thumb, filename: base + '.jpg' }];
    return [];
  }

  async function download(files) {
    if (!files.length) { state.note = 'Nothing to download yet. Open the post once so its file is seen.'; render(); return; }
    state.note = 'Starting ' + files.length + (files.length === 1 ? ' download…' : ' downloads…');
    render();
    let reply = null;
    try { reply = await chrome.runtime.sendMessage({ type: 'download', files }); } catch (e) { /* handled below */ }
    state.note = reply && reply.ok
      ? reply.started + ' of ' + files.length + ' saved to Downloads/reel-scripts'
      : 'Downloads did not start. Reload the extension and this page.';
    render();
  }

  function downloadMany() {
    const queue = targets(100);
    const pad = String(queue.length).length;
    download(queue.flatMap((it, index) => mediaFiles(it, String(index + 1).padStart(pad, '0') + '-')));
  }

  function toggleSaved(it) {
    if (saved[it.code]) delete saved[it.code];
    else {
      const copy = Object.assign({}, it, { savedAt: Math.floor(Date.now() / 1000) });
      delete copy.dash;
      saved[it.code] = copy;
    }
    chrome.storage.local.set({ saved });
    render();
  }

  async function autoScroll() {
    if (state.scrolling) { state.scrolling = false; render(); return; }
    state.scrolling = true;
    render();
    let idle = 0;
    let rounds = 0;
    const maxRounds = state.target === 0 ? 200 : 80;
    while (state.scrolling && idle < 4 && rounds < maxRounds) {
      const page = pageInfo();
      const here = [...items.values()].filter((it) =>
        page.kind === 'profile' ? account(it) === page.user : it.seenPath === location.pathname);
      if (state.target && here.length >= state.target) break;
      if (state.days && page.kind === 'profile') {
        const since = Date.now() / 1000 - state.days * DAY;
        if (here.filter((it) => !it.pinned && it.ts && it.ts < since).length >= 3) break;
      }
      const before = items.size;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise((resolve) => setTimeout(resolve, 1500 + Math.random() * 1200));
      idle = items.size > before ? 0 : idle + 1;
      rounds += 1;
    }
    state.scrolling = false;
    render();
  }

  function exportRows() {
    const { list, scores } = currentView();
    const chosen = selected.size ? list.filter((it) => selected.has(it.code)) : list;
    return chosen.map((it) => {
      const caption = it.caption || '';
      const outlier = scores.get(it.code);
      return {
        url: postUrl(it),
        account: account(it),
        posted: it.ts ? new Date(it.ts * 1000).toISOString().slice(0, 10) : '',
        views: it.views == null ? '' : it.views,
        likes: it.likes == null ? '' : it.likes,
        comments: it.comments == null ? '' : it.comments,
        outlier: outlier ? Math.round(outlier.score * 10) / 10 : '',
        seconds: it.duration ? Math.round(it.duration) : '',
        caption,
        hashtags: (caption.match(/#[\p{L}\p{N}_]+/gu) || []).join(' '),
        mentions: (caption.match(/@[A-Za-z0-9._]+/g) || []).join(' '),
        thumbnail: it.imageUrl || it.thumb || '',
        transcript: transcripts[it.code] || '',
      };
    });
  }

  function saveFile(text, type, extension) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    const page = pageInfo();
    link.download = 'reel-scripts-' + (state.scope === 'saved' ? 'saved' : page.user || page.code || 'export') + '.' + extension;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }

  function exportCsv() {
    const rows = exportRows();
    if (!rows.length) return;
    const cell = (value) => '"' + String(value).replace(/"/g, '""') + '"';
    const header = Object.keys(rows[0]);
    const lines = [header.map(cell).join(',')].concat(rows.map((row) => header.map((key) => cell(row[key])).join(',')));
    saveFile('﻿' + lines.join('\r\n'), 'text/csv', 'csv');
  }

  function exportJson() {
    const rows = exportRows();
    if (rows.length) saveFile(JSON.stringify(rows, null, 2), 'application/json', 'json');
  }

  // ---- panel --------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    .panel { position: fixed; top: 0; right: 0; width: 420px; max-width: 100vw; height: 100vh; z-index: 2147483647;
      display: flex; flex-direction: column; box-sizing: border-box; background: #fff; color: #1a1a1a;
      border-left: 1px solid #d9d9d9; box-shadow: -8px 0 24px rgba(0,0,0,.12);
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .head { padding: 12px 14px; border-bottom: 1px solid #e6e6e6; }
    .title { display: flex; align-items: center; justify-content: space-between; font-size: 15px; font-weight: 600; }
    .sub { color: #666; margin-top: 2px; }
    .note { color: #0a6b3d; margin-top: 6px; }
    .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 8px; }
    button, select, input { font: inherit; color: inherit; }
    button { background: #f2f2f2; border: 1px solid #d0d0d0; border-radius: 6px; padding: 4px 8px; cursor: pointer; }
    button:hover { background: #e8e8e8; }
    button:disabled { opacity: .5; cursor: default; }
    button.primary { background: #1a1a1a; border-color: #1a1a1a; color: #fff; }
    button.on { border-color: #1a1a1a; font-weight: 600; }
    button.plain { background: none; border: none; padding: 2px 6px; font-size: 18px; line-height: 1; }
    select, input[type=text], input[type=password] { background: #fff; border: 1px solid #d0d0d0; border-radius: 6px; padding: 4px 6px; }
    label { display: flex; align-items: center; gap: 5px; }
    .settings { padding: 12px 14px; border-bottom: 1px solid #e6e6e6; background: #fafafa; display: grid; gap: 8px; }
    .settings label { display: grid; gap: 3px; align-items: start; color: #555; }
    .settings input, .settings select { width: 100%; box-sizing: border-box; }
    .list { flex: 1; overflow-y: auto; padding: 4px 14px 20px; }
    .empty { color: #666; padding: 24px 0; }
    .item { padding: 12px 0; border-bottom: 1px solid #eee; }
    .top { display: flex; gap: 10px; align-items: flex-start; }
    .thumb { width: 54px; height: 72px; border-radius: 6px; object-fit: cover; background: #eee; flex: none; }
    .stats { font-weight: 600; }
    .badge { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 10px; background: #fff1c2; color: #6b4a00; font-weight: 600; }
    .meta { color: #666; }
    .caption { color: #333; margin-top: 3px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
    .transcript { margin-top: 8px; padding: 8px 10px; background: #f6f6f6; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow-y: auto; }
    .error { margin-top: 6px; color: #b3261e; overflow-wrap: anywhere; }
    video { display: block; width: 100%; max-height: 420px; margin-top: 8px; border-radius: 6px; background: #000; }
    a { color: inherit; }
    @media (prefers-color-scheme: dark) {
      .panel { background: #161616; color: #f0f0f0; border-left-color: #333; }
      .head, .item { border-color: #2c2c2c; }
      .sub, .meta, .empty, .settings label { color: #a0a0a0; }
      .note { color: #7bd8a5; }
      .caption { color: #d0d0d0; }
      button { background: #262626; border-color: #3a3a3a; }
      button:hover { background: #303030; }
      button.primary { background: #f0f0f0; border-color: #f0f0f0; color: #161616; }
      button.on { border-color: #f0f0f0; }
      select, input[type=text], input[type=password] { background: #1f1f1f; border-color: #3a3a3a; }
      .settings { background: #1c1c1c; border-color: #2c2c2c; }
      .transcript { background: #222; }
      .thumb { background: #2a2a2a; }
      .badge { background: #4a3a08; color: #ffd866; }
      .error { color: #ff8a80; }
    }
  `;

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const key in props) {
        if (key === 'class') node.className = props[key];
        else if (key === 'text') node.textContent = props[key];
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), props[key]);
        else if (props[key] !== false && props[key] !== null && props[key] !== undefined) node[key] = props[key];
      }
    }
    for (const child of children || []) if (child) node.append(child);
    return node;
  }

  function picker(title, current, options, onPick) {
    return el('select', { title, onchange: (e) => onPick(e.target.value) },
      options.map(([value, text]) => el('option', { value: String(value), text, selected: String(current) === String(value) })));
  }

  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const num = (value) => (typeof value === 'number' ? compact.format(value) : null);

  function buildPanel() {
    const host = document.createElement('div');
    host.id = 'reel-scripts-host';
    const shadow = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
    const panel = el('div', { class: 'panel' });
    shadow.append(panel);
    document.documentElement.append(host);
    return { host, panel, listScroll: 0 };
  }

  // New posts arriving should not interrupt a video that is playing.
  function queueRender() {
    if (!state.open || renderTimer || state.playing) return;
    renderTimer = setTimeout(() => { renderTimer = null; render(); }, 150);
  }

  function render() {
    if (!ui || !state.open) return;
    const active = ui.host.shadowRoot.activeElement;
    if (active && active.tagName === 'INPUT' && active.type !== 'checkbox') {
      // Do not wipe a field while it is being typed in.
      if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 600);
      return;
    }
    const oldList = ui.panel.querySelector('.list');
    if (oldList) ui.listScroll = oldList.scrollTop;

    const { list, scores, page } = currentView();
    const where = state.scope === 'saved' ? 'Saved posts'
      : state.scope === 'all' ? 'Everything seen in this tab'
      : page.kind === 'profile' ? '@' + page.user
      : page.kind === 'post' ? 'This post' : 'Posts seen on this page';
    const picked = list.filter((it) => selected.has(it.code)).length;

    const head = el('div', { class: 'head' }, [
      el('div', { class: 'title' }, [
        el('span', { text: 'Reel Scripts' }),
        el('span', null, [
          el('button', { class: 'plain', title: 'Settings', text: '⚙', onclick: () => { state.settings = !state.settings; render(); } }),
          el('button', { class: 'plain', title: 'Close', text: '×', onclick: toggle }),
        ]),
      ]),
      el('div', { class: 'sub', text: where + ' · ' + list.length + (list.length === 1 ? ' post' : ' posts') + (picked ? ' · ' + picked + ' ticked' : '') }),
      el('div', { class: 'row' }, [
        picker('Sort by', state.sort, [
          ['views', 'Most views'], ['likes', 'Most likes'], ['comments', 'Most comments'],
          ['outlier', 'Outlier score'], ['ts', 'Newest'], ['oldest', 'Oldest'],
        ], (value) => { state.sort = value; render(); }),
        picker('Show', state.scope, [['page', 'This page'], ['all', 'Everything seen'], ['saved', 'Saved']],
          (value) => { state.scope = value; render(); }),
        picker('Date range', state.days, [
          [0, 'All time'], [7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days'], [365, 'Last year'],
        ], (value) => { state.days = Number(value); render(); }),
      ]),
      el('div', { class: 'row' }, [
        el('label', null, [
          el('input', { type: 'checkbox', checked: state.videosOnly, onchange: (e) => { state.videosOnly = e.target.checked; render(); } }),
          el('span', { text: 'Videos only' }),
        ]),
        picker('How many posts to load', state.target, [
          [25, 'Load 25'], [50, 'Load 50'], [100, 'Load 100'], [200, 'Load 200'], [0, 'Load all'],
        ], (value) => { state.target = Number(value); }),
        el('button', { text: state.scrolling ? 'Stop loading' : 'Load posts', onclick: autoScroll }),
      ]),
      el('div', { class: 'row' }, [
        el('button', {
          class: 'primary', disabled: !list.length, onclick: transcribeMany,
          text: state.batch ? 'Stop' : picked ? 'Transcribe ' + picked + ' ticked' : 'Transcribe top 5',
        }),
        el('button', {
          disabled: !list.length, onclick: downloadMany,
          text: picked ? 'Download ' + picked + ' ticked' : 'Download top ' + Math.min(list.length, 100),
        }),
        el('button', { text: 'CSV', title: 'Export as CSV (opens in Excel and Google Sheets)', disabled: !list.length, onclick: exportCsv }),
        el('button', { text: 'JSON', title: 'Export as JSON', disabled: !list.length, onclick: exportJson }),
        picked ? el('button', { text: 'Untick all', onclick: () => { selected.clear(); render(); } }) : null,
      ]),
      state.note ? el('div', { class: 'note', text: state.note }) : null,
    ]);

    const body = el('div', { class: 'list' });
    if (!list.length) {
      const hint = state.scope === 'saved' ? 'No saved posts yet. Click "Save" on any post to keep it here.'
        : state.days ? 'No posts in this date range yet. Try "Load posts" or a wider range.'
        : page.kind === 'profile' && page.tab !== 'reels'
          ? 'Nothing captured yet. Open the Reels tab of this profile (view counts only show there), then reload the page.'
          : 'Nothing captured yet. Reload this page, then scroll a little.';
      body.append(el('div', { class: 'empty', text: hint }));
    }
    for (const it of list) body.append(renderItem(it, scores.get(it.code)));

    ui.panel.replaceChildren(...[head, state.settings ? renderSettings() : null, body].filter(Boolean));
    body.scrollTop = ui.listScroll;
  }

  function renderItem(it, outlier) {
    const stats = [
      num(it.views) && num(it.views) + ' views',
      num(it.likes) && num(it.likes) + ' likes',
      num(it.comments) && num(it.comments) + ' comments',
    ].filter(Boolean).join(' · ') || 'No counts seen yet';
    const meta = [
      it.owner ? '@' + it.owner : null,
      it.ts ? new Date(it.ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null,
      it.duration ? Math.round(it.duration) + 's' : null,
      it.pinned ? 'pinned' : null,
    ].filter(Boolean).join(' · ');
    const text = transcripts[it.code];
    const working = busy.has(it.code);
    const playing = state.playing === it.code;
    const bolts = outlier ? (outlier.score >= 10 ? 3 : outlier.score >= 5 ? 2 : outlier.score >= 2 ? 1 : 0) : 0;
    const badge = outlier ? el('span', {
      class: 'badge',
      text: (Math.round(outlier.score * 10) / 10) + '×' + ' ⚡'.repeat(bolts),
      title: num(it[outlier.metric]) + ' ' + outlier.metric + ' against a typical ' + num(Math.round(outlier.typical)),
    }) : null;

    let video = null;
    if (playing && it.videoUrl) {
      video = el('video', { src: it.videoUrl, controls: true, autoplay: true, playsInline: true });
      video.playbackRate = state.speed;
      video.addEventListener('loadedmetadata', () => { video.playbackRate = state.speed; });
    }

    const actions = el('div', { class: 'row' }, [
      el('a', { href: postUrl(it), target: '_blank', rel: 'noopener', text: 'Open' }),
      it.videoUrl ? el('button', {
        text: playing ? 'Close player' : 'Play',
        onclick: () => { state.playing = playing ? null : it.code; render(); },
      }) : null,
      playing ? picker('Playback speed', state.speed, [[0.25, '0.25×'], [0.5, '0.5×'], [1, '1×'], [1.5, '1.5×'], [2, '2×']],
        (value) => { state.speed = Number(value); if (video) video.playbackRate = state.speed; }) : null,
      it.isVideo ? el('button', {
        text: working ? 'Transcribing…' : text ? 'Redo transcript' : 'Transcript',
        disabled: working,
        onclick: () => transcribe(it.code),
      }) : null,
      text ? el('button', {
        text: 'Copy',
        onclick: (e) => { navigator.clipboard.writeText(text).then(() => { e.target.textContent = 'Copied'; }); },
      }) : null,
      el('button', { text: 'Download', onclick: () => download(mediaFiles(it, '')) }),
      it.imageUrl || it.thumb ? el('button', {
        text: 'Cover',
        title: 'Download the cover image',
        onclick: () => download([{ url: it.imageUrl || it.thumb, filename: 'reel-scripts/' + safeName(account(it) || 'instagram') + '/' + safeName(it.code) + '-cover.jpg' }]),
      }) : null,
      el('button', { class: saved[it.code] ? 'on' : '', text: saved[it.code] ? 'Saved' : 'Save', onclick: () => toggleSaved(it) }),
    ]);

    return el('div', { class: 'item' }, [
      el('div', { class: 'top' }, [
        el('input', {
          type: 'checkbox', title: 'Tick for bulk actions', checked: selected.has(it.code),
          onchange: (e) => { if (e.target.checked) selected.add(it.code); else selected.delete(it.code); render(); },
        }),
        it.thumb ? el('img', { class: 'thumb', src: it.thumb, loading: 'lazy', alt: '' }) : el('div', { class: 'thumb' }),
        el('div', null, [
          el('div', { class: 'stats' }, [el('span', { text: stats }), badge]),
          meta ? el('div', { class: 'meta', text: meta }) : null,
          it.caption ? el('div', { class: 'caption', text: it.caption }) : null,
        ]),
      ]),
      actions,
      video,
      errors[it.code] ? el('div', { class: 'error', text: errors[it.code] }) : null,
      text ? el('div', { class: 'transcript', text }) : null,
    ]);
  }

  function renderSettings() {
    const box = el('div', { class: 'settings' });
    chrome.storage.local.get(['provider', 'apiKey', 'model']).then((stored) => {
      const provider = el('select', null, [
        el('option', { value: 'groq', text: 'Groq (Whisper)', selected: stored.provider !== 'openai' }),
        el('option', { value: 'openai', text: 'OpenAI (Whisper)', selected: stored.provider === 'openai' }),
      ]);
      const key = el('input', { type: 'password', value: stored.apiKey || '', placeholder: 'Paste the API key', autocomplete: 'off' });
      const model = el('input', { type: 'text', value: stored.model || '', placeholder: 'Leave empty for the default' });
      const status = el('span', { class: 'meta' });
      box.append(
        el('label', null, [el('span', { text: 'Transcription service' }), provider]),
        el('label', null, [el('span', { text: 'API key (kept in this browser only)' }), key]),
        el('label', null, [el('span', { text: 'Model (optional)' }), model]),
        el('div', { class: 'row' }, [
          el('button', {
            class: 'primary',
            text: 'Save',
            onclick: () => {
              chrome.storage.local
                .set({ provider: provider.value, apiKey: key.value.trim(), model: model.value.trim() })
                .then(() => { status.textContent = 'Saved'; });
            },
          }),
          status,
        ])
      );
    });
    return box;
  }

  function toggle() {
    state.open = !state.open;
    if (state.open && !ui) ui = buildPanel();
    if (ui) ui.host.style.display = state.open ? '' : 'none';
    if (!state.open) state.playing = null;
    if (state.open) {
      window.postMessage({ source: TAG, type: 'replay' }, location.origin);
      render();
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'toggle') toggle();
  });

  // Instagram changes pages without reloading, so watch the address.
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    state.scrolling = false;
    state.note = '';
    queueRender();
  }, 800);
})();
