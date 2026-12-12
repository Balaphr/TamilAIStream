/* ============================================
   TamilAI.Stream Analytics Tracker
   Centralized event tracking for all user interactions
   ============================================ */
const AnalyticsTracker = (() => {
    let _events = [];
    let _sessionId = null;
    let _userId = null;
    let _flushTimer = null;
    let _pageLoadTime = Date.now();
    let _lastPage = null;
    let _sectionTimers = {};
    const FLUSH_INTERVAL = 300000;  // 5 minutes (reduced from 60s to save data)
    const MAX_QUEUE = 30;          // Reduced from 50 to limit memory usage
    const API_BASE = '/api/analytics';

    function _getDevice() {
        const w = window.innerWidth;
        if (w <= 480) return 'mobile';
        if (w <= 768) return 'tablet';
        return 'desktop';
    }

    function _getPlatform() {
        if (navigator.standalone || window.matchMedia('(display-mode: standalone)').matches) return 'pwa';
        return 'web';
    }

    /* Strict isolation: the event uid is resolved FRESH from the validated
       Auth session on every event — never cached across sign-in/sign-out.
       A guest therefore always sends uid:null, and a member's events can
       never carry over to the next visitor in the same browser. */
    function _resolveUserId() {
        try {
            if (window.Auth && typeof Auth.isAuthenticated === 'function' && Auth.isAuthenticated()
                && !(typeof Auth.isGuest === 'function' && Auth.isGuest())) {
                const user = Auth.currentUser();
                if (user && user.email) return String(user.uid || user.email);
            }
        } catch (e) {}
        return null;
    }

    function _initSession() {
        let sid = sessionStorage.getItem('tamilai_session');
        if (!sid) {
            sid = 's_' + Date.now() + '_' + Math.random().toString(36).substr(2, 8);
            sessionStorage.setItem('tamilai_session', sid);
        }
        _sessionId = sid;
        _userId = _resolveUserId();
    }

    function _rotateSessionIfIdentityChanged() {
        const uid = _resolveUserId();
        if (uid !== _userId) {
            _userId = uid;
            try { sessionStorage.removeItem('tamilai_session'); } catch (e) {}
            _sessionId = 's_' + Date.now() + '_' + Math.random().toString(36).substr(2, 8);
            try { sessionStorage.setItem('tamilai_session', _sessionId); } catch (e) {}
            /* Drop anything queued under the previous identity so it can
               never be flushed with the new identity attached. */
            _events.length = 0;
        }
        return _userId;
    }

    function _buildPayload(eventType, data) {
        return {
            event: eventType,
            ts: Date.now(),
            sid: _sessionId,
            uid: _rotateSessionIfIdentityChanged(),
            device: _getDevice(),
            platform: _getPlatform(),
            page: window.location.pathname,
            ...data
        };
    }

    function _enqueue(payload) {
        _events.push(payload);
        if (_events.length >= MAX_QUEUE) _flush();
    }

    async function _flush() {
        if (_events.length === 0) return;
        const batch = _events.splice(0, _events.length);
        try {
            await fetch(API_BASE + '/event', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ events: batch })
            });
        } catch (e) {
            // Re-queue on failure (up to a limit)
            if (_events.length < 200) _events = batch.concat(_events);
        }
    }

    function _startAutoFlush() {
        if (_flushTimer) return;
        _flushTimer = setInterval(() => { if (!document.hidden) _flush(); }, FLUSH_INTERVAL);
        window.addEventListener('beforeunload', () => _flush());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') _flush();
        });
    }

    // Public API
    function init() {
        _initSession();
        _startAutoFlush();
        track('session_start', { referrer: document.referrer });
    }

    function setUserId(uid) {
        /* Legacy hook (Builder login). Rotate to a fresh session and drop any
           queued events so nothing from the previous identity can be sent
           under this uid. Auth-based resolution still wins per event. */
        _userId = uid ? String(uid) : null;
        _events.length = 0;
        try { sessionStorage.removeItem('tamilai_session'); } catch (e) {}
        _sessionId = 's_' + Date.now() + '_' + Math.random().toString(36).substr(2, 8);
        try { sessionStorage.setItem('tamilai_session', _sessionId); } catch (e) {}
    }

    function track(eventType, data = {}) {
        _enqueue(_buildPayload(eventType, data));
    }

    function trackPageView(page) {
        if (_lastPage === page) return;
        const prev = _lastPage;
        _lastPage = page;
        track('page_view', { page, prev });
    }

    function trackSectionView(section) {
        const now = Date.now();
        if (_sectionTimers[section]) {
            const spent = now - _sectionTimers[section];
            track('section_time', { section, duration: spent });
        }
        _sectionTimers[section] = now;
        track('section_view', { section });
    }

    function trackSongPlay(song) {
        track('song_play', {
            contentId: song.id || song.title,
            title: song.title,
            artist: song.artist || '',
            movie: song.movie || ''
        });
    }

    function trackSongEvent(eventType, song, extra = {}) {
        track(eventType, {
            contentId: song?.id || song?.title || '',
            title: song?.title || '',
            ...extra
        });
    }

    function trackFMPlay(station) {
        track('fm_play', {
            contentId: station?.id || station?.name || '',
            name: station?.name || ''
        });
    }

    function trackSearch(query, resultCount) {
        track('search', { query, resultCount });
    }

    function trackContent(type, action, data = {}) {
        track(type + '_' + action, data);
    }

    function flush() { _flush(); }

    return {
        init, setUserId, track, trackPageView, trackSectionView,
        trackSongPlay, trackSongEvent, trackFMPlay, trackSearch,
        trackContent, flush
    };
})();

if (typeof window !== 'undefined') window.AnalyticsTracker = AnalyticsTracker;
