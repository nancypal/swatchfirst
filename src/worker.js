// Cloudflare Worker: serves public/ as static assets and proxies the Ravelry API.
// run_worker_first is on (see wrangler.jsonc) so the www redirect also covers pages.

import { handleAuth, getSession } from './auth.js';

const RAVELRY = 'https://api.ravelry.com';

// Two ways to call Ravelry:
//  - appAuth: the app's read-only key. Public pattern info only (names, covers, counts).
//  - userAuth: the visitor's own login. Required for anything showing members' projects.
const appAuth = env => 'Basic ' + btoa(`${env.RAVELRY_USER}:${env.RAVELRY_PASSWORD}`);
const userAuth = session => `Bearer ${session.accessToken}`;

async function ravelry(auth, path, params = {}) {
    const url = new URL(RAVELRY + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, { headers: { Authorization: auth } });
    if (!res.ok) throw Object.assign(new Error(`Ravelry ${path} -> ${res.status}`), { status: res.status });
    return res.json();
}

function json(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
    });
}

// Public pattern info is shared between visitors through Cloudflare's cache, so repeats
// never reach Ravelry. Cache misses count against one limit for everyone, which caps
// how hard the app key can be used however many addresses the traffic comes from.
async function cachedPublic(env, ctx, name, key, ttlSeconds, load) {
    const cacheKey = `https://cache.internal/${name}/${encodeURIComponent(key)}`;
    const hit = await caches.default.match(cacheKey);
    if (hit) return json(await hit.json());

    const { success } = await env.APP_KEY_LIMIT.limit({ key: 'app' });
    if (!success) return tooMany();

    const data = await load();
    ctx.waitUntil(caches.default.put(cacheKey, json(data, 200, { 'Cache-Control': `max-age=${ttlSeconds}` })));
    return json(data);
}

function tooMany() {
    return json({ error: 'Too many requests' }, 429, { 'Retry-After': '60', 'Cache-Control': 'no-store' });
}

const MAX_INPUT = 150;  // longest search or pattern link accepted

// Fisher-Yates
function shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

function designerOf(p) {
    return {
        designer: p.designer ? p.designer.name : 'Unknown',
        designerLink: p.designer ? p.designer.permalink : null,
    };
}

// "Crème" -> "creme", "Sophie's" -> "sophies"
const plain = text => text.normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase();

// 1. Autocomplete: most projects first, and nothing without projects (#52)
const SUGGESTIONS = 10;

async function patternSearch(env, url, ctx) {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    if (!q || q.length > MAX_INPUT) return json([]);
    return cachedPublic(env, ctx, 'search-v2', q, 60 * 60, async () => {
        const { patterns } = await ravelry(appAuth(env), '/patterns/search.json', { query: q, sort: 'projects', page_size: 100 });
        if (!patterns.length) return [];

        // Ravelry also matches descriptions, so popular patterns that only mention the
        // words come back too. Keep those below patterns with the words in their name.
        const words = plain(q).split(/\s+/);
        const inName = p => words.every(w => plain(p.name).includes(w));
        const candidates = [
            ...patterns.filter(inName).slice(0, 2 * SUGGESTIONS),
            ...patterns.filter(p => !inName(p)).slice(0, SUGGESTIONS),
        ];

        // Search results have no project counts; the bulk endpoint does
        const bulk = await ravelry(appAuth(env), '/patterns.json', { ids: candidates.map(p => p.id).join(' ') });
        return candidates
            .filter(p => bulk.patterns[p.id]?.projects_count > 0)
            .slice(0, SUGGESTIONS)
            .map(p => ({ permalink: p.permalink, name: p.name, ...designerOf(p) }));
    });
}

// Photo-project totals barely change. Kept per isolate, so it's a best-effort cache.
const TOTAL_TTL = 6 * 60 * 60 * 1000;
const totalCache = new Map();  // permalink -> { total, at }

async function getPhotoProjectTotal(auth, permalink) {
    const hit = totalCache.get(permalink);
    if (hit && Date.now() - hit.at < TOTAL_TTL) return hit.total;
    const data = await ravelry(auth, '/projects/search.json', { photo: 'yes', 'pattern-link': permalink, page_size: 1 });
    const total = data.paginator.results;
    totalCache.set(permalink, { total, at: Date.now() });
    return total;
}

