'use strict';

// ============================================================================
// access-control.js — Centralized Music Access & Subscription System
// ----------------------------------------------------------------------------
// One consistent system for all entry points: Desktop, Mobile, Tablet, PWA.
//
// Flow:
//   1. Guest opens site → can browse → clicks Play → 10s playback allowed
//   2. After 10s → Login popup → song pauses → must log in to continue
//   3. After login → 1-month free trial starts automatically
//   4. During trial → full music access
//   5. After trial expires → Upgrade/Subscription popup → must subscribe
//   6. After subscription → full music access restored
//
// Load BEFORE unified-player.js and script.js on every page.
// ============================================================================

window.AccessControl = (function () {
    'use strict';

    // ─── Storage Keys (base, will be suffixed with userId) ───
    var K = {
        TRIAL_START: 'tamilAIStream_trialStart',
        TRIAL_EXPIRY: 'tamilAIStream_trialExpiry',
        SUBSCRIPTION_STATUS: 'tamilAIStream_subscriptionStatus',
        SUBSCRIPTION_PLAN: 'tamilAIStream_subscriptionPlan',
        SUBSCRIPTION_START: 'tamilAIStream_subscriptionStart',
        SUBSCRIPTION_EXPIRY: 'tamilAIStream_subscriptionExpiry',
        GUEST_PLAYED: 'tamilAIStream_guestPlayed',
    };

    // ─── Constants ───
    var TRIAL_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
    var GUEST_TRIAL_SECONDS = 30; // 30 seconds per guest window

    // ─── Guest limit (server-authoritative) ───
    // Popup 1 at 30s cumulative listening, popup 2 at 60s (both dismissible
    // via "Continue as Guest"), popup 3 at 90s is MANDATORY login. State is
    // persisted server-side keyed by the persistent guest id below, so it
    // survives refresh / tab close / revisit on the same device.
    var GUEST_ID_KEY = 'tamilai_guest_id';
    var GUEST_API_STATUS = '/api/guest/status';
    var GUEST_API_TRACK = '/api/guest/track';
    var _guestServer = null;       // last server view {stage, blocked, playedMs, remainingMs}
    var _guestReportedMs = 0;      // ms reported since last flush
    var _guestStatusPromise = null;
    var _guestLoginSynced = false;

    // ─── Internal State ───
    var _guestTimer = null;
    var _guestElapsed = 0;
    var _popupShown = false;
    var _currentAudioEl = null;
    var _onLoginCallback = null;
    var _onUpgradeCallback = null;

    // ─── Helpers ───
    function lsGet(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }
    function lsSet(key, val) {
        try { localStorage.setItem(key, val); } catch (e) { /* ignore */ }
    }
    function lsRemove(key) {
        try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    }

    // ─── User-scoped key helper ───
    // FAIL CLOSED: if UserDataSync is unavailable, use guest scope instead of
    // falling back to the un-scoped base key. This prevents trial/subscription
    // data from leaking between users on the same browser.
    function _scopedKey(baseKey) {
        try {
            if (typeof UserDataSync !== 'undefined' && UserDataSync.scopedKey) {
                return UserDataSync.scopedKey(baseKey);
            }
        } catch (e) {}
        try {
            const u = JSON.parse(localStorage.getItem('tamilAIStream_user') || 'null');
            const uid = u?.uid || u?.email;
            if (uid) return baseKey + '_' + uid.replace(/[^a-zA-Z0-9._@-]/g, '_');
        } catch(e) {}
        return baseKey + '_guest';
    }
    function _lsGetScoped(baseKey) { return lsGet(_scopedKey(baseKey)); }
    function _lsSetScoped(baseKey, val) { lsSet(_scopedKey(baseKey), val); }
    function _lsRemoveScoped(baseKey) { lsRemove(_scopedKey(baseKey)); }

    // ─── Auth Check (delegates to window.Auth) ───
    function isLoggedIn() {
        try {
            if (window.Auth && typeof Auth.isAuthenticated === 'function') {
                return Auth.isAuthenticated();
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    function isGuest() {
        try {
            if (window.Auth && typeof Auth.isGuest === 'function') {
                return Auth.isGuest();
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    // ─── Persistent Guest Identity + Server Sync ───
    function guestId() {
        var id = lsGet(GUEST_ID_KEY);
        if (!id) {
            id = 'g_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
            lsSet(GUEST_ID_KEY, id);
        }
        return id;
    }

    function isGuestContext() {
        return !isLoggedIn() || isGuest();
    }

    function fetchGuestStatus() {
        if (_guestStatusPromise) return _guestStatusPromise;
        _guestStatusPromise = fetch(GUEST_API_STATUS + '?vid=' + encodeURIComponent(guestId()), { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                _guestStatusPromise = null;
                if (data && data.ok) _guestServer = data;
                return _guestServer;
            })
            .catch(function () { _guestStatusPromise = null; return _guestServer; });
        return _guestStatusPromise;
    }

    function trackGuest(action, deltaMs) {
        var body = { vid: guestId(), action: action || 'progress' };
        if (typeof deltaMs === 'number') body.deltaMs = Math.round(deltaMs);
        return fetch(GUEST_API_TRACK, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
            if (data && data.ok) _guestServer = data;
            return _guestServer;
        }).catch(function () { return _guestServer; });
    }

    function syncGuestLoginCleared() {
        if (_guestLoginSynced) return Promise.resolve(_guestServer);
        _guestLoginSynced = true;
        return trackGuest('login').then(function (data) {
            stopGuestTimer();
            dismissPopup();
            return data;
        });
    }

    /* Logout must start a brand-new guest: rotate the persistent guest id so
       the previous account's converted record never carries over. Watched on
       storage/focus events + the guest tick (member -> guest transition). */
    var _wasLoggedIn = null;
    function watchGuestIdentityTransition() {
        var nowLoggedIn = isLoggedIn() && !isGuest();
        if (_wasLoggedIn === true && !nowLoggedIn) {
            try { lsRemove(GUEST_ID_KEY); } catch (e) {}
            _guestLoginSynced = false;
            _guestServer = null;
            guestId(); // mint fresh id immediately
        }
        _wasLoggedIn = nowLoggedIn;
    }

    function isGuestBlocked() {
        return !!( _guestServer && _guestServer.blocked && !_guestServer.converted );
    }

    // Append ?vid= to R2 media URLs so the server can hard-block audio
    // streaming for blocked guests (members already exempt via X-User-Id).
    function tagGuestMediaUrl(audioElement) {
        try {
            if (!audioElement || !audioElement.src || isLoggedIn()) return;
            var src = audioElement.src;
            if (src.indexOf('/api/media/') === -1) return;
            if (/[?&]vid=/.test(src)) return;
            audioElement.src = src + (src.indexOf('?') === -1 ? '?' : '&') + 'vid=' + encodeURIComponent(guestId());
        } catch (e) { /* ignore */ }
    }

    /* The sign-in pages themselves must NEVER show a guest popup — the user
       is already trying to sign in; trapping them there makes login
       impossible. The mandatory block re-appears on the next player page. */
    function isSignInPage() {
        try {
            var p = (window.location.pathname.split('/').pop() || '').toLowerCase();
            return p === 'login.html' || p === 'admin-login.html';
        } catch (e) { return false; }
    }

    // ─── Gate resume marker ───
    // Written when the 30/60/90s sign-in screen pauses playback, consumed by
    // script.js after a successful login so the same song resumes at the same
    // second instead of a silently paused player. Scoped 'ac' so it can never
    // be confused with the website (index.html) gate marker.
    var GATE_RESUME_KEY = 'tamilai-gate-resume';
    var GATE_RESUME_TTL_MS = 6 * 60 * 60 * 1000;

    function clearGateResume() {
        try {
            var v = JSON.parse(localStorage.getItem(GATE_RESUME_KEY) || 'null');
            if (!v || v.scope === 'ac') localStorage.removeItem(GATE_RESUME_KEY);
        } catch (e) {
            try { localStorage.removeItem(GATE_RESUME_KEY); } catch (e2) { /* ignore */ }
        }
    }

    function readGateResume() {
        try {
            var v = JSON.parse(localStorage.getItem(GATE_RESUME_KEY) || 'null');
            if (!v || v.scope !== 'ac') return null;
            if (Date.now() - (v.ts || 0) > GATE_RESUME_TTL_MS) { clearGateResume(); return null; }
            return v;
        } catch (e) { return null; }
    }

    function saveGateResume(audioEl) {
        try {
            var position = 0;
            if (audioEl && typeof audioEl.currentTime === 'number' && audioEl.currentTime > 0) {
                position = audioEl.currentTime;
            }
            var prev = readGateResume();
            // Never let a later pause at an earlier second clobber a better one.
            if (prev && typeof prev.position === 'number' && prev.position > position) {
                position = prev.position;
            }
            localStorage.setItem(GATE_RESUME_KEY, JSON.stringify({
                ts: Date.now(),
                scope: 'ac',
                id: (prev && prev.id) || '',
                position: position
            }));
        } catch (e) { /* ignore */ }
    }

    function showMandatoryLoginPopup() {
        if (isSignInPage()) return;
        stopGuestTimer();
        if (window.UpgradePopup && typeof UpgradePopup.showMandatoryLogin === 'function') {
            UpgradePopup.showMandatoryLogin();
        } else {
            // Fallback must be non-dismissible too — a dismissible screen here
            // is exactly the "popup keeps coming back" loop.
            _showBuiltinPopup('login_required', null, true);
        }
    }

    // ─── Trial Management ───
    function getTrialStart() {
        var v = _lsGetScoped(K.TRIAL_START);
        return v ? parseInt(v, 10) : 0;
    }

    function getTrialExpiry() {
        var v = _lsGetScoped(K.TRIAL_EXPIRY);
        return v ? parseInt(v, 10) : 0;
    }

    function startTrial() {
        var now = Date.now();
        var expiry = now + TRIAL_DURATION_MS;
        _lsSetScoped(K.TRIAL_START, now.toString());
        _lsSetScoped(K.TRIAL_EXPIRY, expiry.toString());
        return { start: now, expiry: expiry };
    }

    function isTrialActive() {
        if (!isLoggedIn()) return false;
        var expiry = getTrialExpiry();
        if (!expiry) {
            // No trial exists yet — start one now
            var trial = startTrial();
            return true;
        }
        return Date.now() < expiry;
    }

    function isTrialExpired() {
        if (!isLoggedIn()) return false;
        var expiry = getTrialExpiry();
        if (!expiry) return false;
        return Date.now() >= expiry;
    }

    function getTrialDaysRemaining() {
        var expiry = getTrialExpiry();
        if (!expiry) return 0;
        var remaining = expiry - Date.now();
        if (remaining <= 0) return 0;
        return Math.ceil(remaining / (24 * 60 * 60 * 1000));
    }

    // ─── Subscription Management ───
    function getSubscriptionStatus() {
        return _lsGetScoped(K.SUBSCRIPTION_STATUS) || 'none'; // 'none' | 'active' | 'expired' | 'cancelled'
    }

    function getSubscriptionPlan() {
        return _lsGetScoped(K.SUBSCRIPTION_PLAN) || 'free';
    }

    function isSubscribed() {
        var status = getSubscriptionStatus();
        if (status !== 'active') return false;
        var expiry = _lsGetScoped(K.SUBSCRIPTION_EXPIRY);
        if (expiry) {
            return Date.now() < parseInt(expiry, 10);
        }
        return true; // No expiry set = lifetime
    }

    function setSubscription(plan, durationMs) {
        var now = Date.now();
        var expiry = durationMs ? now + durationMs : 0;
        _lsSetScoped(K.SUBSCRIPTION_STATUS, 'active');
        _lsSetScoped(K.SUBSCRIPTION_PLAN, plan || 'premium');
        _lsSetScoped(K.SUBSCRIPTION_START, now.toString());
        if (expiry) _lsSetScoped(K.SUBSCRIPTION_EXPIRY, expiry.toString());
    }

    function cancelSubscription() {
        _lsSetScoped(K.SUBSCRIPTION_STATUS, 'cancelled');
    }

    // ─── Admin Check ───
    // Admin bypasses ALL subscription/trial/guest restrictions and gets
    // full, unlimited access to every feature without payment checks.
    function isAdmin() {
        try {
            if (window.Auth && typeof Auth.isAdmin === 'function') {
                if (Auth.isAdmin()) return true;
            }
        } catch (e) { /* ignore */ }
        // Fallback: direct adminSession inspection (verified + token + not expired)
        try {
            var s = JSON.parse(lsGet('adminSession') || 'null');
            if (s && s.verified && s.token && s.expiry && s.expiry > Date.now()) return true;
        } catch (e) { /* ignore */ }
        return false;
    }

    // ─── Core Access Check ───
    // Returns: 'granted' | 'login_required' | 'trial_expired' | 'guest_limit'
    function checkAccess() {
        // Admin: full, unlimited access — bypass all subscription/trial/guest checks
        if (isAdmin()) return 'granted';

        if (!isLoggedIn()) {
            return 'guest_limit';
        }
        if (isSubscribed()) {
            return 'granted';
        }
        if (isTrialActive()) {
            return 'granted';
        }
        if (isTrialExpired()) {
            return 'trial_expired';
        }
        // Logged in but no trial started — start one
        startTrial();
        return 'granted';
    }

    // ─── Guest Cumulative Listening Timer (server-synced) ───
    // Counts only time the audio element is actually playing. Every 5s the
    // accumulated delta is reported to the server, which owns the stage:
    //   stage 0→1 at 30s (popup 1) · 1→2 at 60s (popup 2) · 2→3 at 90s
    //   (popup 3 = mandatory login, playback blocked server-side too).
    function startGuestTimer(audioElement) {
        stopGuestTimer();
        _guestElapsed = (_guestServer && _guestServer.playedMs) ? Math.floor(_guestServer.playedMs / 1000) : 0;
        _guestReportedMs = 0;
        _currentAudioEl = audioElement;
        tagGuestMediaUrl(audioElement);

        // Refresh authoritative state before (re)starting counting.
        fetchGuestStatus().then(function (data) {
            if (data && data.ok) {
                _guestElapsed = Math.floor((data.playedMs || 0) / 1000);
                if (data.blocked && !data.converted) {
                    pauseAndShowLogin(audioElement);
                }
            }
        });

        _guestTimer = setInterval(function () {
            watchGuestIdentityTransition();
            // Logged in meanwhile? Stop counting and clear the guest record.
            if (!isGuestContext()) {
                stopGuestTimer();
                syncGuestLoginCleared();
                return;
            }
            var el = _currentAudioEl;
            var playing = el && !el.paused && !el.ended;
            if (!playing) return;
            _guestElapsed += 1;
            _guestReportedMs += 1000;

            if (_guestReportedMs >= 5000) {
                var delta = _guestReportedMs;
                _guestReportedMs = 0;
                trackGuest('progress', delta).then(function (data) {
                    if (!data) return;
                    if (data.blocked && !data.converted) {
                        stopGuestTimer();
                        pauseAndShowLogin(el);
                    } else if (data.stage >= 1 && !_popupShown) {
                        stopGuestTimer();
                        trackGuest('popup').then(function () { pauseAndShowLogin(el); });
                    }
                });
            }

            // Local mirror of the server thresholds (in case of slow network):
            // popup at each 30s boundary; stage comes from the server record.
            var localStage = Math.floor(_guestElapsed / GUEST_TRIAL_SECONDS);
            if (localStage >= 3) {
                stopGuestTimer();
                var pending = _guestReportedMs;
                _guestReportedMs = 0;
                trackGuest('progress', pending).then(function () { pauseAndShowLogin(el); });
            } else if (localStage >= 1 && _guestElapsed % GUEST_TRIAL_SECONDS === 0 && !_popupShown) {
                stopGuestTimer();
                pauseAndShowLogin(el);
            }
        }, 1000);
    }

    function stopGuestTimer() {
        if (_guestTimer) {
            clearInterval(_guestTimer);
            _guestTimer = null;
        }
    }

    function pauseAndShowLogin(audioEl) {
        // Flush whatever is still in the reporting buffer first, so the server
        // record (and the mandatory-stage decision below) is never a step
        // behind what the listener actually heard.
        var pendingFlush = _guestReportedMs;
        _guestReportedMs = 0;
        if (pendingFlush > 0 && isGuestContext()) trackGuest('progress', pendingFlush);

        // Pause the audio
        if (audioEl) {
            try {
                audioEl.pause();
            } catch (e) { /* ignore */ }
        }
        // Also pause via global functions
        if (typeof window.pausePlayback === 'function') {
            try { window.pausePlayback(); } catch (e) { /* ignore */ }
        }
        if (typeof window.pauseStation === 'function') {
            try { window.pauseStation(); } catch (e) { /* ignore */ }
        }

        // Remember exactly where we stopped so login can resume here.
        saveGateResume(audioEl);

        // Server is authoritative: blocked (3rd popup reached) => mandatory
        // login that cannot be dismissed; otherwise show the normal popup
        // and, on "Continue as Guest", record the cancel + resume playback.
        var stage = (_guestServer && typeof _guestServer.stage === 'number') ? _guestServer.stage : 0;
        var played = (_guestServer && _guestServer.playedMs) ? _guestServer.playedMs : (_guestElapsed * 1000);
        var converted = !!(_guestServer && _guestServer.converted);
        // The local mirror is checked too: on a slow network the server may
        // not have answered yet, but 90s has already been reached locally.
        var localStage = Math.floor(_guestElapsed / GUEST_TRIAL_SECONDS);
        if (!converted && (isGuestBlocked() || stage >= 3 || localStage >= 3 || played >= GUEST_TRIAL_SECONDS * 3 * 1000)) {
            trackGuest('popup');
            showMandatoryLoginPopup();
            return;
        }
        showAccessPopup('login_required', function () {
            // Dismissed via "Continue as Guest" (popups 1–2): record the
            // attempt server-side and resume listening for the next window.
            clearGateResume();
            if (!isGuestContext()) { syncGuestLoginCleared(); return; }
            trackGuest('cancel').then(function (data) {
                if (data && data.blocked && !data.converted) { showMandatoryLoginPopup(); return; }
                startGuestTimer(audioEl);
                if (audioEl && audioEl.paused) {
                    try { audioEl.play(); } catch (e) { /* ignore */ }
                }
            });
        });
    }

    // ─── Popup System ───
    function showAccessPopup(reason, onResolve) {
        if (isSignInPage()) return;
        if (_popupShown) return;
        // Never stack behind — or latch onto — a mandatory block that is
        // already on screen: the latch would never clear again and no future
        // popup could ever be rendered.
        if (window.UpgradePopup && typeof UpgradePopup.isVisible === 'function' && UpgradePopup.isVisible()) return;
        _popupShown = true;

        // Delegate to UpgradePopup if loaded
        if (window.UpgradePopup && typeof UpgradePopup.show === 'function') {
            UpgradePopup.show(reason, function () {
                _popupShown = false;
                if (onResolve) onResolve();
            });
            // If it declined to render (sign-in page, or a block already up),
            // release the latch so a later popup is still possible.
            if (typeof UpgradePopup.isVisible === 'function' && !UpgradePopup.isVisible()) {
                _popupShown = false;
            }
        } else {
            // Fallback: built-in popup
            _showBuiltinPopup(reason, function () {
                _popupShown = false;
                if (onResolve) onResolve();
            });
        }
    }

    function dismissPopup() {
        _popupShown = false;
        if (window.UpgradePopup && typeof UpgradePopup.hide === 'function') {
            UpgradePopup.hide();
        }
        _hideBuiltinPopup();
    }

    // ─── Built-in Fallback Popup ───
    var _popupEl = null;

    function _showBuiltinPopup(reason, onResolve, mandatory) {
        if (isSignInPage()) { if (onResolve) onResolve(); return; }
        _hideBuiltinPopup();
        mandatory = !!mandatory;

        var isLogin = reason === 'login_required' || reason === 'guest_limit';
        var isExpired = reason === 'trial_expired';

        var title = mandatory ? 'Sign In to Continue' : (isLogin ? 'Login Required' : 'Subscription Required');
        var message = isLogin
            ? (mandatory
                ? 'Your free listening preview has ended. Sign in to keep listening to your favourite Tamil music.'
                : 'Sign in to continue listening to your favorite Tamil music. You get a 1-month free trial after login!')
            : 'Your free trial has expired. Upgrade to Premium to continue listening without interruptions.';
        var btnText = isLogin ? 'Sign In to Continue' : 'Upgrade Now';
        var btnClass = isLogin ? 'ac-popup-btn-primary' : 'ac-popup-btn-premium';

        _popupEl = document.createElement('div');
        _popupEl.className = 'ac-popup-overlay';
        _popupEl.innerHTML =
            '<div class="ac-popup">' +
                (isLogin
                    ? '<div class="ac-popup-logo"><img src="/assets/logo.svg" alt="TamilAI.stream" width="64" height="64"></div>'
                    : '<div class="ac-popup-icon"><i class="fas fa-crown"></i></div>') +
                '<h3 class="ac-popup-title">' + title + '</h3>' +
                '<p class="ac-popup-message">' + message + '</p>' +
                '<div class="ac-popup-buttons">' +
                    '<button class="ac-popup-btn ' + btnClass + '" id="acPopupMainBtn">' + btnText + '</button>' +
                    (isLogin && !mandatory ? '<button class="ac-popup-btn ac-popup-btn-guest" id="acPopupGuestBtn">Continue as Guest</button>' : '') +
                '</div>' +
            '</div>';

        document.body.appendChild(_popupEl);
        requestAnimationFrame(function () { _popupEl.classList.add('visible'); });

        // Event listeners
        var mainBtn = _popupEl.querySelector('#acPopupMainBtn');
        var guestBtn = _popupEl.querySelector('#acPopupGuestBtn');
        var navigating = false;

        if (mainBtn) {
            mainBtn.addEventListener('click', function () {
                // One click, one navigation — a second click must not re-open
                // the popup or re-enter the login flow.
                if (navigating) return;
                navigating = true;
                mainBtn.disabled = true;
                _hideBuiltinPopup();
                _popupShown = false;
                if (isLogin) {
                    try { sessionStorage.setItem('tamilai_guest_signin_pending', '1'); } catch (e) { /* ignore */ }
                    try { window.dispatchEvent(new CustomEvent('tamilai:signin-clicked')); } catch (e) { /* ignore */ }
                    var here = window.location.pathname.split('/').pop() || 'index.html';
                    window.location.href = 'login.html?redirect=' + encodeURIComponent(here + window.location.search + window.location.hash);
                } else {
                    // Navigate to premium/upgrade page or show upgrade flow
                    if (window.UpgradePopup && typeof UpgradePopup.showUpgradeFlow === 'function') {
                        UpgradePopup.showUpgradeFlow();
                    } else {
                        // Try to find premium page
                        var premiumPage = document.getElementById('page-premium');
                        if (premiumPage) {
                            premiumPage.scrollIntoView({ behavior: 'smooth' });
                        } else {
                            window.location.href = 'login.html?redirect=' + encodeURIComponent('index.html#premium');
                        }
                    }
                }
                if (onResolve) onResolve();
            });
        }

        if (guestBtn) {
            guestBtn.addEventListener('click', function () {
                _hideBuiltinPopup();
                _popupShown = false;
                if (onResolve) onResolve();
            });
        }

        // Close on overlay click
        _popupEl.addEventListener('click', function (e) {
            if (e.target === _popupEl) {
                // Don't close — force login/upgrade
            }
        });
    }

    function _hideBuiltinPopup() {
        if (_popupEl) {
            _popupEl.classList.remove('visible');
            setTimeout(function () {
                if (_popupEl && _popupEl.parentNode) {
                    _popupEl.parentNode.removeChild(_popupEl);
                }
                _popupEl = null;
            }, 300);
        }
    }

    // ─── Public API for Player Integration ───
    /**
     * Call this before playing any song/station.
     * Returns true if playback is allowed, false if it should be blocked.
     * For guests: starts the 30-second timer.
     * For logged-in users with expired trial: shows upgrade popup.
     */
    function guardPlayback(audioElement) {
        // Admin: full, unlimited access — allow playback without restrictions
        if (isAdmin()) return true;

        // Guest mandatory-login stage (server record): no further playback
        // of songs OR FM until login. Applies at every play entry point.
        if (isGuestContext() && isGuestBlocked()) {
            if (audioElement) { try { audioElement.pause(); } catch (e) { /* ignore */ } }
            saveGateResume(audioElement);
            showMandatoryLoginPopup();
            return false;
        }
        if (isGuestContext()) tagGuestMediaUrl(audioElement);

        var access = checkAccess();

        switch (access) {
            case 'granted':
                if (!isLoggedIn() || isGuest()) {
                    // Guest: start 30-second timer
                    startGuestTimer(audioElement);
                }
                return true;

            case 'guest_limit':
                // Should not reach here (guest_limit means not logged in)
                startGuestTimer(audioElement);
                return true;

            case 'login_required':
                pauseAndShowLogin(audioElement);
                return false;

            case 'trial_expired':
                // Pause and show upgrade popup
                if (audioElement) {
                    try { audioElement.pause(); } catch (e) { /* ignore */ }
                }
                if (typeof window.pausePlayback === 'function') {
                    try { window.pausePlayback(); } catch (e) { /* ignore */ }
                }
                showAccessPopup('trial_expired');
                return false;

            default:
                return true;
        }
    }

    /**
     * Called when a new track starts playing.
     * Resets the guest timer for non-logged-in users.
     */
    function onTrackStart(audioElement) {
        if (!isLoggedIn() || isGuest()) {
            startGuestTimer(audioElement);
        } else {
            stopGuestTimer();
        }
    }

    /**
     * Called when playback pauses or stops.
     */
    function onTrackStop() {
        if (_guestReportedMs > 0 && isGuestContext()) {
            var pending = _guestReportedMs;
            _guestReportedMs = 0;
            trackGuest('progress', pending);
        }
        stopGuestTimer();
    }

    // ─── Settings/Profile Helpers ───
    function getAccountInfo() {
        var user = null;
        try {
            if (window.Auth && typeof Auth.currentUser === 'function') {
                user = Auth.currentUser();
            }
        } catch (e) { /* ignore */ }

        var trialStart = getTrialStart();
        var trialExpiry = getTrialExpiry();
        var subStatus = getSubscriptionStatus();
        var subPlan = getSubscriptionPlan();
        var trialDays = getTrialDaysRemaining();

        return {
            isLoggedIn: isLoggedIn(),
            isGuest: isGuest(),
            user: user,
            trial: {
                active: isTrialActive(),
                expired: isTrialExpired(),
                startDate: trialStart ? new Date(trialStart).toLocaleDateString() : 'N/A',
                expiryDate: trialExpiry ? new Date(trialExpiry).toLocaleDateString() : 'N/A',
                daysRemaining: trialDays,
            },
            subscription: {
                status: subStatus,
                plan: subPlan,
                active: isSubscribed(),
            },
        };
    }

    // ─── Initialize ───
    function handlePageShow() {
        // A bfcache restore can bring back a page whose popup was already
        // torn down: drop the stale latch so the next gate can render again.
        if (_popupEl && !_popupEl.parentNode) _popupEl = null;
        var popupUp = (window.UpgradePopup && typeof UpgradePopup.isVisible === 'function' && UpgradePopup.isVisible())
            || !!_popupEl;
        _popupShown = popupUp;

        var signedIn = isLoggedIn() && !isGuest();
        if (signedIn) {
            stopGuestTimer();
            syncGuestLoginCleared();
            // Coming back signed in with a gate pause still pending (login
            // happened on another page/tab, or the user pressed Back): tell
            // the player to restore the exact song and position.
            if (readGateResume()) {
                try { window.dispatchEvent(new CustomEvent('tamilai:gate-resume')); } catch (e) { /* ignore */ }
            }
            return;
        }

        // Returned unsigned after tapping Sign In: stay paused, show nothing.
        // Re-firing the popup here is what made the listener loop.
        var pendingSignIn = false;
        try { pendingSignIn = sessionStorage.getItem('tamilai_guest_signin_pending') === '1'; } catch (e) { /* ignore */ }
        if (pendingSignIn) {
            try { sessionStorage.removeItem('tamilai_guest_signin_pending'); } catch (e) { /* ignore */ }
            return;
        }

        if (isSignInPage()) return;
        if (isGuestContext() && isGuestBlocked()) showMandatoryLoginPopup();
    }

    function init() {
        _wasLoggedIn = isLoggedIn() && !isGuest();
        try {
            window.addEventListener('storage', watchGuestIdentityTransition);
            window.addEventListener('focus', watchGuestIdentityTransition);
            window.addEventListener('pageshow', handlePageShow);
        } catch (e) { /* ignore */ }
        // Auto-start trial for newly logged-in users who don't have one
        if (isLoggedIn() && !isGuest()) {
            if (!getTrialExpiry()) {
                startTrial();
            }
            // Logged in: clear any guest restriction server-side, once.
            syncGuestLoginCleared();
            return;
        }

        // Guest: restore the authoritative stage from the server. If this
        // guest already reached the mandatory stage (previous visit/tab/
        // device with the same guest id), show it immediately — except on
        // the sign-in pages themselves, where the user must be allowed to
        // complete login without a popup trapping them.
        var _page = (window.location.pathname.split('/').pop() || '').toLowerCase();
        if (_page === 'login.html' || _page === 'admin-login.html') return;
        fetchGuestStatus().then(function (data) {
            if (!data || !data.ok) return;
            if (data.blocked && !data.converted && isGuestContext()) {
                // Remember the session so a successful login can put the
                // listener back on the exact song and second they left off.
                saveGateResume(_currentAudioEl);
                showMandatoryLoginPopup();
            }
        });
    }

    // ─── Public API ───
    return {
        init: init,
        checkAccess: checkAccess,
        guardPlayback: guardPlayback,
        onTrackStart: onTrackStart,
        onTrackStop: onTrackStop,
        showAccessPopup: showAccessPopup,
        dismissPopup: dismissPopup,
        getAccountInfo: getAccountInfo,

        // Trial
        startTrial: startTrial,
        isTrialActive: isTrialActive,
        isTrialExpired: isTrialExpired,
        getTrialDaysRemaining: getTrialDaysRemaining,
        getTrialStart: getTrialStart,
        getTrialExpiry: getTrialExpiry,

        // Subscription
        isSubscribed: isSubscribed,
        setSubscription: setSubscription,
        cancelSubscription: cancelSubscription,
        getSubscriptionStatus: getSubscriptionStatus,
        getSubscriptionPlan: getSubscriptionPlan,

        // Auth helpers
        isLoggedIn: isLoggedIn,
        isGuest: isGuest,
        isAdmin: isAdmin,

        // Guest limit (server-authoritative)
        guestId: guestId,
        fetchGuestStatus: fetchGuestStatus,
        trackGuest: trackGuest,
        isGuestBlocked: isGuestBlocked,
        getGuestServerState: function () { return _guestServer; },

        // Constants
        GUEST_TRIAL_SECONDS: GUEST_TRIAL_SECONDS,
        TRIAL_DURATION_MS: TRIAL_DURATION_MS,
    };
})();

// Auto-init
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
        window.AccessControl.init();
    });
} else {
    window.AccessControl.init();
}
