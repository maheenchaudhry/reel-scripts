// Runs in the page's own world. It only listens: it reads the responses Instagram
// already loads while you browse and passes post details to the panel. It makes
// no requests of its own.
(() => {
  if (window.__reelScripts) return;
  window.__reelScripts = true;

  const TAG = 'reel-scripts';
  const CODE = /^[A-Za-z0-9_-]{5,40}$/;
  const store = new Map();

  const pick = (...values) => {
    for (const v of values) if (v !== undefined && v !== null) return v;
    return null;
  };

  function norm(o) {
    const code = pick(o.code, o.shortcode);
    if (typeof code !== 'string' || !CODE.test(code)) return null;
    const looksLikePost =
      'like_count' in o || 'play_count' in o || 'video_versions' in o ||
      'image_versions2' in o || 'taken_at' in o || 'taken_at_timestamp' in o ||
      'edge_media_preview_like' in o || 'video_view_count' in o || 'display_url' in o;
    if (!looksLikePost) return null;

    const candidates = o.image_versions2 && o.image_versions2.candidates;
    const versions = Array.isArray(o.video_versions) ? o.video_versions : null;
    const captionEdges = o.edge_media_to_caption && o.edge_media_to_caption.edges;
    const pinnedLists = [o.clips_tab_pinned_user_ids, o.timeline_pinned_user_ids];
    const slides = Array.isArray(o.carousel_media)
      ? o.carousel_media.map((child) => {
          const video = child && Array.isArray(child.video_versions) && child.video_versions[0];
          const image = child && child.image_versions2 && child.image_versions2.candidates &&
            child.image_versions2.candidates[0];
          if (video && video.url) return { url: video.url, video: true };
          if (image && image.url) return { url: image.url, video: false };
          return null;
        }).filter(Boolean)
      : null;

    return {
      code,
      owner: pick(o.user && o.user.username, o.owner && o.owner.username),
      views: pick(o.play_count, o.ig_play_count, o.view_count, o.video_play_count, o.video_view_count),
      likes: pick(
        o.like_count,
        o.edge_media_preview_like && o.edge_media_preview_like.count,
        o.edge_liked_by && o.edge_liked_by.count
      ),
      comments: pick(
        o.comment_count,
        o.edge_media_to_comment && o.edge_media_to_comment.count,
        o.edge_media_to_parent_comment && o.edge_media_to_parent_comment.count
      ),
      caption: pick(
        o.caption && typeof o.caption === 'object' ? o.caption.text : null,
        captionEdges && captionEdges[0] && captionEdges[0].node && captionEdges[0].node.text
      ),
      ts: pick(o.taken_at, o.taken_at_timestamp),
      duration: pick(o.video_duration),
      isVideo:
        o.media_type === 2 || o.is_video === true || o.product_type === 'clips' ||
        (versions && versions.length > 0) || typeof o.video_url === 'string' ? true : null,
      isReel: o.product_type === 'clips' ? true : null,
      videoUrl: pick(versions && versions[0] && versions[0].url, o.video_url),
      dash: pick(o.video_dash_manifest, o.dash_info && o.dash_info.video_dash_manifest),
      imageUrl: pick(candidates && candidates.length ? candidates[0].url : null, o.display_url),
      slides: slides && slides.length ? slides : null,
      pinned: pinnedLists.some((list) => Array.isArray(list) && list.length > 0) ? true : null,
      thumb: pick(
        candidates && candidates.length ? candidates[candidates.length - 1].url : null,
        o.thumbnail_src,
        o.display_url
      ),
    };
  }

  function walk(node, out, depth) {
    if (!node || typeof node !== 'object' || depth > 60) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, out, depth + 1);
      return;
    }
    const item = norm(node);
    if (item) out.push(item);
    for (const key in node) {
      const value = node[key];
      if (value && typeof value === 'object') walk(value, out, depth + 1);
    }
  }

  function ingestObject(obj) {
    const found = [];
    walk(obj, found, 0);
    if (!found.length) return;
    const changed = new Map();
    for (const item of found) {
      const merged = store.get(item.code) || { code: item.code };
      for (const key in item) {
        if (item[key] !== null && item[key] !== undefined) merged[key] = item[key];
      }
      store.set(item.code, merged);
      changed.set(item.code, merged);
    }
    post([...changed.values()]);
  }

  function ingestText(text) {
    if (typeof text !== 'string' || text.length < 20) return;
    if (text.indexOf('"code"') === -1 && text.indexOf('"shortcode"') === -1) return;
    if (text.startsWith('for (;;);')) text = text.slice(9);
    try {
      ingestObject(JSON.parse(text));
    } catch (e) {
      // Some responses are several JSON documents, one per line.
      for (const line of text.split('\n')) {
        if (line.length < 20) continue;
        try { ingestObject(JSON.parse(line)); } catch (e2) { /* not JSON */ }
      }
    }
  }

  function post(items) {
    window.postMessage({ source: TAG, type: 'items', items }, location.origin);
  }

  const interesting = (url) => /graphql|\/api\/v1\//.test(url || '');

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        if (interesting(url)) response.clone().text().then(ingestText).catch(() => {});
      } catch (e) { /* never break the page */ }
      return response;
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    const proto = XMLHttpRequest.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    proto.open = function (method, url) {
      this.__rsUrl = String(url);
      return originalOpen.apply(this, arguments);
    };
    proto.send = function () {
      this.addEventListener('load', () => {
        try {
          if (!interesting(this.__rsUrl)) return;
          if (this.responseType === '' || this.responseType === 'text') ingestText(this.responseText);
          else if (this.responseType === 'json') ingestObject(this.response);
        } catch (e) { /* never break the page */ }
      });
      return originalSend.apply(this, arguments);
    };
  }

  // The first posts of a page arrive inside the HTML, not over the network.
  function scanEmbedded() {
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      ingestText(script.textContent);
    }
  }
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scanEmbedded);
    else scanEmbedded();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.source === TAG && event.data.type === 'replay' && store.size) post([...store.values()]);
  });
})();