// 2. Projects: a shuffled pool; the browser deals them out 8 at a time
const POOL_PAGES = 6;       // random pages sampled for big patterns
const POOL_PAGE_SIZE = 10;  // small pages = less clustering than 32 neighbours

async function patternProjects(env, url, ctx, request) {
    const patternLink = url.searchParams.get('pattern_link');
    if (!patternLink) return json({ error: 'pattern_link required' }, 400);

    let { session, cookies } = await getSession(request, env);
    let data = null;
    try {
        if (session) data = await projectPool(userAuth(session), patternLink);
    } catch (err) {
        if (err.status !== 401) throw err;
        // Token refused early (access revoked?): refresh once, which logs out if that fails too
        ({ session, cookies } = await getSession(request, env, session.accessToken));
        if (session) data = await projectPool(userAuth(session), patternLink);
    }

    const res = data
        ? json(data, 200, { 'Cache-Control': 'no-store' })
        : json({ error: 'login required' }, 401, { 'Cache-Control': 'no-store' });
    for (const c of cookies) res.headers.append('Set-Cookie', c);
    return res;
}

async function projectPool(auth, patternLink) {
    const base = { photo: 'yes', 'pattern-link': patternLink };
    const total = await getPhotoProjectTotal(auth, patternLink);
    let projects;

    if (total <= 100) {
        projects = (await ravelry(auth, '/projects/search.json', { ...base, page_size: 100, page: 1 })).projects;
    } else {
        const maxPage = Math.ceil(total / POOL_PAGE_SIZE);
        const pages = new Set();
        while (pages.size < Math.min(POOL_PAGES, maxPage)) pages.add(Math.floor(Math.random() * maxPage) + 1);
        const results = await Promise.all([...pages].map(page =>
            ravelry(auth, '/projects/search.json', { ...base, page_size: POOL_PAGE_SIZE, page })));
        projects = results.flatMap(r => r.projects);
    }

    const seen = new Set();
    const unique = projects
        .filter(p => {
            const img = p.first_photo?.medium_url;
            if (!img || seen.has(img)) return false;
            seen.add(img);
            return true;
        })
        .map(p => ({
            user: p.user?.username || 'Unknown',
            projectName: p.name,
            image: p.first_photo.medium_url,
            link: p.user ? `https://www.ravelry.com/projects/${p.user.username}/${p.permalink}` : '#',
        }));

    return { total, projects: shuffle(unique) };
}

const PREVIEW_PHOTOS = 6;   // besides the cover

// What logged-out visitors see instead: the pattern's own photos and project count
async function patternPreview(env, url, ctx) {
    const patternLink = url.searchParams.get('pattern_link');
    if (!patternLink || patternLink.length > MAX_INPUT) return json({ error: 'pattern_link required' }, 400);
    return cachedPublic(env, ctx, 'preview-v5', patternLink, 24 * 60 * 60, async () => {
        const { pattern } = await ravelry(appAuth(env), `/patterns/${encodeURIComponent(patternLink)}.json`);
        const [cover, ...others] = (pattern.photos || []).filter(p => p.medium_url);
        // Pattern pages can feature members' project photos, which stay login-only:
        // keep the cover plus photos uploaded by the designer
        const designerIds = new Set((pattern.pattern_author?.users || []).map(u => u.id));
        const photos = others
            .filter(p => designerIds.has(p.user_id))
            .slice(0, PREVIEW_PHOTOS)
            .map(p => p.medium_url);
        return {
            projectCount: pattern.projects_count || 0,
            image: cover ? cover.medium2_url || cover.medium_url : null,
            photos,
        };
    });
}

// 3. Popular patterns for the example buttons.
// Uses the bulk /patterns.json endpoint for project counts, so a rebuild is ~13
// subrequests (Workers free plan allows 50 per request).
const MIN_PROJECTS = 300;          // all projects, not just photo ones; ~100+ with photos
const MAX_LABEL_LENGTH = 30;
const POPULAR_TTL_SECONDS = 24 * 60 * 60;
const TRAILING_WORDS = /\s+(worsted|dk|crochet)$/i;   // "Flax DK" -> "Flax", "Granny Square Crochet" -> "Granny Square"
const BRACKETS = /\([^)]*\)|\[[^\]]*\]|（[^）]*）/g;      // anything in brackets: (Crochet), (aka Nightsongs), (AC33e), [Toe-up]
const CODES = /#\d+/g;                                  // "Bunny Blanket Buddy (Knit) #50722"
// Knit-along/crochet-along words, with a year only when it's next to one:
// "MKAL 2026: Color Kaleidoscope Shawl" -> "Color Kaleidoscope Shawl"
const EVENT_WORDS = /(\b(19|20)\d\d\s+)?\b[A-Z]{0,3}[KC]AL\b(\s+(19|20)\d\d\b)?/g;
const POPULAR_CACHE_KEY = 'https://cache.internal/popular-patterns-v3';
const POPULAR_CRAFTS = ['knitting', 'crochet'];

