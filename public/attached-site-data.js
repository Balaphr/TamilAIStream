(function (global) {
    'use strict';

    const FALLBACK_COVER = '/assets/fallback-cover.jpg';

    function readStore(method) {
        try {
            const value = global.DataStore?.[method]?.();
            return Array.isArray(value) ? value : [];
        } catch (error) {
            console.error(`[AttachedSiteData] Could not read ${method}.`, error);
            return [];
        }
    }

    function firstValue(item, keys) {
        for (const key of keys) {
            const value = item?.[key];
            if (typeof value === 'string' && value.trim()) return value.trim();
        }
        return '';
    }

    function isPublished(item) {
        const status = String(item.status || '').toLowerCase();
        return item.enabled !== false &&
            item.isEnabled !== false &&
            !['disabled', 'inactive', 'deleted', 'draft', 'pending'].includes(status);
    }

    function asSiteItem(item, mediaType, index, featuredIds, hasExplicitFeatured) {
        if (!item || !isPublished(item)) return null;

        const streamUrl = firstValue(item, ['audioUrl', 'streamUrl', 'url', 'stream_url', 'stream']);
        if (!streamUrl) return null;

        const id = String(item.id ?? `${mediaType}-${index}`);
        const featureRank = Number(item.featuredRank);
        const isFeatured = item.featured === true ||
            item.isFeatured === true ||
            featuredIds.has(id) ||
            (!hasExplicitFeatured && mediaType === 'radio' && index < 6);

        return {
            id,
            name: firstValue(item, ['name', 'title', 'songName']) || 'Untitled',
            description: firstValue(item, ['description', 'artist', 'singer', 'freq', 'city']),
            artist: firstValue(item, ['artist']),
            movie: firstValue(item, ['movie']),
            director: firstValue(item, ['director']),
            singer: firstValue(item, ['singer']),
            language: firstValue(item, ['language']),
            year: item.year ?? null,
            decade: firstValue(item, ['decade']),
            duration: firstValue(item, ['duration']),
            category: firstValue(item, ['genre', 'category', 'mood']) || 'Tamil',
            mediaType,
            streamUrl,
            format: item.format === 'hls' || /\.m3u8(?:$|[?#])/i.test(streamUrl) ? 'hls' : 'direct',
            coverUrl: firstValue(item, ['coverUrl', 'thumbnail', 'albumCover', 'imageUrl', 'image']) || FALLBACK_COVER,
            featured: isFeatured,
            featuredRank: Number.isFinite(featureRank) ? featureRank : index,
            libraryCategory: firstValue(item, ['libraryCategory']) || (mediaType === 'song' ? 'song' : 'fm'),
            parentMovieId: firstValue(item, ['parentMovieId']),
            publishDestination: firstValue(item, ['publishDestination']),
            inSection: item.inSection === true || Boolean(item.sectionId) || String(item.publishDestination || '').startsWith('movie:'),
            lyrics: typeof item.lyrics === 'string' ? item.lyrics : (Array.isArray(item.lyrics) ? item.lyrics.join('\n') : '')
        };
    }

    function buildSite() {
        const featuredRecords = readStore('getFeatured');
        const featuredIds = new Set(featuredRecords
            .map(item => typeof item === 'string' ? item : String(item?.id ?? item?.songId ?? item?.itemId ?? ''))
            .filter(Boolean));
        const songs = readStore('getSongs');
        const stations = readStore('getStations');
        const stationIds = new Set(stations.map(item => String(item?.id ?? '')));
        const streamUrls = new Set(stations.map(item => firstValue(item, ['audioUrl', 'streamUrl', 'url', 'stream_url', 'stream'])));
        const attachedStations = (Array.isArray(global.AttachedRadioStations) ? global.AttachedRadioStations : [])
            .filter(item => item && !stationIds.has(String(item.id ?? '')) &&
                !streamUrls.has(firstValue(item, ['audioUrl', 'streamUrl', 'url', 'stream_url', 'stream'])) &&
                global.DataStore?.isDeleted?.('stations', item.id) !== true);
        const allStations = [...stations, ...attachedStations];
        const hasExplicitFeatured = featuredIds.size > 0 ||
            [...songs, ...allStations].some(item => item?.featured === true || item?.isFeatured === true);

        const items = [
            ...allStations.map((item, index) => asSiteItem(item, 'radio', index, featuredIds, hasExplicitFeatured)),
            ...songs.map((item, index) => asSiteItem(item, 'song', index, featuredIds, hasExplicitFeatured))
        ].filter(Boolean);
        const savedSettings = global.DataStore?.getSiteSettings?.() || {};
        const itemById = new Map(items.map(item => [String(item.id), item]));
        const customSections = (Array.isArray(savedSettings.customSections) ? savedSettings.customSections : [])
            .map(section => {
                const ids = Array.isArray(section?.itemIds) ? section.itemIds : [];
                const resolved = ids.map(id => itemById.get(String(id))).filter(Boolean);
                return {
                    id: String(section?.id || ''),
                    title: String(section?.title || 'Section'),
                    eyebrow: String(section?.eyebrow || ''),
                    subtitle: String(section?.subtitle || ''),
                    layout: section?.layout === 'grid' ? 'grid' : 'rail',
                    visible: section?.visible !== false,
                    rank: Number(section?.rank) || 100,
                    itemIds: ids.map(id => String(id)),
                    items: resolved,
                };
            })
            .filter(section => section.id || section.title)
            .sort((a, b) => (a.rank - b.rank) || String(a.title).localeCompare(String(b.title)));
        const plans = [
            { id: '99', key: 'plan99', title: 'Starter', tagline: 'Everything Tamil, ad-supported', features: ['All live FM stations', 'Limited song library', 'Standard stream start', 'Ad-supported'] },
            { id: '199', key: 'plan199', title: 'Plus', tagline: 'Unlimited songs, faster start', features: ['All live FM stations', 'Unlimited songs', 'Faster start, no pre-roll ads', 'Ad-supported'] },
            { id: '499', key: 'plan499', title: 'Pro', tagline: 'Everything unlimited, completely ad-free', features: ['Everything unlimited', 'Completely ad-free', 'Song lyrics & full player', 'All offers and early access'] }
        ].map(plan => ({
            id: plan.id,
            title: savedSettings[`${plan.key}Title`] || plan.title,
            price: Number(savedSettings[`${plan.key}Price`] ?? plan.id),
            tagline: savedSettings[`${plan.key}Tagline`] || plan.tagline,
            features: String(savedSettings[`${plan.key}Features`] || plan.features.join('\n'))
                .split(/\r?\n/)
                .map(feature => feature.trim())
                .filter(Boolean)
        }));

        return {
            settings: {
                pageTitle: 'TamilAI.stream — Your sound, your space',
                brandName: 'TamilAI',
                brandSuffix: '.stream',
                brandTagline: 'YOUR SOUND. YOUR SPACE.',
                logoUrl: '/assets/logo.svg',
                faviconUrl: '/assets/logo.svg',
                accentColor: '#ff795f',
                backgroundColor: '#100d14',
                welcomeTitle: 'Discover',
                welcomeAccent: 'your sound.',
                announcement: 'TAMIL MUSIC, WHEREVER YOU ARE',
                heroEnabled: true,
                heroEyebrow: 'A WORLD OF TAMIL MUSIC',
                heroTitle: 'Feel every\nfrequency',
                heroDescription: 'The songs you grew up with. The stations you love. All in one place, always on.',
                heroButton: 'Start listening',
                featuredSection: {
                    visible: true,
                    eyebrow: 'MADE FOR MUSIC LOVERS',
                    title: 'Featured stations',
                    subtitle: 'A few favorites to get you started.'
                },
                radioSection: {
                    visible: true,
                    eyebrow: 'TUNE IN',
                    title: 'All stations',
                    subtitle: 'Live Tamil radio, wherever you are.'
                },
                songsSection: {
                    visible: true,
                    eyebrow: 'PRESS PLAY',
                    title: 'Songs',
                    subtitle: 'Tamil songs from your library.'
                },
                sectionOrder: ['featured', 'radio', 'songs'],
                moviesEnabled: false,
                ...savedSettings
            },
            items,
            movies: readStore('getMoviesCollections'),
            upcoming: readStore('getUpcomingReleases'),
            directors: Array.isArray(savedSettings.directors) ? savedSettings.directors : [],
            customSections,
            faq: Array.isArray(savedSettings.faq) ? savedSettings.faq : [],
            plans,
            access: {
                role: 'guest',
                loggedIn: false,
                admin: false,
                plan: 'free',
                planTitle: 'Free',
                ads: false,
                fast: false,
                lyrics: false,
                songLimit: 0,
                songTotal: items.filter(item => item.mediaType === 'song').length,
                lockedSongs: 0,
                previewSeconds: 0,
                nagSeconds: 0,
                freeMode: true,
                user: null
            }
        };
    }

    global.AttachedSiteData = { buildSite };
})(window);
