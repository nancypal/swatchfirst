// Log in with Ravelry (OAuth 2.0). Tokens live only in the SESSIONS KV namespace;
// the browser gets a random session ID in an HttpOnly cookie.

const AUTHORIZE_URL = 'https://www.ravelry.com/oauth2/auth';
const TOKEN_URL = 'https://www.ravelry.com/oauth2/token';
const CURRENT_USER_URL = 'https://api.ravelry.com/current_user.json';

const SESSION_COOKIE = '__Host-session';
const LOGIN_COOKIE = '__Host-login';              // state + return path, only during login
const SESSION_TTL = 30 * 24 * 60 * 60;            // seconds; restarts on every token refresh
const LOGIN_TTL = 10 * 60;
const REFRESH_MARGIN = 60 * 1000;                 // refresh a minute before the token expires

// --- Small helpers ---

function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function setCookie(name, value, maxAge) {
    return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function getCookie(request, name) {
    for (const part of (request.headers.get('Cookie') || '').split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
}

function respond(status, body, headers = {}, cookies = []) {
    const res = new Response(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
    for (const c of cookies) res.headers.append('Set-Cookie', c);
    return res;
}

// Only ever send people back to a page on this site. Returns an absolute URL.
function safeReturnUrl(path, origin) {
    try {
        const url = new URL(path || '/', origin);
        if (url.origin === origin) return url;
    } catch {}
    return new URL('/', origin);
}

// --- Sessions ---

// KV holds a hash of the session ID, so a KV key can't be used as a cookie.
async function sessionKey(id) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
    return 'session:' + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function saveSession(env, key, session) {
    await env.SESSIONS.put(key, JSON.stringify(session), { expirationTtl: SESSION_TTL });
}

async function requestToken(env, params) {
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
            Authorization: 'Basic ' + btoa(`${env.RAVELRY_CLIENT_ID}:${env.RAVELRY_CLIENT_SECRET}`),
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: new URLSearchParams(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        const err = new Error(`Ravelry token (${params.grant_type}) -> ${res.status} ${data.error || ''}`);
        // Ravelry refused this login itself, as opposed to an outage or bad app credentials
        err.rejected = res.status >= 400 && res.status < 500 && res.status !== 429 && data.error !== 'invalid_client';
        throw err;
    }
    return data;
}

function tokenFields(data, previousRefreshToken = null) {
    return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || previousRefreshToken,
        expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    };
}

// The visitor's session with a usable access token, or null if logged out.
// `cookies` must be added to the response. Throws if Ravelry can't be reached.
// `rejectedToken`: an access token Ravelry just refused, so refresh it even if it looks current.
export async function getSession(request, env, rejectedToken = null) {
    const id = getCookie(request, SESSION_COOKIE);
    if (!id) return { session: null, cookies: [] };

    const loggedOut = { session: null, cookies: [setCookie(SESSION_COOKIE, '', 0)] };
    const key = await sessionKey(id);
    const session = await env.SESSIONS.get(key, 'json');
    if (!session) return loggedOut;
    const current = session.expiresAt - REFRESH_MARGIN > Date.now();
    if (current && session.accessToken !== rejectedToken) return { session, cookies: [] };

    const keepCookie = [setCookie(SESSION_COOKIE, id, SESSION_TTL)];
    try {
        if (!session.refreshToken) throw Object.assign(new Error('No refresh token'), { rejected: true });
        const data = await requestToken(env, { grant_type: 'refresh_token', refresh_token: session.refreshToken });
        const fresh = { ...session, ...tokenFields(data, session.refreshToken) };
        await saveSession(env, key, fresh);
        return { session: fresh, cookies: keepCookie };
    } catch (err) {
        if (!err.rejected) throw err;
        // Another tab may have refreshed first, which uses up the old refresh token
        const latest = await env.SESSIONS.get(key, 'json');
        if (latest && latest.refreshToken !== session.refreshToken) return { session: latest, cookies: keepCookie };
        console.error('Session ended:', err.message);
        await env.SESSIONS.delete(key);
        return loggedOut;
    }
}

// --- Routes ---

function login(request, env, url) {
    const state = randomId();
    const back = safeReturnUrl(url.searchParams.get('return'), url.origin);
    const authorize = new URL(AUTHORIZE_URL);
    authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: env.RAVELRY_CLIENT_ID,
        redirect_uri: `${url.origin}/auth/callback`,
        scope: 'offline',
        state,
    });
    const value = `${state}.${encodeURIComponent(back.pathname + back.search)}`;
    return respond(302, null, { Location: authorize.toString() }, [setCookie(LOGIN_COOKIE, value, LOGIN_TTL)]);
}