function makeLabel(name) {
    const label = name.replace(BRACKETS, '').replace(CODES, '').replace(EVENT_WORDS, '')
        .replace(/^[\s:–-]+/, '').replace(/\s{2,}/g, ' ')
        .replace(TRAILING_WORDS, '').trim();
    if (label.length < 3 || label.length > MAX_LABEL_LENGTH) return null;
    return label;
}

async function buildPopularList(env) {
    // Ravelry's hot lists are almost all knitting, so crochet gets its own searches
    const candidates = new Map();  // id -> pattern summary
    const searches = [];
    for (const craft of POPULAR_CRAFTS) {
        for (const sort of ['popularity', 'recently-popular']) {
            for (const page of [1, 2]) {
                searches.push(ravelry(appAuth(env), '/patterns/search.json', { craft, sort, page_size: 30, page })
                    .then(r => ({ craft, patterns: r.patterns })));
            }
        }
    }
    for (const { craft, patterns } of await Promise.all(searches)) {
        for (const p of patterns) {
            if (makeLabel(p.name) && !candidates.has(p.id)) candidates.set(p.id, { permalink: p.permalink, name: p.name, craft, ...designerOf(p) });
        }
    }

    const ids = [...candidates.keys()];
    const counts = new Map();
    for (let i = 0; i < ids.length; i += 50) {
        const data = await ravelry(appAuth(env), '/patterns.json', { ids: ids.slice(i, i + 50).join(' ') });
        for (const p of Object.values(data.patterns)) counts.set(p.id, p.projects_count || 0);
    }

    const byLabel = new Map();
    for (const [id, p] of candidates) {
        const count = counts.get(id) || 0;
        if (count < MIN_PROJECTS) continue;
        const label = makeLabel(p.name);
        const key = p.craft + ':' + label.toLowerCase();
        const prev = byLabel.get(key);
        if (!prev || count > prev.count) byLabel.set(key, { ...p, label, count });
    }
    return [...byLabel.values()].map(({ count, ...rest }) => rest);
}

let popularMemo = null;  // { list, at } per isolate, in front of the Cache API

async function popularPatterns(env, url, ctx) {
    if (popularMemo && Date.now() - popularMemo.at < POPULAR_TTL_SECONDS * 1000) return json(popularMemo.list);

    const cache = caches.default;
    const cached = await cache.match(POPULAR_CACHE_KEY);
    if (cached) {
        const list = await cached.json();
        popularMemo = { list, at: Date.now() };
        return json(list);
    }

    const list = await buildPopularList(env);
    if (list.length) {
        popularMemo = { list, at: Date.now() };
        ctx.waitUntil(cache.put(POPULAR_CACHE_KEY, json(list, 200, { 'Cache-Control': `max-age=${POPULAR_TTL_SECONDS}` })));
    }
    return json(list);
}

const ROUTES = {
    '/pattern-search': patternSearch,
    '/pattern-projects': patternProjects,
    '/pattern-preview': patternPreview,
    '/popular-patterns': popularPatterns,
};

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // One canonical address
        if (url.hostname.startsWith('www.')) {
            url.hostname = url.hostname.slice(4);
            return Response.redirect(url.toString(), 301);
        }

        const handler = ROUTES[url.pathname];
        const isAuth = url.pathname.startsWith('/auth/');
        if (handler || isAuth) {
            const visitor = request.headers.get('CF-Connecting-IP') || 'unknown';
            const { success } = await env.VISITOR_LIMIT.limit({ key: visitor });
            if (!success) return tooMany();
        }

        if (isAuth) return handleAuth(request, env, url);

        if (handler) {
            try {
                return await handler(env, url, ctx, request);
            } catch (err) {
                console.error(url.pathname, err.message);
                return json(url.pathname === '/pattern-search' || url.pathname === '/popular-patterns' ? [] : { error: 'Server Error' }, 500);
            }
        }

        return env.ASSETS.fetch(request);
    },
};
