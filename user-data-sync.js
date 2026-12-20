'use strict';

/* ============================================
   user-data-sync.js — Server-side user data sync
   ─────────────────────────────────────────────
   Every account's personal data lives under a
   user-scoped localStorage key and is mirrored to
   the Cloudflare Worker under a verified session
   token. Guests (and anonymous visitors) never
   talk to the server and get a fresh, isolated
   scope per browser tab / app session.
   ============================================ */

window.UserDataSync = (function () {
    const SYNC_DEBOUNCE_MS = 2000;
    const API_BASE = '';
    const SESSION_TOKEN_KEY = 'tamilAIStream_session_token';
    const USER_KEY = 'tamilAIStream_user';
    const LOGGED_IN_KEY = 'tamilAIStream_loggedIn';
    let _currentUserId = null;
    let _userSignature = null;
    let _syncTimer = null;
    let _periodicInterval = null;
    let _loadedFromServer = false;

    // ─── Keys that are user-personal and MUST be scoped ───
    const USER_SCOPED_KEYS = {
        likedSongs: 'ytm_likedSongs',
        favorites: 'tamilAIStream_favorites',
        playlists: 'ytm_playlists',
        queue: 'ytm_queue',
        settings: 'ytm_settings',
        aiPreferences: 'tamilAI_preferences',
        aiArtistPrefs: 'tamilAI_artistPrefs',
        aiMoviePrefs: 'tamilAI_moviePrefs',
        aiFavorites: 'tamilAI_favorites',
        aiThemeLight: 'ai_theme_light',
        notifications: 'tamilAIStream_notifications',
        darkMode: 'tamilAIStream_darkMode',
        language: 'tamilAIStream_language',
        playerState: 'tamilAIStream_player_state',
        playerSelection: 'tamilAIStream_player_selection',
        currentPlaylist: 'tamilAIStream_currentPlaylist',
        playerEngineState: 'player_engine_state',
    };

    // ─── Legacy keys that other modules read from (shared → must be isolated) ───
    const LEGACY_SHARED_KEYS = [
        'ytm_history',
        'ytm_likedSongs',
        'tamilAIStream_favorites',
        'ytm_playlists',
        'ytm_queue',
        'tamilAI_queue',
        'ytm_settings',
        'tamilAI_preferences',
        'tamilAI_artistPrefs',
        'tamilAI_moviePrefs',
        'tamilAI_favorites',
        'ai_theme_light',
        'tamilAIStream_notifications',
        'tamilAIStream_darkMode',
        'tamilAIStream_language',
        'tamilAIStream_player_state',
        'tamilAIStream_player_selection',
        'tamilAIStream_currentPlaylist',
        'player_engine_state',
        'tamilAIStream_recent',
    ];

    // ─── Un-scoped keys written directly by page scripts ───
    const LEGACY_PAGE_KEYS = [
        'lh_playback_history',
        'tamilai-favorites',
        'tamilai-nowplaying',
        'tamilai-view',
        'tamilai-volume',
        'tamilai-datasaver',
        'tamilai-reduce-motion',
        'tamilai-autoplay',
    ];

    const LEGACY_BASE_KEYS = (function () {
        const seen = Object.create(null);
        const list = [];
        [
            ...Object.values(USER_SCOPED_KEYS),
            ...LEGACY_SHARED_KEYS,
            ...LEGACY_PAGE_KEYS,
        ].forEach((key) => {
            if (!seen[key]) {
                seen[key] = true;
                list.push(key);
            }
        });
        return list;
    })();

    function _safeId(value) {
        return String(value).replace(/[^a-zA-Z0-9._@-]/g, '_');
    }

    function _hasSession() {
        try {
            return localStorage.getItem(LOGGED_IN_KEY) === 'true' && !!localStorage.getItem(USER_KEY);
        } catch (e) {
            return false;
        }
    }

    /**
     * Resolve the identity that owns local data *right now*.
     * Accounts use their uid/email; everyone else (guests and anonymous
     * visitors) gets the tab-scoped guest session id so no two visitors
     * ever share a scope.
     */
    function _computeUserId() {
        try {
            if (typeof Auth !== 'undefined' && Auth.currentUser) {
                const user = Auth.currentUser();
                if (user) {
                    if (user.isGuest) {
                        const guestId = (typeof Auth.getGuestSessionId === 'function') ? Auth.getGuestSessionId() : null;
                        return guestId ? 'guest_' + _safeId(guestId) : null;
                    }
                    return user.uid || user.email || null;
                }
            }
        } catch (e) { /* Auth missing — fall through */ }
        try {
            if (typeof Auth !== 'undefined' && typeof Auth.getGuestSessionId === 'function') {
                const guestId = Auth.getGuestSessionId();
                if (guestId) return 'guest_' + _safeId(guestId);
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    function _signature() {
        let raw = null;
        let guest = null;
        try { raw = localStorage.getItem(USER_KEY); } catch (e) { /* ignore */ }
        try { guest = sessionStorage.getItem('tamilAIStream_guest_session_id'); } catch (e) { /* ignore */ }
        return (raw || '') + '|' + (guest || '');
    }

    function _getUserId() {
        const signature = _signature();
        if (_currentUserId !== null && signature === _userSignature) return _currentUserId;
        _userSignature = signature;
        _currentUserId = _computeUserId();
        return _currentUserId;
    }

    /** Forget every cached identity / sync state. Called on login & logout. */
    function reset() {
        if (_syncTimer) {
            clearTimeout(_syncTimer);
            _syncTimer = null;
        }
        _stopPeriodicSync();
        _currentUserId = null;
        _userSignature = null;
        _loadedFromServer = false;
    }

    /**
     * Get a user-scoped localStorage key.
     * Accounts use their uid/email; guests and anonymous visitors use the
     * tab-scoped guest session id.
     */
    function scopedKey(baseKey) {
        const userId = _getUserId();
        if (!userId) return baseKey + '_guest_unknown';
        return baseKey + '_' + _safeId(userId);
    }

    function _serverToken() {
        try { return localStorage.getItem(SESSION_TOKEN_KEY); } catch (e) { return null; }
    }

    /**
     * Only accounts that hold a server-issued session token may sync.
     * Guests never receive one, so guest data stays on the device.
     */
    function _canUseServer() {
        return !!_serverToken() && !!_getUserId();
    }

    /**
     * Ensure the global (un-scoped) key used by legacy code points to
     * the current user's data. Copies from the scoped key to the global key
     * so existing readers (YTMusic, profile page, etc.) see the right data.
     */
    function _syncGlobalKey(baseKey) {
        const userId = _getUserId();
        try {
            const scoped = localStorage.getItem(scopedKey(baseKey));
            if (userId && scoped !== null) {
                localStorage.setItem(baseKey, scoped);
            } else {
                localStorage.removeItem(baseKey);
            }
        } catch (e) { /* ignore */ }
    }

    /**
     * Read user data from localStorage (all scoped keys).
     */
    function _readLocalData() {
        const data = {};
        for (const [field, baseKey] of Object.entries(USER_SCOPED_KEYS)) {
            const key = scopedKey(baseKey);
            try {
                const raw = localStorage.getItem(key);
                data[field] = raw ? JSON.parse(raw) : null;
            } catch (e) {
                data[field] = null;
            }
        }
        // Also read listening history from its own scoped key
        try {
            const lhKey = 'lh_playback_history_' + _safeId(_getUserId() || 'guest');
            const raw = localStorage.getItem(lhKey);
            data.listeningHistory = raw ? JSON.parse(raw) : null;
        } catch (e) {
            data.listeningHistory = null;
        }
        return data;
    }

    /**
     * Write user data to localStorage (scoped keys) and sync global keys.
     */
    function _writeLocalData(data) {
        for (const [field, baseKey] of Object.entries(USER_SCOPED_KEYS)) {
            const key = scopedKey(baseKey);
            if (data[field] !== undefined && data[field] !== null) {
                localStorage.setItem(key, JSON.stringify(data[field]));
            }
        }
        if (data.listeningHistory !== undefined && data.listeningHistory !== null) {
            localStorage.setItem('lh_playback_history_' + _safeId(_getUserId() || 'guest'), JSON.stringify(data.listeningHistory));
        }
        _syncGlobalKeys();
    }

    /**
     * Sync ALL global (un-scoped) keys to current user's scoped data.
     */
    function _syncGlobalKeys() {
        for (const baseKey of LEGACY_BASE_KEYS) {
            _syncGlobalKey(baseKey);
        }
        if (typeof DataStore !== 'undefined' && DataStore.switchHistoryUser) {
            DataStore.switchHistoryUser(_getUserId());
        }
    }

    function _scheduleSync() {
        if (!_canUseServer()) return;
        if (_syncTimer) clearTimeout(_syncTimer);
        _syncTimer = setTimeout(() => { _flushToServer(); }, SYNC_DEBOUNCE_MS);
    }

    /**
     * Push all local user data to the server.
     * Returns true only when the server acknowledged the write.
     */
    async function _flushToServer() {
        const userId = _getUserId();
        if (!userId || !_canUseServer()) return false;
        try {
            const data = _readLocalData();
            const payload = {};
            for (const [field, value] of Object.entries(data)) {
                // null means "not present locally" — never send it, otherwise a
                // partial local state would erase stored server values.
                if (value !== null && value !== undefined) payload[field] = value;
            }
            if (Object.keys(payload).length === 0) return false;
            const headers = {
                'Content-Type': 'application/json',
                'X-User-Id': userId,
                'Authorization': 'Bearer ' + _serverToken(),
            };
            const resp = await fetch(API_BASE + '/api/user/data', {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({ data: payload }),
            });
            if (resp.ok) {
                console.log('[UserDataSync] Saved to server for', userId);
                return true;
            }
            console.warn('[UserDataSync] Server save failed:', resp.status);
            return false;
        } catch (e) {
            console.warn('[UserDataSync] Server save error:', e.message);
            return false;
        }
    }

    /**
     * Load user data from server and populate localStorage.
     * Called on login. Returns true if data was loaded.
     */
    async function loadFromServer() {
        const userId = _getUserId();
        if (!userId || !_canUseServer()) {
            console.log('[UserDataSync] No verified session, skipping server load');
            return false;
        }
        try {
            const headers = {
                'X-User-Id': userId,
                'Authorization': 'Bearer ' + _serverToken(),
            };
            const resp = await fetch(API_BASE + '/api/user/data', {
                method: 'GET',
                headers: headers,
            });
            if (!resp.ok) {
                console.warn('[UserDataSync] Server load failed:', resp.status);
                return false;
            }
            const result = await resp.json();
            if (result.success && result.data && !result.isNew) {
                _writeLocalData(result.data);
                _loadedFromServer = true;
                console.log('[UserDataSync] Loaded from server for', userId);
                return true;
            }
            console.log('[UserDataSync] Fresh user on server, saving local data');
            await _flushToServer();
            _loadedFromServer = true;
            return false;
        } catch (e) {
            console.warn('[UserDataSync] Server load error:', e.message);
            return false;
        }
    }

    /**
     * Called after any user data change (like, favorite, history, playlist, etc.)
     * Triggers a debounced server sync. Guests stay local-only.
     */
    function notifyChange() {
        if (!_getUserId()) return;
        _syncGlobalKeys();
        _scheduleSync();
    }

    /**
     * Called on login (accounts and guests). Guests only refresh local
     * mirrors — they never read from or write to the server.
     */
    async function onLogin() {
        reset();
        const userId = _getUserId();
        _currentUserId = userId;
        _userSignature = _signature();
        if (!userId) return;
        if (_canUseServer()) {
            await loadFromServer();
            _startPeriodicSync();
        }
        _syncGlobalKeys();
    }

    /**
     * Called on logout / account switch. Saves final state for accounts,
     * clears the un-scoped mirrors and stops all timers.
     * Returns { flushed } so the caller knows whether the previous user's
     * scoped keys are safe to delete (they are restorable from the server).
     */
    async function onLogout() {
        if (_syncTimer) {
            clearTimeout(_syncTimer);
            _syncTimer = null;
        }
        const previousUserId = _getUserId();
        const hadServerSession = !!_serverToken();
        let flushed = false;
        if (previousUserId && hadServerSession) {
            flushed = await _flushToServer();
        }
        _stopPeriodicSync();
        for (const baseKey of LEGACY_BASE_KEYS) {
            try { localStorage.removeItem(baseKey); } catch (e) { /* ignore */ }
        }
        try {
            if (typeof DataStore !== 'undefined' && DataStore.invalidateAll) {
                DataStore.invalidateAll();
            }
        } catch (e) { /* ignore */ }
        try {
            /* Drop the pinned DataStore owner so likes/history/queue are never
               read through the previous account's key after the switch. */
            if (typeof DataStore !== 'undefined' && DataStore.switchHistoryUser) {
                DataStore.switchHistoryUser(null);
            }
        } catch (e) { /* ignore */ }
        reset();
        return { flushed: flushed };
    }

    /**
     * Delete every scoped key that belongs to `userId`.
     * Used when switching accounts so nothing from the previous user can
     * surface in the new session.
     */
    function clearScopedDataForUser(userId) {
        if (!userId) return;
        const safe = _safeId(userId);
        for (const baseKey of LEGACY_BASE_KEYS) {
            try { localStorage.removeItem(baseKey + '_' + safe); } catch (e) { /* ignore */ }
        }
    }

    /**
     * Delete every guest-scoped key. Used when a brand new visitor starts so
     * the previous visitor's playback state, likes and history never show up.
     */
    function clearGuestScopedData() {
        for (const baseKey of LEGACY_BASE_KEYS) {
            try {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const key = localStorage.key(i);
                    if (!key || key.indexOf(baseKey + '_guest') !== 0) continue;
                    localStorage.removeItem(key);
                }
            } catch (e) { /* ignore */ }
        }
    }

    /**
     * Move an account's data from a legacy scope (old uid) to the canonical
     * scope. Keeps existing local data alive when an id changes.
     */
    function rescopeUser(oldUserId, newUserId) {
        if (!oldUserId || !newUserId || oldUserId === newUserId) return;
        const from = _safeId(oldUserId);
        const to = _safeId(newUserId);
        if (from === to) return;
        for (const baseKey of LEGACY_BASE_KEYS) {
            try {
                const oldValue = localStorage.getItem(baseKey + '_' + from);
                if (oldValue !== null && localStorage.getItem(baseKey + '_' + to) === null) {
                    localStorage.setItem(baseKey + '_' + to, oldValue);
                }
                localStorage.removeItem(baseKey + '_' + from);
            } catch (e) { /* ignore */ }
        }
    }

    /**
     * Adopt un-scoped legacy values into the scope that owns them, or drop
     * them entirely for a brand new visitor. Runs before any session change
     * so the previous session is still the owner of the base keys.
     */
    function migrateLegacyKeys() {
        let hasSession = false;
        try { hasSession = localStorage.getItem(LOGGED_IN_KEY) === 'true' && !!localStorage.getItem(USER_KEY); } catch (e) { /* ignore */ }
        let guestIdExisted = false;
        try { guestIdExisted = !!sessionStorage.getItem('tamilAIStream_guest_session_id'); } catch (e) { /* ignore */ }

        const owner = (hasSession || guestIdExisted) ? _computeUserId() : null;
        if (!owner) {
            // Fresh visitor: every un-scoped personal key belongs to someone
            // we cannot identify, so it must not survive.
            for (const baseKey of LEGACY_BASE_KEYS) {
                try { localStorage.removeItem(baseKey); } catch (e) { /* ignore */ }
            }
            return;
        }

        const scope = _safeId(owner);
        for (const baseKey of LEGACY_BASE_KEYS) {
            try {
                const value = localStorage.getItem(baseKey);
                if (value === null) continue;
                const scoped = baseKey + '_' + scope;
                if (localStorage.getItem(scoped) === null) localStorage.setItem(scoped, value);
                localStorage.removeItem(baseKey);
            } catch (e) { /* ignore */ }
        }
    }

    // ─── Periodic sync to catch missed changes (every 60 seconds). ───
    function _startPeriodicSync() {
        _stopPeriodicSync();
        _periodicInterval = setInterval(() => {
            if (_canUseServer()) _flushToServer();
        }, 60000);
    }
    function _stopPeriodicSync() {
        if (_periodicInterval) {
            clearInterval(_periodicInterval);
            _periodicInterval = null;
        }
    }

    // ─── Intercept localStorage.setItem to catch writes from other modules ───
    const _origSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (key, value) {
        _origSetItem(key, value);
        for (const baseKey of Object.values(USER_SCOPED_KEYS)) {
            if (key === baseKey || key.indexOf(baseKey + '_') === 0) {
                if (_getUserId()) {
                    const scoped = scopedKey(baseKey);
                    if (key !== scoped) {
                        _origSetItem(scoped, value);
                    }
                    _scheduleSync();
                }
                return;
            }
        }
        if (key.indexOf('lh_playback_history') === 0) {
            if (_getUserId()) {
                const scopedLh = 'lh_playback_history_' + _safeId(_getUserId());
                if (key !== scopedLh) {
                    _origSetItem(scopedLh, value);
                }
                _scheduleSync();
            }
        }
    };

    // Adopt whatever the previous version of the app left un-scoped before
    // anything else reads it.
    try { migrateLegacyKeys(); } catch (e) { /* ignore */ }

    return {
        onLogin,
        onLogout,
        notifyChange,
        loadFromServer,
        flushToServer: _flushToServer,
        scopedKey,
        reset,
        getUserId: _getUserId,
        migrateLegacyKeys,
        rescopeUser,
        clearScopedDataForUser,
        clearGuestScopedData,
        USER_SCOPED_KEYS,
        LEGACY_BASE_KEYS,
        get isLoaded() { return _loadedFromServer; },
        get currentUserId() { return _currentUserId; },
    };
})();