async function callback(request, env, url) {
    const saved = getCookie(request, LOGIN_COOKIE) || '';
    const state = saved.slice(0, saved.indexOf('.'));
    let path = '/';
    try { path = decodeURIComponent(saved.slice(saved.indexOf('.') + 1)); } catch {}
    const back = safeReturnUrl(path, url.origin);

    // The page shows a message for ?login=denied / ?login=failed
    const finish = (problem, cookies = []) => {
        if (problem) back.searchParams.set('login', problem);
        return respond(302, null, { Location: back.toString() }, [setCookie(LOGIN_COOKIE, '', 0), ...cookies]);
    };

    if (!state || url.searchParams.get('state') !== state) return finish('failed');
    if (url.searchParams.get('error') === 'access_denied') return finish('denied');
    const code = url.searchParams.get('code');
    if (!code) {
        console.error('Login callback error:', url.searchParams.get('error'));
        return finish('failed');
    }

    try {
        const tokens = tokenFields(await requestToken(env, {
            grant_type: 'authorization_code',
            code,
            redirect_uri: `${url.origin}/auth/callback`,
        }));
        const res = await fetch(CURRENT_USER_URL, { headers: { Authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw new Error(`Ravelry /current_user.json -> ${res.status}`);
        const { user } = await res.json();

        const id = randomId();
        await saveSession(env, await sessionKey(id), {
            user: { username: user.username, photo: user.small_photo_url || user.tiny_photo_url || null },
            ...tokens,
        });

        // Logging in again replaces the old session
        const oldId = getCookie(request, SESSION_COOKIE);
        if (oldId) await env.SESSIONS.delete(await sessionKey(oldId));

        return finish(null, [setCookie(SESSION_COOKIE, id, SESSION_TTL)]);
    } catch (err) {
        console.error('Login failed:', err.message);
        return finish('failed');
    }
}

async function logout(request, env) {
    const id = getCookie(request, SESSION_COOKIE);
    if (id) await env.SESSIONS.delete(await sessionKey(id));
    return respond(204, null, {}, [setCookie(SESSION_COOKIE, '', 0)]);
}

async function me(request, env) {
    const { session, cookies } = await getSession(request, env);
    const body = JSON.stringify({ user: session ? session.user : null });
    return respond(200, body, { 'Content-Type': 'application/json' }, cookies);
}

// Last stop when login ran in its own tab: tell the original page, then close.
// The text only shows if the browser won't let the tab close itself.
const DONE_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Swatch First</title>
<style>:root { color-scheme: light dark; } body { font-family: sans-serif; text-align: center; padding: 30vh 24px 0; }</style>
</head>
<body>
<p id="message">You're logged in. You can close this tab.</p>
<p><a href="/">Go to Swatch First</a></p>
<script>
const problem = new URLSearchParams(location.search).get('login');
if (problem) document.getElementById('message').textContent = "You're not logged in. You can close this tab and try again.";
new BroadcastChannel('login').postMessage({ problem });
setTimeout(() => window.close(), 100);
</script>
</body>
</html>`;

function done() {
    return respond(200, DONE_PAGE, { 'Content-Type': 'text/html; charset=utf-8' });
}

const AUTH_ROUTES = {
    'GET /auth/login': login,
    'GET /auth/callback': callback,
    'GET /auth/done': done,
    'POST /auth/logout': logout,     // POST + SameSite=Lax: other sites can't log people out
    'GET /auth/me': me,
};

export async function handleAuth(request, env, url) {
    const handler = AUTH_ROUTES[`${request.method} ${url.pathname}`];
    if (!handler) return respond(404, 'Not found');
    try {
        return await handler(request, env, url);
    } catch (err) {
        console.error(url.pathname, err.message);
        return respond(502, JSON.stringify({ error: 'Login is unavailable right now' }), { 'Content-Type': 'application/json' });
    }
}
