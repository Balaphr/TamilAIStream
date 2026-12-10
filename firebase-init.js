// Firebase Initialization for Tamil AI Stream
// firebaseConfig is loaded globally from firebase-config.js (loaded before this script)
// LAZY INIT: Only initialize Firebase when an auth-related function is actually called.
// This avoids opening persistent connections and downloading SDK data on page load.

let _fbInitialized = false;

// The compat SDKs are not part of the critical rendering path — nothing on the
// home page needs them to draw the layout, list songs or play audio. Pages that
// do need them (login, builder, admin) still include the tags themselves, so the
// loader below is only a fallback for pages that removed the tags to speed up
// first paint. Scripts are chained so firebase-app-compat always evaluates first.
const FIREBASE_SDK_URLS = [
    'https://www.gstatic.com/firebasejs/9.22.0/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/9.22.0/firebase-auth-compat.js',
    'https://www.gstatic.com/firebasejs/9.22.0/firebase-firestore-compat.js',
    'https://www.gstatic.com/firebasejs/9.22.0/firebase-storage-compat.js'
];

let _fbSdkPromise = null;

function _loadFirebaseSdk() {
    if (typeof firebase !== 'undefined') return Promise.resolve();
    if (_fbSdkPromise) return _fbSdkPromise;
    _fbSdkPromise = new Promise(function (resolve) {
        let i = 0;
        const next = function () {
            if (i >= FIREBASE_SDK_URLS.length) { resolve(); return; }
            const s = document.createElement('script');
            s.src = FIREBASE_SDK_URLS[i++];
            s.async = false;
            s.onload = next;
            s.onerror = next;
            document.head.appendChild(s);
        };
        next();
    }).then(function () {
        if (typeof firebase !== 'undefined' && firebase.apps && !firebase.apps.length) {
            try { firebase.initializeApp(firebaseConfig); } catch (e) { /* ignore */ }
        }
        return typeof firebase !== 'undefined';
    });
    return _fbSdkPromise;
}

function _ensureFirebaseInit() {
    if (_fbInitialized) return;
    _fbInitialized = true;
    if (typeof firebase !== 'undefined' && !firebase.apps.length) {
        firebase.initializeApp(firebaseConfig);
    }
}

// Expose globally so login.js / script.js can call it before using firebase.auth()
window.ensureFirebaseInit = _ensureFirebaseInit;
window.loadFirebaseSdk = _loadFirebaseSdk;

// Lazy getter properties — Firebase only initializes when first accessed
Object.defineProperty(window, 'FBAuth', {
    get() { _ensureFirebaseInit(); return typeof firebase !== 'undefined' ? firebase.auth() : null; },
    set(v) { /* allow overwrite */ },
    configurable: true
});
Object.defineProperty(window, 'FBDb', {
    get() { _ensureFirebaseInit(); return typeof firebase !== 'undefined' ? firebase.firestore() : null; },
    set(v) { /* allow overwrite */ },
    configurable: true
});
Object.defineProperty(window, 'FBStorage', {
    get() { _ensureFirebaseInit(); return typeof firebase !== 'undefined' ? firebase.storage() : null; },
    set(v) { /* allow overwrite */ },
    configurable: true
});
