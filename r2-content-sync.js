(function (global) {
    'use strict';

    const DEFAULT_MANIFEST_VERSION = 1;
    const SYNC_LOCK_KEY = 'tamilAIStream_syncLock';
    const SYNC_LOCK_TIMEOUT = 10000; // 10 seconds
    const SYNC_EVENT = 'tamilAIStream-content-synced';

    function readLocalStorage(key, fallback = null) {
        try {
            const value = global.localStorage?.getItem(key);
            return value === null ? fallback : JSON.parse(value);
        } catch (error) {
            return fallback;
        }
    }

    function writeLocalStorage(key, value) {
        try {
            /* Skip write if value is identical — saves CPU and avoids
               triggering the 'storage' event + DataStore invalidation
               for data that hasn't changed. */
            const existing = global.localStorage?.getItem(key);
            const incoming = JSON.stringify(value);
            if (existing === incoming) return;
            global.localStorage?.setItem(key, incoming);
        } catch (error) {
            // Ignore storage errors in non-browser contexts.
        }
    }

    // Safely invoke an optional DataStore getter. Never throws.
    function safeGet(getter, fallback) {
        try {
            if (typeof getter === 'function') {
                const value = getter();
                return value === undefined || value === null ? fallback : value;
            }
        } catch (error) {
            // fall through to fallback
        }
        return fallback;
    }

    // Determine whether the current page is a WRITER (Builder/Admin) or a
    // READER (live site). Writers push changes to R2; readers only consume.
    function isWriterPage() {
        try {
            const path = global.location?.pathname || global.location?.href || '';
            return /(builder|admin)(-|\.|\/|$)/i.test(path) && /\.html/i.test(path);
        } catch (e) {
            return false;
        }
    }

    function buildContentPayload() {
        const payload = {
            version: DEFAULT_MANIFEST_VERSION,
            updatedAt: new Date().toISOString(),
            data: {}
        };

        const hasDataStore = typeof global.DataStore !== 'undefined' && global.DataStore;
        if (hasDataStore) {
            payload.data = {
                songs: safeGet(global.DataStore.getSongs?.bind(global.DataStore), []),
                stations: safeGet(global.DataStore.getStations?.bind(global.DataStore), []),
                categories: safeGet(global.DataStore.getCategories?.bind(global.DataStore), []),
                featured: safeGet(global.DataStore.getFeatured?.bind(global.DataStore), []),
                trending: safeGet(global.DataStore.getTrending?.bind(global.DataStore), []),
                artistHits: safeGet(global.DataStore.getArtistHits?.bind(global.DataStore), []),
                quotes: safeGet(global.DataStore.getQuotes?.bind(global.DataStore), []),
                siteSettings: safeGet(global.DataStore.getSiteSettings?.bind(global.DataStore), {}),
                layout: safeGet(global.DataStore.getLayout?.bind(global.DataStore), []),
                images: safeGet(global.DataStore.getImages?.bind(global.DataStore), []),
                moviesCollections: safeGet(global.DataStore.getMoviesCollections?.bind(global.DataStore), []),
                yearlyCollections: safeGet(global.DataStore.getYearlyCollections?.bind(global.DataStore), []),
                latestCollections: safeGet(global.DataStore.getLatestCollections?.bind(global.DataStore), []),
                musicCollections: safeGet(global.DataStore.getMusicCollections?.bind(global.DataStore), []),
                advertisements: safeGet(global.DataStore.getAdvertisements?.bind(global.DataStore), []),
                moods: safeGet(global.DataStore.getMoods?.bind(global.DataStore), []),
                aiRadio: safeGet(global.DataStore.getAIRadio?.bind(global.DataStore), []),
                notifications: safeGet(global.DataStore.getNotifications?.bind(global.DataStore), []),
                splash: safeGet(global.DataStore.getSplash?.bind(global.DataStore), {}),
                playerPrefs: safeGet(global.DataStore.getPlayerPrefs?.bind(global.DataStore), {}),
                navigation: safeGet(global.DataStore.getNavigation?.bind(global.DataStore), {}),
                sectionsOrder: safeGet(global.DataStore.getSectionsOrder?.bind(global.DataStore), []),
                sectionSettings: safeGet(global.DataStore.getSectionSettings?.bind(global.DataStore), {}),
                logoSettings: safeGet(global.DataStore.getLogoSettings?.bind(global.DataStore), {}),
                entranceLogo: safeGet(global.DataStore.getEntranceLogo?.bind(global.DataStore), {}),
                miniPlayerSettings: safeGet(global.DataStore.getMiniPlayerSettings?.bind(global.DataStore), {}),
                news: safeGet(global.DataStore.getNews?.bind(global.DataStore), []),
                deletedIds: safeGet(global.DataStore.getDeletedIds?.bind(global.DataStore), {}),
                trash: safeGet(global.DataStore.getTrash?.bind(global.DataStore), []),
                songsCollections: safeGet(global.DataStore.getSongsCollections?.bind(global.DataStore), { left: [], right: [], settings: {} }),
                upcomingReleases: safeGet(global.DataStore.getUpcomingReleases?.bind(global.DataStore), []),
                newAlbums: safeGet(global.DataStore.getNewAlbums?.bind(global.DataStore), []),
                veOverrides: readLocalStorage('tamilAIStream_veOverrides', null)
            };
            return payload;
        }

        payload.data = {
            songs: readLocalStorage('tamilAIStream_songs', []),
            stations: readLocalStorage('tamilAIStream_stations', []),
            categories: readLocalStorage('tamilAIStream_categories', []),
            featured: readLocalStorage('tamilAIStream_featured', []),
            trending: readLocalStorage('tamilAIStream_trending', []),
            artistHits: readLocalStorage('tamilAIStream_artistHits', []),
            quotes: readLocalStorage('tamilAIStream_quotes', []),
            siteSettings: readLocalStorage('tamilAIStream_siteSettings', {}),
            layout: readLocalStorage('websiteLayout', []),
            images: readLocalStorage('tamilAIStream_images', []),
            moviesCollections: readLocalStorage('tamilAIStream_moviesCollections', []),
            yearlyCollections: readLocalStorage('tamilAIStream_yearlyCollections', []),
            latestCollections: readLocalStorage('tamilAIStream_latestCollections', []),
            musicCollections: readLocalStorage('tamilAIStream_musicCollections', []),
            advertisements: readLocalStorage('tamilAIStream_advertisements', []),
            moods: readLocalStorage('tamilAIStream_moods', []),
            aiRadio: readLocalStorage('tamilAIStream_aiRadio', []),
            notifications: readLocalStorage('tamilAIStream_notifications', []),
            splash: readLocalStorage('tamilAIStream_splash', {}),
            playerPrefs: readLocalStorage('tamilAIStream_playerPrefs', {}),
            navigation: readLocalStorage('tamilAIStream_navigation', {}),
            sectionsOrder: readLocalStorage('tamilAIStream_sectionsOrder', []),
            sectionSettings: readLocalStorage('tamilAIStream_sectionSettings', {}),
            logoSettings: readLocalStorage('tamilAIStream_logoSettings', {}),
            entranceLogo: readLocalStorage('tamilAIStream_entranceLogo', {}),
            miniPlayerSettings: readLocalStorage('tamilAIStream_miniPlayerSettings', {}),
            news: readLocalStorage('tamilAIStream_news', []),
            deletedIds: readLocalStorage('tamilAIStream_deletedIds', {}),
            trash: readLocalStorage('tamilAIStream_trash', []),
            songsCollections: readLocalStorage('tamilAIStream_songsCollections', { left: [], right: [], settings: {} }),
            upcomingReleases: readLocalStorage('tamilAIStream_upcomingReleases', []),
            newAlbums: readLocalStorage('tamilAIStream_newAlbums', []),
            veOverrides: readLocalStorage('tamilAIStream_veOverrides', null)
        };

        return payload;
    }

    // Merge remote (R2) content into local state.
    // - Remote (R2) is ALWAYS the single source of truth for shared content.
    // - On WRITER pages we also keep local-only items (songs/changes that were
    //   authored on this device but not yet pushed) so nothing is lost.
    // - User-specific content (liked/playlists/history/queue/settings) is
    //   local-first so personal preferences are preserved.
    function mergePayloads(localPayload, remotePayload, isWriter = isWriterPage()) {
        const mergedData = {};
        const localData = localPayload?.data || {};
        const remoteData = remotePayload?.data || {};
        const keys = Object.keys({ ...localData, ...remoteData });

        const localTime = localPayload?.updatedAt ? new Date(localPayload.updatedAt).getTime() : 0;
        const remoteTime = remotePayload?.updatedAt ? new Date(remotePayload.updatedAt).getTime() : 0;

        const sharedKeys = ['songs', 'stations', 'categories', 'featured', 'trending', 'artistHits', 'quotes', 'siteSettings', 'layout', 'images', 'moods', 'aiRadio', 'notifications', 'splash', 'playerPrefs', 'navigation', 'sectionsOrder', 'sectionSettings', 'logoSettings', 'entranceLogo', 'miniPlayerSettings', 'moviesCollections', 'yearlyCollections', 'latestCollections', 'musicCollections', 'advertisements', 'news', 'deletedIds', 'trash', 'songsCollections', 'upcomingReleases', 'newAlbums', 'veOverrides'];
        const userKeys = ['likedSongs', 'playlists', 'history', 'queue', 'settings'];

        keys.forEach((key) => {
            const remoteValue = remoteData[key];
            const localValue = localData[key];

            if (sharedKeys.includes(key)) {
                // CRITICAL FIX: deletedIds and trash must be deep-merged so that
                // deletions from multiple devices are all preserved.
                if (key === 'deletedIds') {
                    const merged = {};
                    const allTypes = new Set([...Object.keys(localValue || {}), ...Object.keys(remoteValue || {})]);
                    allTypes.forEach(type => {
                        const localIds = Array.isArray(localValue?.[type]) ? localValue[type] : [];
                        const remoteIds = Array.isArray(remoteValue?.[type]) ? remoteValue[type] : [];
                        merged[type] = [...new Set([...localIds, ...remoteIds])];
                    });
                    mergedData[key] = merged;
                } else if (key === 'trash') {
                    // Union-merge trash by _originalId + _trashType
                    const trashMap = new Map();
                    const addTrash = (arr) => {
                        if (!Array.isArray(arr)) return;
                        arr.forEach(item => {
                            if (item && item._originalId && item._trashType) {
                                const tKey = item._trashType + ':' + item._originalId;
                                if (!trashMap.has(tKey)) trashMap.set(tKey, item);
                            }
                        });
                    };
                    addTrash(remoteValue);
                    addTrash(localValue);
                    mergedData[key] = Array.from(trashMap.values());
                } else if (Array.isArray(remoteValue)) {
                    // Remote arrays carry authoritative items by ID.
                    const mergedMap = new Map();
                    remoteValue.forEach(item => {
                        if (item && item.id !== undefined && item.id !== null) mergedMap.set(item.id, item);
                    });
                    // Writers may hold local-only items (new additions not yet pushed).
                    // Writers also hold LOCAL updates (e.g. thumbnails) that haven't
                    // been synced to R2 yet. For items present in BOTH local and
                    // remote, merge them with local taking priority for fields
                    // that remote left empty — this prevents losing Builder-only
                    // data (like station thumbnails) when pulling from R2.
                    if (isWriter && Array.isArray(localValue)) {
                        localValue.forEach(item => {
                            if (item && item.id !== undefined && item.id !== null) {
                                const existing = mergedMap.get(item.id);
                                if (existing) {
                                    // Merge: remote base + local overrides for empty fields
                                    const merged = { ...existing };
                                    Object.keys(item).forEach(k => {
                                        if (k === 'id') return;
                                        const localVal = item[k];
                                        const remoteVal = existing[k];
                                        // Keep local value if remote is empty/null/undefined
                                        // but local has a value — this preserves thumbnails,
                                        // listeners, and other Builder-set fields.
                                        if (localVal && (!remoteVal || remoteVal === '' || remoteVal === null || remoteVal === undefined)) {
                                            merged[k] = localVal;
                                        }
                                    });
                                    mergedMap.set(item.id, merged);
                                } else {
                                    mergedMap.set(item.id, item);
                                }
                            }
                        });
                    }
                    // If remote is empty but local has items, preserve local.
                    // This prevents seeded defaults (e.g. stations) from being lost
                    // when the R2 manifest has an empty array for this key.
                    if (mergedMap.size === 0 && Array.isArray(localValue) && localValue.length > 0) {
                        mergedData[key] = localValue;
                    } else {
                        mergedData[key] = Array.from(mergedMap.values());
                    }
                } else if (Array.isArray(localValue) && localValue.length > 0 && isWriter) {
                    mergedData[key] = localValue;
                } else if (key === 'veOverrides') {
                    // VE overrides: keep the freshest version.
                    // On writer pages (Builder/Admin), local edits always win
                    // because they represent the most recent authoring session.
                    const localTs = localValue?.timestamp || 0;
                    const remoteTs = remoteValue?.timestamp || 0;
                    const localHasContent = localValue && (
                        (localValue.sectionStates && localValue.sectionStates.length > 0) ||
                        (localValue.overrides && Object.keys(localValue.overrides).length > 0)
                    );
                    const remoteHasContent = remoteValue && (
                        (remoteValue.sectionStates && remoteValue.sectionStates.length > 0) ||
                        (remoteValue.overrides && Object.keys(remoteValue.overrides).length > 0)
                    );
                    // Writer pages always keep their local VE edits (fresh authoring)
                    if (isWriter && localHasContent) {
                        mergedData[key] = localValue;
                    } else if (localHasContent && !remoteHasContent) {
                        mergedData[key] = localValue;
                    } else if (remoteHasContent && !localHasContent) {
                        mergedData[key] = remoteValue;
                    } else if (localTs >= remoteTs && localValue) {
                        mergedData[key] = localValue;
                    } else if (remoteValue) {
                        mergedData[key] = remoteValue;
                    } else {
                        mergedData[key] = localValue || remoteValue || null;
                    }
                } else if (remoteValue !== undefined && remoteValue !== null) {
                    mergedData[key] = remoteValue;
                } else if (localValue !== undefined && localValue !== null) {
                    mergedData[key] = localValue;
                } else {
                    mergedData[key] = Array.isArray(remoteValue) ? [] : {};
                }
            } else if (userKeys.includes(key)) {
                // User-specific content: newer timestamp wins
                const remoteIsNewer = remoteTime > localTime;
                if (Array.isArray(remoteValue) && Array.isArray(localValue)) {
                    mergedData[key] = remoteIsNewer ? remoteValue : localValue;
                } else if (Array.isArray(localValue)) {
                    mergedData[key] = remoteIsNewer && remoteValue !== undefined ? remoteValue : localValue;
                } else if (Array.isArray(remoteValue)) {
                    mergedData[key] = remoteIsNewer ? remoteValue : (localValue !== undefined ? localValue : remoteValue);
                } else if (localValue && typeof localValue === 'object' && !Array.isArray(localValue)) {
                    if (remoteIsNewer) {
                        mergedData[key] = { ...(localValue || {}), ...(remoteValue || {}) };
                    } else {
                        mergedData[key] = { ...(remoteValue || {}), ...(localValue || {}) };
                    }
                } else {
                    mergedData[key] = remoteIsNewer
                        ? (remoteValue !== undefined ? remoteValue : localValue)
                        : (localValue !== undefined ? localValue : remoteValue);
                }
            } else {
                // Default: newer wins
                const remoteIsNewer = remoteTime > localTime;
                mergedData[key] = remoteIsNewer
                    ? (remoteValue !== undefined ? remoteValue : localValue)
                    : (localValue !== undefined ? localValue : remoteValue);
            }
        });

        return {
            version: remotePayload?.version || localPayload?.version || DEFAULT_MANIFEST_VERSION,
            updatedAt: remotePayload?.updatedAt || new Date().toISOString(),
            data: mergedData
        };
    }

    // After merging, strip out items whose IDs are in the local deletedIds list.
    // This ensures that items deleted in the Builder stay deleted even when the
    // remote manifest still contains them.
    function applyDeletedIdsFilter(payload) {
        if (typeof global.DataStore === 'undefined' || !global.DataStore) return payload;
        try {
            const deletedIds = global.DataStore.getDeletedIds ? global.DataStore.getDeletedIds() : {};
            if (!deletedIds || typeof deletedIds !== 'object') return payload;

            const data = payload?.data || {};
            const typeMap = {
                songs: 'songs',
                stations: 'stations',
                categories: 'categories',
                featured: 'featured',
                trending: 'trending',
                artistHits: 'artistHits',
                quotes: 'quotes',
                moods: 'moods',
                aiRadio: 'aiRadio',
                notifications: 'notifications',
                images: 'images',
                moviesCollections: 'moviesCollections',
                yearlyCollections: 'yearlyCollections',
                latestCollections: 'latestCollections',
                musicCollections: 'musicCollections',
                advertisements: 'advertisements',
                upcomingReleases: 'upcomingReleases',
                news: 'news'
            };

            let changed = false;
            for (const [dataKey, typeKey] of Object.entries(typeMap)) {
                const ids = deletedIds[typeKey];
                if (Array.isArray(ids) && ids.length > 0 && Array.isArray(data[dataKey])) {
                    const before = data[dataKey].length;
                    data[dataKey] = data[dataKey].filter(item => item && !ids.includes(item.id));
                    if (data[dataKey].length !== before) changed = true;
                }
            }
            if (changed) {
                payload.data = data;
            }
        } catch (e) {
            // ignore errors in deleted-IDs filtering
        }
        return payload;
    }

    function persistLocalContent(payload) {
        const data = payload?.data || {};

        if (typeof global.DataStore !== 'undefined' && global.DataStore) {
            const setters = {
                setSongs: data.songs || [],
                setStations: data.stations || [],
                setCategories: data.categories || [],
                setFeatured: data.featured || [],
                setTrending: data.trending || [],
                setArtistHits: data.artistHits || [],
                setQuotes: data.quotes || [],
                setSiteSettings: data.siteSettings || {},
                setLayout: data.layout || [],
                setImages: data.images || [],
                setMoviesCollections: data.moviesCollections || [],
                setYearlyCollections: data.yearlyCollections || [],
                setLatestCollections: data.latestCollections || [],
                setMusicCollections: data.musicCollections || [],
                setAdvertisements: data.advertisements || [],
                setMoods: data.moods || [],
                setAIRadio: data.aiRadio || [],
                setNotifications: data.notifications || [],
                setSplash: data.splash || {},
                setPlayerPrefs: data.playerPrefs || {},
                setNavigation: data.navigation || {},
                setSectionsOrder: data.sectionsOrder || [],
                setSectionSettings: data.sectionSettings || {},
                setMiniPlayerSettings: data.miniPlayerSettings || {},
                setPlaylists: data.playlists || [],
                setLikedSongs: data.likedSongs || [],
                setHistory: data.history || [],
                setQueue: data.queue || [],
                setYTSettings: data.settings || {},
                setNews: data.news || [],
                setDeletedIds: data.deletedIds || {},
                setTrash: data.trash || [],
                setSongsCollections: data.songsCollections || { left: [], right: [], settings: {} },
                setUpcomingReleases: data.upcomingReleases || [],
                setNewAlbums: data.newAlbums || []
            };
            Object.entries(setters).forEach(([method, value]) => {
                if (typeof global.DataStore[method] === 'function') {
                    try { global.DataStore[method](value); } catch (e) { /* ignore */ }
                }
            });
        }

        writeLocalStorage('tamilAIStream_songs', data.songs || []);
        writeLocalStorage('tamilAIStream_stations', data.stations || []);
        writeLocalStorage('tamilAIStream_categories', data.categories || []);
        writeLocalStorage('tamilAIStream_featured', data.featured || []);
        writeLocalStorage('tamilAIStream_trending', data.trending || []);
        writeLocalStorage('tamilAIStream_artistHits', data.artistHits || []);
        writeLocalStorage('tamilAIStream_quotes', data.quotes || []);
        writeLocalStorage('tamilAIStream_siteSettings', data.siteSettings || {});
        writeLocalStorage('websiteLayout', data.layout || []);
        writeLocalStorage('tamilAIStream_images', data.images || []);
        writeLocalStorage('tamilAIStream_moviesCollections', data.moviesCollections || []);
        writeLocalStorage('tamilAIStream_yearlyCollections', data.yearlyCollections || []);
        writeLocalStorage('tamilAIStream_latestCollections', data.latestCollections || []);
        writeLocalStorage('tamilAIStream_musicCollections', data.musicCollections || []);
        writeLocalStorage('tamilAIStream_advertisements', data.advertisements || []);
        writeLocalStorage('tamilAIStream_moods', data.moods || []);
        writeLocalStorage('tamilAIStream_aiRadio', data.aiRadio || []);
        writeLocalStorage('tamilAIStream_notifications', data.notifications || []);
        writeLocalStorage('tamilAIStream_splash', data.splash || {});
        writeLocalStorage('tamilAIStream_playerPrefs', data.playerPrefs || {});
        writeLocalStorage('tamilAIStream_navigation', data.navigation || {});
        writeLocalStorage('tamilAIStream_sectionsOrder', data.sectionsOrder || []);
        writeLocalStorage('tamilAIStream_sectionSettings', data.sectionSettings || {});
        writeLocalStorage('tamilAIStream_logoSettings', data.logoSettings || {});
        writeLocalStorage('tamilAIStream_entranceLogo', data.entranceLogo || {});
        writeLocalStorage('tamilAIStream_miniPlayerSettings', data.miniPlayerSettings || {});
        writeLocalStorage('ytm_playlists', data.playlists || []);
        writeLocalStorage('ytm_likedSongs', data.likedSongs || []);
        writeLocalStorage('ytm_history', data.history || []);
        writeLocalStorage('ytm_queue', data.queue || []);
        writeLocalStorage('ytm_settings', data.settings || {});
        writeLocalStorage('tamilAIStream_news', data.news || []);
        writeLocalStorage('tamilAIStream_deletedIds', data.deletedIds || {});
        writeLocalStorage('tamilAIStream_trash', data.trash || []);
        writeLocalStorage('tamilAIStream_songsCollections', data.songsCollections || { left: [], right: [], settings: {} });
        writeLocalStorage('tamilAIStream_upcomingReleases', data.upcomingReleases || []);
        writeLocalStorage('tamilAIStream_newAlbums', data.newAlbums || []);
        if (data.veOverrides) {
            writeLocalStorage('tamilAIStream_veOverrides', data.veOverrides);
        }
        writeLocalStorage('tamilAIStream_lastSyncedAt', payload?.updatedAt || new Date().toISOString());

        /* Invalidate DataStore in-memory caches so re-renders pick up
           the freshly-persisted data on next read. */
        try {
            if (typeof global.DataStore?.invalidateAll === 'function') {
                global.DataStore.invalidateAll();
            }
        } catch (_) { /* ignore */ }
    }

    let _lastEtag = '';
    let _lastRemoteUpdatedAt = '';
    async function loadRemoteContent() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const headers = { 'Accept': 'application/json' };
            // Conditional request: only download if content actually changed
            if (_lastRemoteUpdatedAt) {
                headers['If-None-Match'] = _lastEtag || _lastRemoteUpdatedAt;
            }
            const response = await fetch('/api/manifest', {
                cache: 'default',
                headers,
                signal: controller.signal
            });
            // 304 Not Modified — no data transfer needed
            if (response.status === 304) {
                return null;
            }
            if (!response.ok) {
                throw new Error(`Manifest fetch failed with status ${response.status}`);
            }
            _lastEtag = response.headers.get('etag') || '';
            const data = await response.json();
            if (data?.updatedAt) _lastRemoteUpdatedAt = data.updatedAt;
            return data;
        } finally {
            clearTimeout(timer);
        }
    }

    async function uploadManifest(payload) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 20000);
            let response;
            try {
                const adminToken = (function() {
                    try {
                        const s = localStorage.getItem('adminSession');
                        if (s) { const d = JSON.parse(s); if (d.token && d.verified && d.expiry > Date.now()) return d.token; }
                    } catch(e) {}
                    return null;
                })();
                const headers = { 'Content-Type': 'application/json' };
                if (adminToken) headers['Authorization'] = 'Bearer ' + adminToken;
                response = await fetch('/api/manifest', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timer);
            }

            if (!response.ok) {
                throw new Error(`Manifest upload failed with status ${response.status}`);
            }

            const result = await response.json();
            return result.success ? payload.updatedAt : null;
        } catch (error) {
            if (error.name === 'AbortError') {
                console.warn('[ContentSync] Manifest upload timed out');
            } else {
                console.warn('Content manifest upload failed:', error);
            }
            return null;
        }
    }

    async function uploadToStaging(payload) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 20000);
            let response;
            try {
                const adminToken = (function() {
                    try {
                        const s = localStorage.getItem('adminSession');
                        if (s) { const d = JSON.parse(s); if (d.token && d.verified && d.expiry > Date.now()) return d.token; }
                    } catch(e) {}
                    return null;
                })();
                const headers = { 'Content-Type': 'application/json' };
                if (adminToken) headers['Authorization'] = 'Bearer ' + adminToken;
                response = await fetch('/api/staging', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timer);
            }
            if (!response.ok) {
                throw new Error(`Staging upload failed with status ${response.status}`);
            }
            const result = await response.json();
            return result.success ? result.savedAt : null;
        } catch (error) {
            console.warn('Staging manifest upload failed:', error);
            return null;
        }
    }

    // Simple lock to prevent concurrent syncs
    function acquireSyncLock() {
        const now = Date.now();
        const lockTime = readLocalStorage(SYNC_LOCK_KEY, 0);
        if (now - lockTime < SYNC_LOCK_TIMEOUT) {
            return false; // Another sync is in progress
        }
        writeLocalStorage(SYNC_LOCK_KEY, now);
        return true;
    }

    function releaseSyncLock() {
        writeLocalStorage(SYNC_LOCK_KEY, 0);
    }

    // Notify every open page (same browser tab + other windows of this origin)
    // that shared content has changed.
    // Simple hash of the last-notified content to avoid re-firing events when
    // nothing actually changed. Only a fast string comparison is needed.
    let _lastNotifiedHash = '';
    function _hashPayload(payload) {
        try { return JSON.stringify(payload?.data || {}); } catch (e) { return ''; }
    }

    function notifyContentChanged() {
        const currentPayload = buildContentPayload();
        const hash = _hashPayload(currentPayload);
        if (hash === _lastNotifiedHash) return; // no real change
        _lastNotifiedHash = hash;

        try {
            global.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { timestamp: Date.now() } }));
            global.dispatchEvent(new CustomEvent('storage-sync', { detail: { timestamp: Date.now() } }));
            global.dispatchEvent(new CustomEvent('premium-sections-sync', { detail: { timestamp: Date.now() } }));
        } catch (e) { /* ignore */ }

        try {
            writeLocalStorage('tamilAIStream_lastSyncedAt', new Date().toISOString());
        } catch (e) { /* ignore */ }
    }

    // ------------------------------------------------------------------
    // Pull the manifest from R2 and apply it as the shared source of truth.
    // On reader pages remote shared content completely replaces local shared
    // content. On writer (Builder/Admin) pages local-only items are preserved
    // and the merged result is pushed back so all devices stay in sync.
    // ------------------------------------------------------------------
    async function pullAndApply(forcePushBack = false) {
        const localPayload = buildContentPayload();
        let remotePayload = null;
        try {
            remotePayload = await loadRemoteContent();
        } catch (error) {
            console.warn('R2 manifest unavailable, keeping local data:', error);
            return { payload: localPayload, source: 'local', changed: false };
        }

        // 304 Not Modified — remote is unchanged. NEVER touch local content.
        if (remotePayload === null || remotePayload === undefined) {
            return { payload: localPayload, source: 'local', changed: false };
        }

        const hasRemoteData = remotePayload && remotePayload.data &&
            Object.keys(remotePayload.data).length > 0 &&
            (Array.isArray(remotePayload.data.songs) ? remotePayload.data.songs.length > 0 : false);

        if (!hasRemoteData) {
            // Remote has never been seeded. Writers seed directly to production.
            if (isWriterPage() || forcePushBack) {
                localPayload.updatedAt = new Date().toISOString();
                await uploadManifest(localPayload);
                persistLocalContent(localPayload);
                return { payload: localPayload, source: 'seeded', changed: true };
            }
            const localSongCount = Array.isArray(localPayload.data.songs) ? localPayload.data.songs.length : 0;
            if (localSongCount > 0) {
                return { payload: localPayload, source: 'local', changed: false };
            }
            const empty = { ...localPayload, data: { ...localPayload.data, songs: [] } };
            persistLocalContent(empty);
            return { payload: empty, source: 'empty', changed: true };
        }

        const isWriter = isWriterPage() || forcePushBack;
        const mergedPayload = mergePayloads(localPayload, remotePayload, isWriter);
        applyDeletedIdsFilter(mergedPayload);
        persistLocalContent(mergedPayload);

        // Writers push merged state directly to production.
        if (isWriter) {
            mergedPayload.updatedAt = new Date().toISOString();
            await uploadManifest(mergedPayload);
        }

        return { payload: mergedPayload, source: 'remote', changed: true, remoteChanged: remotePayload.updatedAt !== localPayload.updatedAt };
    }

    async function bootstrapSharedContent() {
        const result = await pullAndApply(false);
        if (result.changed) {
            notifyContentChanged();
        }
        return result.payload;
    }

    async function syncCurrentState() {
        if (!acquireSyncLock()) {
            return { payload: null, remoteUrl: null, skipped: true };
        }

        try {
            const payload = buildContentPayload();
            applyDeletedIdsFilter(payload);

            // DIRECT DEPLOY: Builder writes go straight to production.
            // No staging step — changes appear on the live site immediately.
            payload.updatedAt = new Date().toISOString();
            const savedAt = await uploadManifest(payload);
            persistLocalContent(payload);
            notifyContentChanged();

            return { payload, remoteUrl: null, savedAt };
        } finally {
            releaseSyncLock();
        }
    }

    // ------------------------------------------------------------------
    // Real-time cross-device synchronization
    // Polls the R2 manifest and re-applies it when it changes. Used by the
    // live site so an upload from the Builder on ANY device shows up here.
    // ------------------------------------------------------------------
    let _syncTimer = null;
    let _onSyncCallbacks = [];

    function onSync(callback) {
        if (typeof callback === 'function') {
            _onSyncCallbacks.push(callback);
        }
    }

    function _emitCallbacks(result) {
        _onSyncCallbacks.forEach(cb => {
            try { cb(result); } catch (e) { /* ignore */ }
        });
    }

    async function pollForChanges() {
        try {
            const remotePayload = await loadRemoteContent();
            // null means 304 Not Modified — nothing to do
            if (!remotePayload) return null;
            if (!remotePayload.updatedAt) return null;
            const localUpdatedAt = readLocalStorage('tamilAIStream_lastSyncedAt', '');
            if (remotePayload.updatedAt === localUpdatedAt) {
                return null; // nothing new
            }
            const localPayload = buildContentPayload();
            const isWriter = isWriterPage();
            const mergedPayload = mergePayloads(localPayload, remotePayload, isWriter);
            applyDeletedIdsFilter(mergedPayload);
            persistLocalContent(mergedPayload);
            writeLocalStorage('tamilAIStream_lastSyncedAt', remotePayload.updatedAt);
            notifyContentChanged();
            _emitCallbacks({ payload: mergedPayload, source: 'remote', changed: true });
            return mergedPayload;
        } catch (e) {
            console.warn('[ContentSync] poll failed:', e);
            return null;
        }
    }

    function startSyncing(intervalMs = 600000) {
        if (_syncTimer) return;
        _syncTimer = setInterval(() => {
            if (!document.hidden) pollForChanges();
        }, intervalMs);
    }

    function stopSyncing() {
        if (_syncTimer) {
            clearInterval(_syncTimer);
            _syncTimer = null;
        }
    }

    // ------------------------------------------------------------------
    // R2 media discovery — import existing Cloudflare R2 uploads into the
    // local content store so previously uploaded songs are never lost.
    // Idempotent: matches by R2 key/audio URL, never creates duplicates.
    // ------------------------------------------------------------------
    function hashCode(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) {
            h = ((h << 5) - h + str.charCodeAt(i)) | 0;
        }
        return Math.abs(h).toString(36);
    }

    function cleanTitleFromKey(key) {
        const base = key.split('/').pop() || key;
        const withoutExt = base.replace(/\.[^.]+$/, '');
        const withoutTs = withoutExt.replace(/^\d{10,}-?/, '');
        return (withoutTs || withoutExt).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
    }

    function keyFromUrl(url) {
        if (!url) return '';
        const m = /\/api\/media\/(.+)$/.exec(String(url));
        if (m) {
            try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
        }
        return '';
    }

    // Build a public URL for an R2 key (keeps folder separators, encodes segments).
    function r2PublicUrl(key) {
        const encoded = String(key).split('/').map((seg) => encodeURIComponent(seg)).join('/');
        return '/api/media/' + encoded;
    }

    // List objects in the R2 bucket under a prefix (paginated via cursors).
    // Accepts an optional onProgress(percent, message) callback for UI updates.
    async function listR2Objects(prefix = '', limit = 200, onProgress = null) {
        const objects = [];
        try {
            let cursor = undefined;
            let page = 0;
            do {
                page++;
                if (onProgress) onProgress(null, 'Scanning R2' + (prefix ? ' [' + prefix + ']' : '') + ' — page ' + page + '…');
                const params = new URLSearchParams();
                if (prefix) params.set('prefix', prefix);
                params.set('limit', String(limit));
                if (cursor) params.set('cursor', cursor);

                // 15-second timeout per page so the UI never hangs
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 15000);
                let response;
                try {
                    response = await fetch('/api/media/list?' + params.toString(), {
                        cache: 'no-store',
                        signal: controller.signal
                    });
                } finally {
                    clearTimeout(timer);
                }
                if (!response.ok) throw new Error('R2 list failed with status ' + response.status);
                const data = await response.json();
                if (Array.isArray(data.objects)) objects.push(...data.objects);
                cursor = data.truncated && data.cursor ? data.cursor : undefined;
            } while (cursor);
        } catch (e) {
            if (e.name === 'AbortError') {
                console.warn('[ContentSync] R2 list timed out for prefix:', prefix);
            } else {
                console.warn('[ContentSync] R2 list failed:', e);
            }
        }
        return objects;
    }

    const R2_AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|aac|m4a|flac|opus|webm)$/i;
    const R2_IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|svg|avif|bmp)$/i;

    /**
     * Detect songs already uploaded to Cloudflare R2 and merge them into the
     * local song library (DataStore + localStorage). Existing songs matched by
     * their R2 key / audio URL are left untouched — no re-upload, no duplicates.
     * Accepts an optional onProgress(percent, phase, status) callback.
     * Returns { added, total, scanned }.
     */
    async function discoverR2Songs(onProgress = null) {
        const pct = (val, phase, status) => { if (onProgress) onProgress(val, phase, status); };
        try {
            pct(5, 'Preparing', 'Reading existing songs…');
            // Use RAW unfiltered songs so we can properly validate file existence
            // and remove songs with missing audio files during import.
            const rawSongsKey = global.DataStore?.KEYS?.SONGS || 'tamilAIStream_songs';
            const existing = (safeGet(global.DataStore._getRaw?.bind(global.DataStore, rawSongsKey), null) || safeGet(global.DataStore.getSongs?.bind(global.DataStore), [])) || [];
            const deletedIds = safeGet(global.DataStore.getDeletedIds?.bind(global.DataStore), {}) || {};
            // Collect audio keys from trash entries so deleted songs are never re-added
            const trash = safeGet(global.DataStore.getTrash?.bind(global.DataStore), []) || [];
            const deletedKeys = new Set();
            const trashAudioPublicIds = new Set();
            trash.forEach(t => {
                if (t && t.audioPublicId) {
                    deletedKeys.add(t.audioPublicId);
                    trashAudioPublicIds.add(t.audioPublicId);
                }
                if (t && t.r2Key) deletedKeys.add(t.r2Key);
                const k = keyFromUrl(t?.audioUrl || t?.src || t?.streamUrl || '');
                if (k) {
                    deletedKeys.add(k);
                    // Also add key with common extensions
                    ['.mp3', '.wav', '.ogg', '.oga', '.aac', '.m4a', '.flac', '.opus', '.webm'].forEach(ext => {
                        if (!k.includes(ext)) deletedKeys.add(k + ext);
                    });
                }
            });
            const existingByKey = new Set();
            // Track existing songs - we will validate file existence during import
            const validR2Keys = new Set();
            audioObjects.forEach((o) => {
                if (o && o.key) validR2Keys.add(o.key);
            });
            existing.forEach((s) => {
                if (!s) return;
                if (s.audioPublicId) {
                    const key = s.audioPublicId;
                    existingByKey.add(key);
                    // Also add the key with common extensions if not present
                    ['.mp3', '.wav', '.ogg', '.oga', '.aac', '.m4a', '.flac', '.opus', '.webm'].forEach(ext => {
                        if (!key.includes(ext)) existingByKey.add(key + ext);
                    });
                }
                const k = keyFromUrl(s.audioUrl || s.src || s.streamUrl || '');
                if (k) {
                    existingByKey.add(k);
                    ['.mp3', '.wav', '.ogg', '.oga', '.aac', '.m4a', '.flac', '.opus', '.webm'].forEach(ext => {
                        if (!k.includes(ext)) existingByKey.add(k + ext);
                    });
                }
                if (s.r2Key) existingByKey.add(s.r2Key);
            });

            // Audio has been stored under several prefixes across the app's history.
            // Reduced from 5 to 3 most common prefixes to cut network requests.
            const prefixes = ['audio/', 'songs/', ''];
            const audioObjects = [];
            const seen = new Set();
            for (let i = 0; i < prefixes.length; i++) {
                const prefix = prefixes[i];
                const pBase = 10 + (i / prefixes.length) * 40;
                pct(pBase, 'Scanning R2', 'Listing files under "' + (prefix || 'root') + '"…');
                const objs = await listR2Objects(prefix, 1000, (p, msg) => {
                    if (msg) pct(null, null, msg);
                });
                for (const o of objs) {
                    if (!o || !o.key) continue;
                    if (R2_AUDIO_EXT_RE.test(o.key) && !seen.has(o.key)) {
                        seen.add(o.key);
                        audioObjects.push(o);
                    }
                }
                pct(pBase + 8, 'Scanning R2', 'Found ' + audioObjects.length + ' audio file(s) so far…');
            }

            if (!audioObjects.length) {
                pct(100, 'Done', 'No new R2 audio files — ' + existing.length + ' song(s) in library');
                return { added: 0, total: existing.length, scanned: 0 };
            }

            // Best-effort album cover matching using timestamp proximity (±60s).
            // Audio and album images are uploaded seconds apart, not simultaneously.
            pct(55, 'Matching covers', 'Scanning image files for album covers…');
            const imageEntries = [];
            for (const prefix of ['albums/', 'images/']) {
                const objs = await listR2Objects(prefix, 1000, (p, msg) => {
                    if (msg) pct(null, null, msg);
                });
                for (const o of objs) {
                    if (!o || !o.key || !R2_IMAGE_EXT_RE.test(o.key)) continue;
                    const m = /^(\d{10,})/.exec(o.key.split('/').pop() || '');
                    if (m) imageEntries.push({ ts: parseInt(m[1], 10), key: o.key });
                }
            }
            // Sort by timestamp for proximity search
            imageEntries.sort((a, b) => a.ts - b.ts);

            function findClosestImage(audioTs, maxDeltaSec = 60) {
                if (!audioTs) return '';
                const target = audioTs;
                let bestKey = '';
                let bestDelta = maxDeltaSec * 1000 + 1; // start beyond max
                for (const img of imageEntries) {
                    const delta = Math.abs(img.ts - target);
                    if (delta < bestDelta) {
                        bestDelta = delta;
                        bestKey = img.key;
                    }
                    // Since sorted, if we passed the target we can stop early
                    if (img.ts > target + bestDelta) break;
                }
                return bestKey;
            }

            pct(65, 'Importing', 'Building song entries from R2 files…');
            // Only add songs whose R2 key is in the valid set
            const additions = [];
            audioObjects.forEach((obj, idx) => {
                const key = obj.key;
                if (existingByKey.has(key)) return;
                if (!validR2Keys.has(key)) {
                    console.warn('[ContentSync] Skipping R2 file ' + key + ' - not in R2 listing');
                    return;
                }
                const url = r2PublicUrl(key);
                const tsMatch = /^(\d{10,})/.exec(key.split('/').pop() || '');
                const ts = tsMatch ? parseInt(tsMatch[1], 10) : 0;
                const createdAt = obj.uploaded ||
                    (ts ? new Date(ts).toISOString() : new Date().toISOString());
                const coverKey = findClosestImage(ts);

                additions.push({
                    id: 'r2_' + hashCode(key),
                    title: cleanTitleFromKey(key),
                    artist: '',
                    movie: '',
                    album: '',
                    language: 'Tamil',
                    genre: '',
                    mood: '',
                    duration: '0:00',
                    audioUrl: url,
                    src: url,
                    audioPublicId: key,
                    r2Key: key,
                    albumCover: coverKey ? r2PublicUrl(coverKey) : '',
                    thumbnail: coverKey ? r2PublicUrl(coverKey) : '',
                    status: 'published',
                    plays: 0,
                    source: 'r2',
                    createdAt,
                    updatedAt: createdAt,
                    uploadedAt: obj.uploaded || null,
                    size: obj.size || 0,
                    format: key.split('.').pop().toLowerCase(),
                });
                if (onProgress && idx % 5 === 0) {
                    pct(65 + Math.round((idx / audioObjects.length) * 25), 'Importing',
                        'Processing file ' + (idx + 1) + ' of ' + audioObjects.length + '…');
                }
            });

            // Filter existing songs - remove any that have keys not in the valid R2 set
            const validExisting = existing.filter((s) => s && validR2Keys.has(s.r2Key || keyFromUrl(s.audioUrl || s.src || s.streamUrl || ''));

            // Filter existing songs - remove any that have keys not in the valid R2 set
            const validExisting = existing.filter((s) => s && validR2Keys.has(s.r2Key || keyFromUrl(s.audioUrl || s.src || s.streamUrl || ''));

            if (additions.length) {
                pct(92, 'Saving', 'Saving ' + additions.length + ' song(s) to library…');
                const merged = additions.concat(validExisting);
                if (typeof global.DataStore?.setSongs === 'function') {
                    global.DataStore.setSongs(merged);
                }
                writeLocalStorage('tamilAIStream_songs', merged);

                // Persist discovered songs to the production manifest so they
                // survive page reloads and appear in the Builder.
                try {
                    const manifestPayload = buildContentPayload();
                    manifestPayload.updatedAt = new Date().toISOString();
                    await uploadManifest(manifestPayload);
                } catch (e) {
                    console.warn('[ContentSync] Failed to persist R2 discoveries to manifest:', e);
                }

                pct(96, 'Syncing', 'Notifying content listeners…');
                notifyContentChanged();
            } else if (validExisting.length !== existing.length) {
                // Some existing songs had invalid R2 keys - update the library
                if (typeof global.DataStore?.setSongs === 'function') {
                    global.DataStore.setSongs(validExisting);
                }
                writeLocalStorage('tamilAIStream_songs', validExisting);
                // Notify that content changed (even if no new additions)
                notifyContentChanged();
            }

            // ── Patch existing songs with missing album covers ──
            // Songs uploaded via the Builder may have empty albumCover/thumbnail
            // because the image was uploaded separately. Match them now.
            let patchedCount = 0;
            const existingSongs = safeGet(global.DataStore.getSongs?.bind(global.DataStore), []) || [];
            const patched = existingSongs.map(s => {
                if (s && s.r2Key && (!s.albumCover || !s.thumbnail)) {
                    const tsMatch = /^(\d{10,})/.exec((s.r2Key.split('/').pop() || ''));
                    const ts = tsMatch ? parseInt(tsMatch[1], 10) : 0;
                    const coverKey = findClosestImage(ts);
                    if (coverKey) {
                        patchedCount++;
                        return { ...s, albumCover: r2PublicUrl(coverKey), thumbnail: r2PublicUrl(coverKey) };
                    }
                }
                return s;
            });
            if (patchedCount > 0) {
                pct(95, 'Patching', 'Matching album covers for ' + patchedCount + ' song(s)…');
                if (typeof global.DataStore?.setSongs === 'function') {
                    global.DataStore.setSongs(patched);
                }
                writeLocalStorage('tamilAIStream_songs', patched);
                try {
                    const manifestPayload = buildContentPayload();
                    manifestPayload.updatedAt = new Date().toISOString();
                    await uploadManifest(manifestPayload);
                } catch (e) {
                    console.warn('[ContentSync] Failed to persist cover patches to manifest:', e);
                }
            }

            const total = existing.length + additions.length;
            pct(100, 'Done', additions.length + ' song(s) imported from R2 — ' + total + ' total');
            return { added: additions.length, total, scanned: audioObjects.length };
        } catch (e) {
            console.warn('[ContentSync] R2 song discovery failed:', e);
            pct(100, 'Error', 'R2 discovery failed: ' + (e.message || e));
            const current = safeGet(global.DataStore.getSongs?.bind(global.DataStore), []);
            return { added: 0, total: Array.isArray(current) ? current.length : 0, scanned: 0 };
        }
    }

    const ContentSync = {
        buildContentPayload,
        mergePayloads,
        persistLocalContent,
        loadRemoteContent,
        uploadManifest,
        bootstrapSharedContent,
        syncCurrentState,
        pullAndApply,
        pollForChanges,
        startSyncing,
        stopSyncing,
        onSync,
        isWriterPage,
        listR2Objects,
        discoverR2Songs,
        getRuntimeConfig: () => ({})
    };

    global.ContentSync = ContentSync;

    /* R2 discovery lists up to five prefixes with limit=1000 on every single
       page load — several large JSON payloads and five R2 LIST operations that
       ran while the first paint and the thumbnails were still competing for
       the connection. It is idempotent, so it now runs at most once every six
       hours, and only once the page has completely finished loading. */
    const R2_DISCOVERY_INTERVAL_MS = 6 * 60 * 60 * 1000;
    function needsR2Discovery() {
        try {
            const last = Number(readLocalStorage('tamilAIStream_lastR2Discovery', '0')) || 0;
            if (last && Date.now() - last < R2_DISCOVERY_INTERVAL_MS) return false;
            try { localStorage.setItem('tamilAIStream_lastR2Discovery', String(Date.now())); } catch (_) { /* ignore */ }
            return true;
        } catch (e) {
            return true;
        }
    }
    function runR2DiscoveryWhenIdle() {
        if (!needsR2Discovery()) return;
        const run = () => { global.ContentSync?.discoverR2Songs?.().catch(() => {}); };
        const idle = () => {
            if ('requestIdleCallback' in global) global.requestIdleCallback(run, { timeout: 15000 });
            else setTimeout(run, 4000);
        };
        if (document.readyState === 'complete') setTimeout(idle, 0);
        else global.addEventListener?.('load', idle, { once: true });
    }

    global.addEventListener?.('DOMContentLoaded', () => {
        // On writer pages (Builder/Admin), skip the initial manifest pull —
        // the writer page manages its own overrides via AdminEditor and
        // fetches them from /api/admin-overrides on frame-loaded.
        // Pulling the full manifest on writers can overwrite fresh local
        // VE overrides with stale remote data.
        if (isWriterPage()) {
            // Still start periodic sync so cross-device updates propagate
            global.ContentSync?.startSyncing?.(600000);
            return;
        }
        // Pull the authoritative R2 manifest once on load.
        global.ContentSync?.bootstrapSharedContent?.().then((result) => {
            // Always run R2 discovery to:
            // 1. Import any new audio files not yet in the manifest
            // 2. Patch existing songs with missing album covers (proximity match)
            // This is idempotent — existing songs are never duplicated.
            runR2DiscoveryWhenIdle();
            // Sync every 10 minutes (304 Not Modified avoids data transfer when unchanged)
            global.ContentSync?.startSyncing?.(600000);
        }).catch(() => {});
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = ContentSync;
    }
})(typeof window !== 'undefined' ? window : globalThis);