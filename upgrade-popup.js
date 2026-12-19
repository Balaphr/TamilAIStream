'use strict';

// ============================================================================
// upgrade-popup.js — Global Reusable Upgrade/Login Popup System
// ----------------------------------------------------------------------------
// Single popup used everywhere: login gate, trial expiry, upgrade prompts.
// No duplicate popups, no duplicate timers, no repeated API calls.
// ============================================================================

window.UpgradePopup = (function () {
    'use strict';

    var _overlay = null;
    var _visible = false;
    var _dismissCallback = null;
    var _currentReason = null;
    var _signingIn = false; // Sign In clicked: hide silently, never fire dismiss
    var _mandatory = false;  // 90s limit reached: the screen cannot be dismissed
    var _navigating = false; // Sign In already on its way to the login section

    // ─── Styling injection (once) ───
    var _stylesInjected = false;

    function _injectStyles() {
        if (_stylesInjected) return;
        _stylesInjected = true;

        var css = `
/* ─── Upgrade/Login Popup ─── */
.ac-popup-overlay {
    position: fixed;
    inset: 0;
    z-index: 10000;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transition: opacity 0.3s ease;
    pointer-events: none;
}
.ac-popup-overlay.visible {
    opacity: 1;
    pointer-events: auto;
}
.ac-popup {
    background: linear-gradient(145deg, rgba(27, 22, 31, 0.98), rgba(16, 13, 20, 0.98));
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 24px;
    padding: 40px 32px 32px;
    max-width: 420px;
    width: calc(100% - 40px);
    text-align: center;
    box-shadow: 0 24px 80px rgba(0, 0, 0, 0.6), 0 0 40px rgba(255, 121, 95, 0.10);
    transform: translateY(30px) scale(0.95);
    transition: transform 0.35s cubic-bezier(0.4, 0, 0.2, 1);
}
.ac-popup-overlay.visible .ac-popup {
    transform: translateY(0) scale(1);
}
.ac-popup-icon {
    width: 72px;
    height: 72px;
    margin: 0 auto 20px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 32px;
    color: #fff;
}
/* Website theme: the site logo sits on top instead of a colored circle. */
.ac-popup-logo {
    display: flex;
    justify-content: center;
    margin: 0 auto 16px;
}
.ac-popup-logo img {
    width: 64px;
    height: 64px;
    display: block;
    filter: drop-shadow(0 6px 18px rgba(255, 117, 95, 0.35));
    animation: acBrandLogoIn .6s cubic-bezier(.2, .75, .2, 1) both, acBrandLogoFloat 3.6s ease-in-out .6s infinite;
}
@keyframes acBrandLogoIn {
    from { opacity: 0; transform: translate3d(0, 10px, 0) scale(.96); }
    to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
}
@keyframes acBrandLogoFloat {
    0%, 100% { transform: translate3d(0, 0, 0); }
    50% { transform: translate3d(0, -3px, 0); }
}
@media (prefers-reduced-motion: reduce) {
    .ac-popup-logo img { animation: none !important; }
}
.ac-popup-icon.login-icon {
    background: linear-gradient(135deg, #ff795f, #f05ba2);
}
.ac-popup-icon.upgrade-icon {
    background: linear-gradient(135deg, #f59e0b, #d97706);
}
.ac-popup-icon.trial-icon {
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
}
.ac-popup-title {
    font-size: 22px;
    font-weight: 700;
    color: #fff;
    margin: 0 0 12px;
}
.ac-popup-message {
    font-size: 14px;
    color: rgba(255, 255, 255, 0.65);
    line-height: 1.6;
    margin: 0 0 24px;
}
.ac-popup-trial-info {
    background: rgba(255, 121, 95, 0.1);
    border: 1px solid rgba(255, 121, 95, 0.2);
    border-radius: 12px;
    padding: 14px 18px;
    margin-bottom: 20px;
    text-align: left;
}
.ac-popup-trial-info .trial-label {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #ff795f;
    margin-bottom: 6px;
}
.ac-popup-trial-info .trial-detail {
    font-size: 13px;
    color: rgba(255, 255, 255, 0.7);
}
.ac-popup-trial-info .trial-detail strong {
    color: #fff;
}
.ac-popup-features {
    text-align: left;
    margin-bottom: 24px;
}
.ac-popup-features .feature-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 0;
    font-size: 13px;
    color: rgba(255, 255, 255, 0.7);
}
.ac-popup-features .feature-item i {
    color: #ff795f;
    font-size: 12px;
    flex-shrink: 0;
}
.ac-popup-buttons {
    display: flex;
    flex-direction: column;
    gap: 10px;
}
.ac-popup-btn {
    width: 100%;
    padding: 14px 24px;
    border-radius: 14px;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    border: none;
    transition: all 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
}
.ac-popup-btn:active {
    transform: scale(0.97);
}
.ac-popup-btn-primary {
    background: linear-gradient(135deg, #ff795f, #f05ba2);
    color: #fff;
    box-shadow: 0 4px 20px rgba(255, 121, 95, 0.3);
}
.ac-popup-btn-primary:hover {
    box-shadow: 0 6px 28px rgba(255, 121, 95, 0.45);
}
.ac-popup-btn-premium {
    background: linear-gradient(135deg, #f59e0b, #d97706);
    color: #fff;
    box-shadow: 0 4px 20px rgba(245, 158, 11, 0.3);
}
.ac-popup-btn-premium:hover {
    box-shadow: 0 6px 28px rgba(245, 158, 11, 0.45);
}
.ac-popup-btn-secondary {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: rgba(255, 255, 255, 0.7);
}
.ac-popup-btn-secondary:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
}
.ac-popup-btn-guest {
    background: transparent;
    color: rgba(255, 255, 255, 0.45);
    font-size: 13px;
    font-weight: 500;
    padding: 10px;
}
.ac-popup-btn-guest:hover {
    color: rgba(255, 255, 255, 0.7);
}
.ac-popup-close {
    position: absolute;
    top: 16px;
    right: 16px;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.06);
    border: none;
    color: rgba(255, 255, 255, 0.5);
    font-size: 14px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s;
}
.ac-popup-close:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
}
@media (max-width: 480px) {
    .ac-popup {
        padding: 32px 24px 24px;
        border-radius: 20px;
    }
    .ac-popup-title { font-size: 20px; }
}
        `;

        var style = document.createElement('style');
        style.id = 'ac-popup-styles';
        style.textContent = css;
        document.head.appendChild(style);
    }

    // ─── Show Popup ───
    function show(reason, onDismiss, opts) {
        opts = opts || {};
        if (_visible) {
            // Already on screen: a later mandatory request upgrades the current
            // popup in place instead of stacking a second one on top of it.
            if (opts.mandatory) _applyMandatory();
            return;
        }
        // Never trap the user on the sign-in pages themselves: if they have
        // already chosen "Sign In", let them actually sign in. The mandatory
        // block re-appears on the next player page if still blocked.
        var _pn = (window.location.pathname.split('/').pop() || '').toLowerCase();
        if (_pn === 'login.html' || _pn === 'admin-login.html') return;

        _injectStyles();
        _visible = true;
        _currentReason = reason;
        _dismissCallback = onDismiss || null;
        _signingIn = false;
        _navigating = false;
        _mandatory = !!opts.mandatory;

        var isLogin = reason === 'login_required' || reason === 'guest_limit';
        var isExpired = reason === 'trial_expired';
        var isUpgrade = reason === 'upgrade';

        var iconClass = isLogin ? 'login-icon' : (isExpired ? 'trial-icon' : 'upgrade-icon');
        var iconFA = isLogin ? 'fa-user-lock' : (isExpired ? 'fa-clock-rotate-left' : 'fa-crown');

        var title = isLogin ? 'Sign in to Continue' :
                    isExpired ? 'Free Trial Ended' :
                    'Upgrade to Premium';

        var message = isLogin
            ? 'Create a free account to listen without interruptions. You get 1 month of Premium free!'
            : isExpired
            ? 'Your 1-month free trial has ended. Subscribe to Premium to keep enjoying unlimited music.'
            : 'Unlock the full Tamil AI Stream experience with Premium.';

        // The 90s guest preview is over: this screen is a hard stop, so it is
        // labelled and worded as the mandatory sign-in it is.
        if (isLogin && _mandatory) {
            title = 'Sign In to Continue';
            message = 'Your free listening preview has ended. Sign in to keep listening to your favourite Tamil music.';
        }

        // Build trial info section (if logged in and not expired)
        var trialInfoHTML = '';
        if (window.AccessControl && AccessControl.isLoggedIn() && !AccessControl.isGuest()) {
            var days = AccessControl.getTrialDaysRemaining();
            var expiryDate = AccessControl.getTrialExpiry();
            if (days > 0) {
                trialInfoHTML =
                    '<div class="ac-popup-trial-info">' +
                        '<div class="trial-label">Free Trial Active</div>' +
                        '<div class="trial-detail"><strong>' + days + ' day' + (days !== 1 ? 's' : '') + '</strong> remaining' +
                        (expiryDate ? ' — expires ' + new Date(expiryDate).toLocaleDateString() : '') + '</div>' +
                    '</div>';
            } else if (isExpired) {
                trialInfoHTML =
                    '<div class="ac-popup-trial-info" style="border-color:rgba(239,68,68,0.2);background:rgba(239,68,68,0.08);">' +
                        '<div class="trial-label" style="color:#ef4444;">Trial Expired</div>' +
                        '<div class="trial-detail">Your free trial ended on <strong>' +
                        (expiryDate ? new Date(expiryDate).toLocaleDateString() : 'unknown date') + '</strong></div>' +
                    '</div>';
            }
        }

        // Features list
        var featuresHTML =
            '<div class="ac-popup-features">' +
                '<div class="feature-item"><i class="fas fa-check-circle"></i> Unlimited music streaming</div>' +
                '<div class="feature-item"><i class="fas fa-check-circle"></i> Ad-free listening experience</div>' +
                '<div class="feature-item"><i class="fas fa-check-circle"></i> High quality audio (320kbps)</div>' +
                '<div class="feature-item"><i class="fas fa-check-circle"></i> Offline downloads</div>' +
                '<div class="feature-item"><i class="fas fa-check-circle"></i> Exclusive content</div>' +
            '</div>';

        // Buttons. The mandatory screen offers exactly one action: sign in.
        var buttonsHTML = '';
        if (isLogin) {
            buttonsHTML =
                '<button class="ac-popup-btn ac-popup-btn-primary" id="acPopupMainBtn">' +
                    '<i class="fas fa-arrow-right-to-bracket"></i> Sign In to Continue' +
                '</button>' +
                (_mandatory ? '' :
                '<button class="ac-popup-btn ac-popup-btn-guest" id="acPopupGuestBtn">Continue as Guest (30s limit)</button>');
        } else {
            buttonsHTML =
                '<button class="ac-popup-btn ac-popup-btn-premium" id="acPopupMainBtn">' +
                    '<i class="fas fa-crown"></i> Upgrade to Premium — ₹99/month' +
                '</button>' +
                '<button class="ac-popup-btn ac-popup-btn-secondary" id="acPopupLearnBtn">' +
                    '<i class="fas fa-info-circle"></i> Learn More' +
                '</button>';
        }

        _overlay = document.createElement('div');
        _overlay.className = 'ac-popup-overlay';
        _overlay.innerHTML =
            '<div class="ac-popup" style="position:relative;">' +
                (_mandatory ? '' :
                '<button class="ac-popup-close" id="acPopupClose" aria-label="Close"><i class="fas fa-times"></i></button>') +
                (isLogin
                    ? '<div class="ac-popup-logo"><img src="/assets/logo.svg" alt="TamilAI.stream" width="64" height="64"></div>'
                    : '<div class="ac-popup-icon ' + iconClass + '"><i class="fas ' + iconFA + '"></i></div>') +
                '<h3 class="ac-popup-title">' + title + '</h3>' +
                '<p class="ac-popup-message">' + message + '</p>' +
                trialInfoHTML +
                featuresHTML +
                '<div class="ac-popup-buttons">' + buttonsHTML + '</div>' +
            '</div>';

        document.body.appendChild(_overlay);
        requestAnimationFrame(function () { _overlay.classList.add('visible'); });

        // ─── Event Bindings ───
        var closeBtn = _overlay.querySelector('#acPopupClose');
        var mainBtn = _overlay.querySelector('#acPopupMainBtn');
        var guestBtn = _overlay.querySelector('#acPopupGuestBtn');
        var learnBtn = _overlay.querySelector('#acPopupLearnBtn');

        if (closeBtn) closeBtn.addEventListener('click', function () { if (!_mandatory) hide(); });

        if (mainBtn) {
            mainBtn.addEventListener('click', function () {
                if (isLogin) {
                    // One click, one navigation: a second click while the first
                    // is in flight must not re-open the popup or re-enter login.
                    if (_navigating) return;
                    _navigating = true;
                    mainBtn.disabled = true;
                    // Go straight to the login section — hide silently first so
                    // no dismiss/cancel callback can resume playback or
                    // re-trigger the popup while navigation is in flight.
                    _signingIn = true;
                    hide();
                    // Remember the intent across the navigation (bfcache /
                    // back-button safe): the page consumes this on return so
                    // the popup never re-fires immediately after coming back.
                    try { sessionStorage.setItem('tamilai_guest_signin_pending', '1'); } catch (e) {}
                    try { sessionStorage.setItem('tamilai_guest_signin_pending_at', String(Date.now())); } catch (e) {}
                    try { window.dispatchEvent(new CustomEvent('tamilai:signin-clicked')); } catch (e) {}
                    var here = window.location.pathname.split('/').pop() || 'index.html';
                    var redirect = here + window.location.search + window.location.hash;
                    window.location.href = 'login.html?redirect=' + encodeURIComponent(redirect);
                } else {
                    // Show upgrade flow
                    hide();
                    showUpgradeFlow();
                }
            });
        }

        if (guestBtn) {
            guestBtn.addEventListener('click', function () { if (!_mandatory) hide(); });
        }

        if (learnBtn) {
            learnBtn.addEventListener('click', function () {
                hide();
                showUpgradeFlow();
            });
        }

        // Close on overlay click (outside popup)
        _overlay.addEventListener('click', function (e) {
            if (e.target === _overlay) {
                // Only allow close for login popups (guest can dismiss) —
                // never while the mandatory login block is active.
                if (isLogin && !_mandatory) {
                    hide();
                }
            }
        });

        // Escape key
        document.addEventListener('keydown', _handleEsc);
    }

    function _handleEsc(e) {
        if (e.key === 'Escape' && _visible && !_mandatory) {
            hide();
        }
    }

    /* A bfcache restore can bring back a popup that was already torn down:
       drop the stale latch so the next gate can render again. A live
       mandatory overlay is kept exactly as it was - it must not reopen. */
    function _handlePageShow() {
        if (_visible && (!_overlay || !_overlay.parentNode)) {
            _visible = false;
            _mandatory = false;
            _signingIn = false;
            _navigating = false;
            _dismissCallback = null;
            _currentReason = null;
            document.removeEventListener('keydown', _handleEsc);
        }
    }
    window.addEventListener('pageshow', _handlePageShow);

    /* Turn the visible popup into the non-dismissible sign-in screen. */
    function _applyMandatory() {
        _mandatory = true;
        _dismissCallback = null;
        if (!_overlay) return;
        var c = _overlay.querySelector('#acPopupClose');
        if (c) c.remove();
        var g = _overlay.querySelector('#acPopupGuestBtn');
        if (g) g.remove();
        var t = _overlay.querySelector('.ac-popup-title');
        if (t) t.textContent = 'Sign In to Continue';
        var m = _overlay.querySelector('.ac-popup-message');
        if (m) m.textContent = 'Your free listening preview has ended. Sign in to keep listening to your favourite Tamil music.';
    }

    // ─── Hide Popup ───
    function hide() {
        if (!_visible || !_overlay) return;
        _visible = false;
        _mandatory = false;
        _currentReason = null;
        document.removeEventListener('keydown', _handleEsc);

        _overlay.classList.remove('visible');
        var ref = _overlay;
        setTimeout(function () {
            if (ref && ref.parentNode) ref.parentNode.removeChild(ref);
        }, 350);
        _overlay = null;

        if (_signingIn) {
            // User chose Sign In: suppress the dismiss callback entirely
            // (no cancel/resume race) and reset for the next popup.
            _signingIn = false;
            _dismissCallback = null;
        } else if (_dismissCallback) {
            var cb = _dismissCallback;
            _dismissCallback = null;
            cb();
        }
    }

    // ─── Show Upgrade Flow ───
    function showUpgradeFlow() {
        _injectStyles();

        // Try to find the premium page in the SPA
        var premiumPage = document.getElementById('page-premium');
        if (premiumPage) {
            // SPA navigation
            if (typeof window.navigateTo === 'function') {
                window.navigateTo('premium');
            } else if (typeof window.YTMusic !== 'undefined' && typeof YTMusic.navigateTo === 'function') {
                YTMusic.navigateTo('premium');
            } else {
                premiumPage.scrollIntoView({ behavior: 'smooth' });
            }
            return;
        }

        // Fallback: show upgrade popup inline
        showUpgradeInline();
    }

    // ─── Inline Upgrade Modal (fallback) ───
    function showUpgradeInline() {
        if (document.getElementById('acUpgradeModal')) return;

        var modal = document.createElement('div');
        modal.id = 'acUpgradeModal';
        modal.className = 'ac-popup-overlay visible';
        modal.innerHTML =
            '<div class="ac-popup" style="position:relative;max-width:480px;">' +
                '<button class="ac-popup-close" id="acUpgradeClose" aria-label="Close"><i class="fas fa-times"></i></button>' +
                '<div class="ac-popup-icon upgrade-icon"><i class="fas fa-crown"></i></div>' +
                '<h3 class="ac-popup-title">Choose Your Plan</h3>' +
                '<p class="ac-popup-message">Unlock the full Tamil AI Stream experience</p>' +
                '<div class="ac-popup-features">' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> Unlimited music streaming</div>' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> Ad-free listening</div>' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> High quality 320kbps audio</div>' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> Offline downloads</div>' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> Exclusive content</div>' +
                    '<div class="feature-item"><i class="fas fa-check-circle"></i> Unlimited playlists</div>' +
                '</div>' +
                '<div class="ac-popup-buttons">' +
                    '<button class="ac-popup-btn ac-popup-btn-premium" onclick="AccessControl.setSubscription(\'premium\');document.getElementById(\'acUpgradeModal\').remove();if(typeof showToast===\'function\')showToast(\'Premium activated! Enjoy unlimited music.\',\'success\');">' +
                        '<i class="fas fa-crown"></i> Premium — ₹99/month' +
                    '</button>' +
                    '<button class="ac-popup-btn ac-popup-btn-secondary" onclick="document.getElementById(\'acUpgradeModal\').remove();">' +
                        'Maybe Later' +
                    '</button>' +
                '</div>' +
            '</div>';

        document.body.appendChild(modal);

        var closeBtn = modal.querySelector('#acUpgradeClose');
        if (closeBtn) {
            closeBtn.addEventListener('click', function () { modal.remove(); });
        }
        modal.addEventListener('click', function (e) {
            if (e.target === modal) modal.remove();
        });
    }

    // ─── Show Login Popup (shortcut) ───
    function showLoginPopup(onDismiss) {
        show('login_required', onDismiss);
    }

    /* ─── Mandatory Login (guest limit reached) ───
       Identical design to the login popup, but NOT dismissible: no Close
       button, no "Continue as Guest", overlay click and Escape are ignored.
       Used when the server-side guest record reaches the final stage. */
    function showMandatoryLogin() {
        if (_visible && _overlay) {
            // Already showing (possibly dismissible): convert in place so the
            // listener never sees two stacked screens.
            _applyMandatory();
            return;
        }
        if (_visible) return;
        show('login_required', null, { mandatory: true });
    }

    /* True while the non-dismissible 90s sign-in screen is on screen. */
    function isMandatory() { return _visible && _mandatory; }

    // ─── Show Trial Expired Popup (shortcut) ───
    function showTrialExpiredPopup(onDismiss) {
        show('trial_expired', onDismiss);
    }

    // ─── Show Upgrade Prompt (shortcut) ───
    function showUpgradePopup(onDismiss) {
        show('upgrade', onDismiss);
    }

    // ─── Public API ───
    return {
        show: show,
        hide: hide,
        showUpgradeFlow: showUpgradeFlow,
        showLoginPopup: showLoginPopup,
        showMandatoryLogin: showMandatoryLogin,
        showTrialExpiredPopup: showTrialExpiredPopup,
        showUpgradePopup: showUpgradePopup,
        isMandatory: isMandatory,
        isVisible: function () { return _visible; },
    };
})();
