/* ============================================================================
   Listener analytics (privacy-first, consent-gated).

   Nothing is sent until the visitor presses "Accept" on the banner. "Not now"
   only declines for the current tab, so the banner comes back next visit.

   What is collected, and only that:
     - a random visitor code (never a device id, never an IP)
     - a session id that lives in sessionStorage, so reloading the page
       continues the same session instead of opening a duplicate
     - for signed-in members only: name, e-mail and avatar, so the Studio can
       tell accounts apart. Guests are never identified beyond their random
       code.
     - what was played, how long media actually advanced, what was searched.

   Listening time is measured from the media element's own clock, so buffering,
   background pauses and seeking never inflate it.
   ========================================================================== */

(function () {
  'use strict';
  if (window.__tamilaiListeners) return;
  window.__tamilaiListeners = true;

  var ENDPOINT = '/api/listeners/event';
  var K_CONSENT = 'tamilai_analytics_consent';
  var K_VISITOR = 'tamilai_vid';
  var K_SESSION = 'tamilai_sid';
  var K_CONSENT_SESSION = 'tamilai_analytics_consent_tab';

  var FLUSH_MS = 10000;
  var HEARTBEAT_MS = 15000;
  var MAX_QUEUE = 60;
  var MAX_SEEN = 500;

  var queue = [];
  var seen = Object.create(null);
  var seenOrder = [];
  var flushTimer = null;
  var heartbeatTimer = null;
  var sampleTimer = null;
  var started = false;
  var lastIdentityKey = '';
var lastIdentity = null;
  var currentPlay = null;
  var recentPlay = null;
  var searchTimer = null;
  var searchValue = '';
  var ending = false;

  function lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function lsSet(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
  function ssGet(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
  function ssSet(key, value) { try { sessionStorage.setItem(key, value); } catch (e) {} }

  function uuid() {
    try {
      if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      if (window.crypto && crypto.getRandomValues) {
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        var hex = [];
        for (var i = 0; i < 16; i++) hex.push((bytes[i] + 0x100).toString(16).slice(1));
        return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' + hex.slice(6, 8).join('') +
          '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('');
      }
    } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  /* ------------------------------------------------------------- consent -- */

  function consent() {
    if (lsGet(K_CONSENT) === 'granted') return 'granted';
    if (lsGet(K_CONSENT) === 'denied') return 'denied';
    if (ssGet(K_CONSENT_SESSION) === 'denied') return 'denied';
    return null;
  }

  function consentBanner() {
    if (consent() !== null) return;
    if (document.getElementById('ta-consent')) return;
    if (!document.body) return;
    var box = document.createElement('div');
    box.id = 'ta-consent';
    box.className = 'ta-consent';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', 'Privacy choices');
    box.innerHTML =
      '<div class="ta-consent-inner">' +
      '<p class="ta-consent-text"><strong>Listening insights</strong> — we count which songs and stations are played, ' +
      'how long people actually listen and what gets searched, so we know what to publish next. ' +
      'Guests are only ever identified by a random code; we never collect passwords, card details or IP addresses, ' +
      'and only the studio owner can see the report.</p>' +
      '<div class="ta-consent-actions">' +
      '<button type="button" class="ta-btn ta-btn-primary" data-consent="granted">Accept</button>' +
      '<button type="button" class="ta-btn" data-consent="denied">Not now</button>' +
      '</div></div>';
    document.body.appendChild(box);
    box.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('[data-consent]') : null;
      if (!button) return;
      var choice = button.getAttribute('data-consent');
      if (choice === 'granted') {
        lsSet(K_CONSENT, 'granted');
        try { sessionStorage.removeItem(K_CONSENT_SESSION); } catch (e) {}
      } else {
        ssSet(K_CONSENT_SESSION, 'denied');
      }
      box.parentNode.removeChild(box);
      if (consent() === 'granted') start();
      else stop();
    });
  }

  /* ------------------------------------------------------------ identity -- */

  function identity() {
    var guest = false;
    var user = null;
    try {
      if (window.Auth) {
        if (typeof Auth.isGuest === 'function') guest = !!Auth.isGuest();
        if (typeof Auth.currentUser === 'function') user = Auth.currentUser();
      }
    } catch (e) {}
    if (!guest && user && user.email) {
      return {
        kind: 'member',
        uid: String(user.uid || user.email),
        name: String(user.name || user.displayName || ''),
        email: String(user.email || ''),
        avatar: String(user.photoURL || user.avatar || '')
      };
    }
    return { kind: 'guest', uid: null, name: '', email: '', avatar: '' };
  }

  function identityKey(idn) { return idn.kind + '|' + (idn.uid || ''); }

  function visitorId() {
    /* Guest identity is per browser session (sessionStorage), NOT a shared
       localStorage value: when a visitor signs out, the next guest in this
       tab must get a brand-new code and never inherit the previous
       identity's activity. A fresh tab/device naturally gets its own. */
    var value = ssGet(K_VISITOR);
    if (!value) {
      value = 'g_' + uuid().replace(/-/g, '').slice(0, 20);
      ssSet(K_VISITOR, value);
    }
    return value;
  }

  function rotateGuestIdentity() {
    try { sessionStorage.removeItem(K_VISITOR); } catch (e) {}
    try { sessionStorage.removeItem(K_SESSION); } catch (e) {}
  }

  function sessionId() {
    var value = ssGet(K_SESSION);
    if (!value) {
      value = 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      ssSet(K_SESSION, value);
    }
    return value;
  }

  function pageName() {
    var path = location.pathname || '/';
    if (path === '/' || path === '/index.html') return 'home';
    return path.replace(/^\/+/, '').replace(/\.html?$/, '') || 'home';
  }

  function deviceKind() {
    try {
      if (window.matchMedia && matchMedia('(max-width: 760px)').matches) return 'mobile';
    } catch (e) {}
    return 'desktop';
  }

  /* -------------------------------------------------------------- queueing - */

  function rememberId(eid) {
    seen[eid] = 1;
    seenOrder.push(eid);
    while (seenOrder.length > MAX_SEEN) delete seen[seenOrder.shift()];
  }

  function push(type, extra, identityOverride) {
    if (consent() !== 'granted') return null;
    var eid = uuid();
    if (seen[eid]) return null;
    rememberId(eid);
    var idn = identityOverride || identity();
    var event = {
      eid: eid,
      ts: Date.now(),
      sid: sessionId(),
      vid: visitorId(),
      kind: idn.kind,
      uid: idn.uid,
      name: idn.name,
      email: idn.email,
      avatar: idn.avatar,
      page: pageName(),
      type: type
    };
    if (extra) for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) event[key] = extra[key];
    queue.push(event);
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    scheduleFlush();
    return event;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () { flushTimer = null; flush(false); }, FLUSH_MS);
  }

  function flush(useBeacon) {
    if (!queue.length) return Promise.resolve(true);
    if (consent() !== 'granted') { queue.length = 0; return Promise.resolve(true); }
    var batch = queue.splice(0, queue.length);
    var body = JSON.stringify({ events: batch });
    if (useBeacon && navigator.sendBeacon) {
      try {
        if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }))) return Promise.resolve(true);
      } catch (e) {}
    }
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
      keepalive: true,
      credentials: 'same-origin'
    }).then(function (response) {
      if (!response.ok) throw new Error('bad status');
      return response.json();
    }).then(function () {
      return true;
    }).catch(function () {
      /* The server de-duplicates by event id, so putting the batch back is
         safe: a retry after a dropped connection can never double-count. */
      if (batch.length + queue.length > MAX_QUEUE * 2) queue.splice(0, queue.length);
      for (var i = batch.length - 1; i >= 0; i--) queue.unshift(batch[i]);
      scheduleFlush();
      return false;
    });
  }

  /* ------------------------------------------------------------- playback - */

  function audioEl() { return document.getElementById('audio'); }

  function sample(force) {
    var element = audioEl();
    if (!element || !currentPlay) return;
    var now = Date.now();
    var wall = now - (currentPlay.lastTick || now);
    currentPlay.lastTick = now;
    if (wall <= 0) return;
    if (!force && (element.paused || element.ended)) return;
    if (force && (element.paused || element.ended) && !Number.isFinite(element.currentTime)) return;

    var counted = 0;
    var mediaTime = element.currentTime;
    if (Number.isFinite(mediaTime) && mediaTime >= 0) {
      var previous = currentPlay.lastTime;
      currentPlay.lastTime = mediaTime;
      if (previous === null || previous === undefined) previous = mediaTime;
      var delta = mediaTime - previous;
      /* The media clock is the truth. A stall or a seek backwards leaves it
         where it was (delta <= 0, nothing counted) and a healthy clock simply
         advances - which is why this must not be rejected for arriving later
         than the 5 s timer. A seek forward can never invent more time than
         the wall clock actually allowed. */
      if (delta > 0) counted = Math.round(Math.min(delta, wall / 1000 + 0.5) * 1000);
    } else if (wall <= 120000) {
      /* Live radio with no usable media clock: while the element is still
         playing, the gap since the last tick is the time actually listened. */
      counted = Math.round(wall);
    }
    if (!counted) return;
    currentPlay.listenedMs += counted;
    push('play_progress', { contentId: currentPlay.id, deltaMs: counted });
  }

  function beginPlay(detail) {
    if (!detail || !detail.id) return;
    var now = Date.now();
    if (currentPlay && currentPlay.id === detail.id) return;
    endPlay('switch');
    /* Resuming the same track within a minute is the same play, not a new
       one - otherwise every pause/resume would inflate the play count. */
    if (recentPlay && recentPlay.id === String(detail.id) && now - recentPlay.at < 60000) {
      var resumeElement = audioEl();
      currentPlay = {
        id: String(detail.id),
        title: String(detail.title || ''),
        mediaType: String(detail.mediaType || ''),
        artist: String(detail.artist || ''),
        startedAt: recentPlay.at,
        lastTick: now,
        lastTime: resumeElement && Number.isFinite(resumeElement.currentTime) ? resumeElement.currentTime : null,
        listenedMs: 0
      };
      return;
    }
    var element = audioEl();
    currentPlay = {
      id: String(detail.id),
      title: String(detail.title || ''),
      mediaType: String(detail.mediaType || ''),
      artist: String(detail.artist || ''),
      startedAt: now,
      lastTick: now,
      lastTime: element && Number.isFinite(element.currentTime) ? element.currentTime : null,
      listenedMs: 0
    };
    push('play_start', {
      contentId: currentPlay.id,
      title: currentPlay.title,
      mediaType: currentPlay.mediaType
    });
  }

  function endPlay(reason) {
    if (!currentPlay) return;
    sample(true);
    var finished = currentPlay;
    currentPlay = null;
    recentPlay = { id: finished.id, at: Date.now() };
    push('play_end', {
      contentId: finished.id,
      title: finished.title,
      mediaType: finished.mediaType,
      deltaMs: 0,
      reason: String(reason || '')
    });
  }

  function heartbeat() {
    if (consent() !== 'granted') return;
    var idn = identity();
    var key = identityKey(idn);
    if (lastIdentityKey && key !== lastIdentityKey) {
      /* Identity changed in this tab (sign-in or sign-out). Report it on the
         OLD session, flush that queue immediately, then rotate to a fresh
         session id (and a fresh guest code after sign-out) so the next
         identity starts with a clean, isolated session — activity can never
         carry over or be credited to the wrong account. */
      var prevIdn = lastIdentity;
      if (idn.kind === 'member') {
        push('login', {}, prevIdn && prevIdn.kind === 'member' ? prevIdn : idn);
      } else if (prevIdn && prevIdn.kind === 'member') {
        push('logout', {}, prevIdn);
      }
      flush(false);
      if (idn.kind === 'member') {
        // New account in this tab: fresh session for the new identity.
        try { sessionStorage.removeItem(K_SESSION); } catch (e) {}
      } else {
        // Signed out: brand-new guest session + guest code.
        rotateGuestIdentity();
      }
      /* The login event was queued under the previous sid; re-stamp identity
         for subsequent events and open the new session explicitly. */
      lastIdentity = idn;
      lastIdentityKey = key;
      push('session_start', {
        referrer: String(document.referrer || '').slice(0, 300),
        device: deviceKind()
      });
    }
    lastIdentity = idn;
    lastIdentityKey = key;
    push('presence', {
      page: pageName(),
      contentId: currentPlay ? currentPlay.id : '',
      title: currentPlay ? currentPlay.title : '',
      mediaType: currentPlay ? currentPlay.mediaType : ''
    });
    flush(false);
  }

  /* --------------------------------------------------------------- search - */

  function bindSearch(element) {
    if (!element || element.__taSearchBound) return;
    element.__taSearchBound = true;
    element.addEventListener('input', function (event) {
      clearTimeout(searchTimer);
      var value = String(event.target.value || '').trim();
      searchTimer = setTimeout(function () {
        if (value === searchValue) return;
        if (value.length < 2) { searchValue = value; return; }
        searchValue = value;
        var results = document.querySelectorAll('.station-card').length;
        push('search', { query: value, results: results });
      }, 900);
    });
  }

  /* --------------------------------------------------------------- start --- */

  function start() {
    if (started) return;
    if (consent() !== 'granted') return;
    started = true;

    var idn = identity();
    lastIdentity = idn;
    lastIdentityKey = identityKey(idn);

    push('session_start', {
      referrer: String(document.referrer || '').slice(0, 300),
      device: deviceKind()
    });

    bindSearch(document.getElementById('search'));
    bindSearch(document.getElementById('sheet-search'));

    sampleTimer = setInterval(function () { sample(false); }, 5000);
    heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);

    heartbeat();
  }

  function stop() {
    if (!started) return;
    started = false;
    clearInterval(sampleTimer); sampleTimer = null;
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    clearTimeout(flushTimer); flushTimer = null;
    clearTimeout(searchTimer); searchTimer = null;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('beforeunload', onPageHide);
    endPlay('stop');
    queue.length = 0;
  }

  function onVisibility() {
    if (document.hidden) {
      sample(true);
      flush(true);
    } else if (consent() === 'granted') {
      start();
    }
  }

  function onPageHide() {
    if (ending) return;
    ending = true;
    endPlay('leave');
    push('session_end', { durationMs: 0 });
    flush(true);
  }

  /* ---------------------------------------------- site.js playback bridge -- */

  document.addEventListener('tamilai-playback', function (event) {
    var detail = event && event.detail;
    if (!detail) return;
    window.__tamilaiCurrentPlay = detail;
    if (consent() !== 'granted') return;
    if (!started) start();
    if (detail.type === 'playing') beginPlay(detail);
    else if (detail.type === 'pause' || detail.type === 'ended') endPlay(detail.type);
  });

  /* Public surface, used by the Studio tests and the settings sheet. */
  window.TamilaiListeners = {
    consent: consent,
    visitorId: visitorId,
    sessionId: sessionId,
    flush: function () { return flush(false); },
    start: start,
    stop: stop,
    queueLength: function () { return queue.length; },
    currentPlay: function () { return currentPlay; }
  };

  function boot() {
    consentBanner();
    /* A visitor who already accepted has no banner to click, so tracking has
       to start on its own - otherwise every revisit after the first would be
       completely silent. */
    if (consent() === 'granted') start();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
