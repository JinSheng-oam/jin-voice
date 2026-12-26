const STUN_SERVERS = [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun2.l.google.com:19302',
    'stun:stun3.l.google.com:19302'
];

let runtimeIceServers = null;

const ICE_HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/iu;

const normalizeIceHost = (value = '') => {
    const candidate = String(value).trim();
    if (!candidate) return '';

    try {
        const url = new URL(candidate.includes('://') ? candidate : `turn://${candidate}`);
        if (
            !['http:', 'https:', 'turn:', 'turns:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.port ||
            (url.pathname && url.pathname !== '/') ||
            url.search ||
            url.hash
        ) {
            return '';
        }

        const hostname = url.hostname.replace(/^\[|\]$/gu, '');
        if (hostname.includes(':')) return `[${hostname}]`;
        return ICE_HOSTNAME_PATTERN.test(hostname) ? hostname : '';
    } catch {
        return '';
    }
};

const isValidIceUrl = (value) => {
    const candidate = String(value || '').trim();
    const match = candidate.match(/^(stun|stuns|turn|turns):([^\s]+)$/iu);
    if (!match || match[2].includes('://')) return false;

    try {
        const parsed = new URL(`http://${match[2]}`);
        return Boolean(parsed.hostname) && (!parsed.pathname || parsed.pathname === '/');
    } catch {
        return false;
    }
};

const normalizeIceServers = (servers) => (Array.isArray(servers) ? servers : [])
    .map((server) => {
        if (typeof server === 'string') {
            return isValidIceUrl(server) ? server.trim() : null;
        }
        if (!server || typeof server !== 'object') return null;

        const rawUrls = Array.isArray(server.urls) ? server.urls : [server.urls];
        const urls = rawUrls.filter(isValidIceUrl).map((url) => url.trim());
        if (!urls.length) return null;
        return {
            ...server,
            urls: Array.isArray(server.urls) ? urls : urls[0]
        };
    })
    .filter(Boolean);

export const getSocketUrl = () => {
    if (import.meta.env.DEV && import.meta.env.VITE_GO_BACKEND === '1') return window.location.origin;
    if (window.jinvoiceDesktop?.serverUrl) return window.jinvoiceDesktop.serverUrl;
    if (import.meta.env.VITE_SERVER_URL) return import.meta.env.VITE_SERVER_URL;

    return window.location.origin;
};

export const getApiBaseUrl = () => getSocketUrl();

export const resolveApiAssetUrl = (url = '') => {
    const normalizedUrl = String(url || '');
    return normalizedUrl.startsWith('/') ? `${getApiBaseUrl()}${normalizedUrl}` : normalizedUrl;
};

export const setRuntimeIceServers = (iceServers) => {
    const normalizedServers = normalizeIceServers(iceServers);
    if (normalizedServers.length === 0) {
        runtimeIceServers = null;
        return;
    }

    runtimeIceServers = normalizedServers;
};

export const loadRuntimeConnectionConfig = async () => {
    const response = await fetch(`${getApiBaseUrl()}/api/client-config`, {
        credentials: 'include'
    });

    if (!response.ok) {
        throw new Error(`Failed to load client config: ${response.status}`);
    }

    const config = await response.json();
    setRuntimeIceServers(config?.connection?.iceServers);
    return createIceServers();
};

export const getTurnServerHost = () => {
    const configuredHost = normalizeIceHost(import.meta.env.VITE_TURN_SERVER);
    if (configuredHost) return configuredHost;

    const pageHost = normalizeIceHost(window.location.hostname);
    if (pageHost) return pageHost;

    return normalizeIceHost(getSocketUrl());
};

export const createIceServers = () => {
    if (runtimeIceServers?.length) {
        return { iceServers: runtimeIceServers, iceCandidatePoolSize: 10 };
    }

    const turnServer = getTurnServerHost();
    const turnUsername = String(import.meta.env.VITE_TURN_USERNAME || '').trim();
    const turnPassword = String(import.meta.env.VITE_TURN_PASSWORD || '').trim();
    const iceServers = STUN_SERVERS.map((urls) => ({ urls }));

    if (turnServer && turnUsername && turnPassword) {
        iceServers.push({
            urls: [
                `turn:${turnServer}:3478`,
                `turn:${turnServer}:3478?transport=tcp`
            ],
            username: turnUsername,
            credential: turnPassword
        });
    }

    return { iceServers, iceCandidatePoolSize: 10 };
};

export { normalizeIceHost, normalizeIceServers };
