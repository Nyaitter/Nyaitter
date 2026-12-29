'use strict';

// 再起動中の要求を保持し、アプリの復旧後に送り直すゲート。Node 標準のみで動く。
// WebSocket の upgrade は保持せず、アプリ停止中はすぐ切る。
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

// server/.env から待ち受けまわりの設定だけを読む。既存の環境変数が優先。
function loadDotEnv(envPath = path.join(__dirname, '.env')) {
    let text;
    try {
        text = fs.readFileSync(envPath, 'utf8');
    } catch (_) {
        return;
    }
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq === -1) continue;
        const key = trimmed.slice(0, eq).trim();
        if (!key || process.env[key] !== undefined) continue;
        if (!key.startsWith('NYAITTER_') && !['PORT', 'SHARE_PORT', 'POST_SHARE_PORT', 'NODE_ENV', 'PUBLIC_URL'].includes(key)) continue;
        let value = trimmed.slice(eq + 1).trim();
        if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
            value = value.slice(1, -1);
        }
        process.env[key] = value;
    }
}

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'te',
    'trailer',
    'proxy-authorization',
    'proxy-authenticate',
    'upgrade',
]);

function stripHopByHop(headers) {
    const out = {};
    for (const [name, value] of Object.entries(headers || {})) {
        if (!HOP_BY_HOP_HEADERS.has(String(name).toLowerCase())) out[name] = value;
    }
    return out;
}

// 実際の接続元を X-Forwarded-For の末尾へ足す。アプリ側は末尾から
// 信頼できるホップ数を戻って読むため、偽装された先頭は採用されない。
function appendForwardedFor(headers, req) {
    const peer = req.socket?.remoteAddress;
    if (!peer) return headers;
    const clean = peer.startsWith('::ffff:') ? peer.slice('::ffff:'.length) : peer;
    const existing = headers['x-forwarded-for'];
    headers['x-forwarded-for'] = existing ? `${existing}, ${clean}` : clean;
    return headers;
}

function isHealthCheck(state, url) {
    const path = String(url || '').split('?')[0];
    return path === state.healthPath || (state.readyPath && path === state.readyPath);
}

function createRestartGate({
    routes,
    maxQueued = 200,
    maxWaitMs = 30000,
    maxHeldBodyBytes = 8 * 1024 * 1024,
    maxTotalHeldBodyBytes = 32 * 1024 * 1024,
    probeIntervalMs = 100,
    backendTimeoutMs = 60000,
    healthPath = '/health',
    readyPath = null,
    logger = console,
} = {}) {
    const states = (routes || []).map((route) => ({
        name: route.name,
        publicPort: route.publicPort,
        internalPort: route.internalPort,
        host: route.host || '127.0.0.1',
        publicHost: route.publicHost || '',
        backendUp: true,
        healthPath: route.healthPath !== undefined ? route.healthPath : healthPath,
        readyPath: route.readyPath !== undefined ? route.readyPath : readyPath,
        queue: [],
        heldBodyBytes: 0,
        retainedBodyBytes: 0,
        probePromise: null,
        healthAgent: new http.Agent({ keepAlive: false, maxSockets: 2 }),
        readyAgent: new http.Agent({ keepAlive: false, maxSockets: 2 }),
        probeTimer: null,
        probing: false,
        server: null,
        agent: new http.Agent({
            keepAlive: true,
            keepAliveMsecs: 15000,
            maxSockets: 64,
            maxFreeSockets: 8,
        }),
    }));
    let closed = false;

    function log(message) {
        logger.log(`[restart-gate] ${message}`);
    }

    // 復旧はヘルス応答で見る。TCP 接続だけでは起動途中と区別できない。
    // ヘルスを持たない経路は TCP 接続で見る。
    function probeBackend(state) {
        // A wave of failed requests must not itself open a wave of probe sockets.
        if (!state.probePromise) {
            state.probePromise = runBackendProbe(state).finally(() => { state.probePromise = null; });
        }
        return state.probePromise;
    }

    function runBackendProbe(state) {
        if (!state.healthPath) {
            return new Promise((resolve) => {
                const socket = net.connect(state.internalPort, state.host);
                const timer = setTimeout(() => {
                    socket.destroy();
                    resolve(false);
                }, 500);
                socket.once('connect', () => {
                    clearTimeout(timer);
                    socket.destroy();
                    resolve(true);
                });
                socket.once('error', () => {
                    clearTimeout(timer);
                    resolve(false);
                });
            });
        }
        return new Promise((resolve) => {
            let settled = false;
            let req;
            const finish = (healthy) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(healthy);
            };
            // An absolute deadline covers connection, headers, streaming and
            // partial responses. An inactivity timer alone is insufficient.
            const timer = setTimeout(() => {
                finish(false);
                req?.destroy();
            }, 500);
            req = http.request({
                host: state.host,
                port: state.internalPort,
                method: 'GET',
                path: state.healthPath,
                agent: false,
            }, (res) => {
                res.on('end', () => finish(res.statusCode === 200));
                res.once('aborted', () => finish(false));
                res.once('error', () => finish(false));
                res.once('close', () => finish(false));
                res.resume();
            });
            req.once('error', () => finish(false));
            req.once('close', () => finish(false));
            req.end();
        });
    }

    function stopProbing(state) {
        if (state.probeTimer) {
            clearTimeout(state.probeTimer);
            state.probeTimer = null;
        }
    }

    function startProbing(state) {
        if (state.probeTimer || state.probing || closed) return;
        // 前のプローブが終わってから次を予約し、遅い /health でも並列に積み上がらないようにする。
        const schedule = () => {
            if (closed || state.backendUp) return;
            state.probeTimer = setTimeout(async () => {
                state.probeTimer = null;
                if (closed || state.probing) return;
                state.probing = true;
                let alive = false;
                try {
                    alive = await probeBackend(state);
                } catch (_) {
                    alive = false;
                } finally {
                    state.probing = false;
                }
                if (closed) return;
                if (alive) {
                    markBackendUp(state);
                    return;
                }
                if (!state.backendUp) schedule();
            }, probeIntervalMs);
            state.probeTimer.unref?.();
        };
        schedule();
    }

    function markBackendDown(state) {
        if (state.backendUp) {
            state.backendUp = false;
            log(`${state.name}: backend down, holding requests`);
        }
        startProbing(state);
    }

    function markBackendUp(state) {
        const wasDown = !state.backendUp;
        state.backendUp = true;
        stopProbing(state);
        if (wasDown) log(`${state.name}: backend up, flushing ${state.queue.length} held requests`);
        flushQueue(state);
    }

    // The same replay budget applies before and after admission to the held
    // queue. A request exceeding it may still stream, but cannot be replayed.
    function releaseReplayBody(entry) {
        entry.state.retainedBodyBytes -= entry.bufferedBytes;
        entry.chunks = [];
        entry.body = null;
        entry.bufferedBytes = 0;
        entry.replayReleased = true;
    }

    function sendError(entry, statusCode, reason, error, message, extraHeaders = {}) {
        if (entry.settled) return;
        entry.settled = true;
        releaseReplayBody(entry);
        const res = entry.res;
        try {
            if (!res.destroyed && !res.headersSent) {
                res.writeHead(statusCode, {
                    'Content-Type': 'application/json',
                    ...extraHeaders,
                    'Connection': 'close',
                });
                res.end(JSON.stringify({ error, message }));
            } else if (!res.destroyed) {
                res.destroy();
            }
        } catch (_) {
            // 応答の失敗は捨てる。
        }
        log(`${entry.state.name}: ${statusCode} (${reason}) ${entry.method} ${entry.url}`);
    }

    function send503(entry, reason) {
        sendError(entry, 503, reason, 'Service Unavailable', 'The server is restarting. Please try again shortly.', { 'Retry-After': '1' });
    }

    function dropFromQueue(state, entry) {
        const index = state.queue.indexOf(entry);
        if (index !== -1) {
            state.queue.splice(index, 1);
            state.heldBodyBytes -= entry.body ? entry.body.length : 0;
        }
        if (entry.waitTimer) {
            clearTimeout(entry.waitTimer);
            entry.waitTimer = null;
        }
    }

    function enqueue(state, entry) {
        if (closed || entry.settled || entry.res.destroyed) return false;
        if (state.queue.length >= maxQueued) {
            send503(entry, 'queue full');
            return false;
        }
        const bodyBytes = entry.body ? entry.body.length : 0;
        if (state.heldBodyBytes + bodyBytes > maxTotalHeldBodyBytes) {
            send503(entry, 'held body budget exceeded');
            return false;
        }
        entry.state = state;
        entry.waitTimer = setTimeout(() => {
            dropFromQueue(state, entry);
            send503(entry, 'wait timeout');
        }, maxWaitMs);
        entry.waitTimer.unref?.();
        state.queue.push(entry);
        state.heldBodyBytes += bodyBytes;
        return true;
    }

    // 要求本体を読み切ってから保持する。本体は handleRequest のため込みで
    // 集めており、ここでは到着待ちと上限超過の判定だけを行う。
    function holdRequest(state, entry) {
        const req = entry.req;
        if (entry.bodyTooLarge) {
            send503(entry, 'body too large to hold');
            req.destroy();
            return;
        }
        const budget = Math.max(0, maxTotalHeldBodyBytes - state.heldBodyBytes);
        const limit = Math.min(maxHeldBodyBytes, budget);
        const contentLength = Number(req.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > limit) {
            send503(entry, 'body too large to hold');
            req.destroy();
            return;
        }
        if (entry.bodyComplete) {
            entry.body = Buffer.concat(entry.chunks);
            entry.chunks = [];
            enqueue(state, entry);
            return;
        }
        const cleanup = () => {
            req.off('data', onData);
            req.off('end', onEnd);
            req.off('error', onError);
        };
        const onData = () => {
            if (entry.bodyTooLarge) {
                cleanup();
                send503(entry, 'body too large to hold');
                req.destroy();
            }
        };
        const onEnd = () => {
            cleanup();
            if (entry.bodyTooLarge) {
                send503(entry, 'body too large to hold');
                return;
            }
            entry.body = Buffer.concat(entry.chunks);
            entry.bodyComplete = true;
            entry.chunks = [];
            enqueue(state, entry);
        };
        const onError = () => {
            cleanup();
            if (!entry.settled) entry.settled = true;
        };
        req.on('data', onData);
        req.once('end', onEnd);
        req.once('error', onError);
    }

    function attemptProxy(state, entry, { fresh = false } = {}) {
        const headers = appendForwardedFor(stripHopByHop(entry.headers), entry.req);
        if (fresh) headers.connection = 'close';
        const health = isHealthCheck(state, entry.url);
        const pathname = String(entry.url || '').split('?')[0];
        // Health and readiness cannot wait behind file downloads/long polls,
        // or behind each other. Limit their concurrent connections separately.
        const agent = pathname === state.healthPath ? state.healthAgent
            : pathname === state.readyPath ? state.readyAgent : (fresh ? false : state.agent);
        if (agent) {
            const active = Object.values(agent.sockets).reduce((n, sockets) => n + sockets.length, 0);
            const queued = Object.values(agent.requests).reduce((n, requests) => n + requests.length, 0);
            if ((health && active >= agent.maxSockets)
                || (!health && active >= agent.maxSockets && queued >= maxQueued)) {
                send503(entry, 'upstream request capacity exhausted');
                return;
            }
        }
        const backendReq = http.request({
            host: state.host,
            port: state.internalPort,
            method: entry.method,
            path: entry.url,
            headers,
            agent,
        });
        let headersReceived = false;
        let failed = false;
        let headersTimer = null;
        let upstreamResponse = null;

        const releaseHeldBody = () => releaseReplayBody(entry);

        const clearHeadersTimer = () => {
            if (headersTimer) {
                clearTimeout(headersTimer);
                headersTimer = null;
            }
        };

        // req.aborted only describes an incomplete request body. A client
        // can also leave after sending its complete GET or during a response.
        // Always stop the matching upstream attempt on that downstream close.
        const detachCancellation = () => {
            entry.res.off('close', onDownstreamClose);
            entry.req.off('aborted', onDownstreamClose);
        };
        function onDownstreamClose() {
            detachCancellation();
            failed = true;
            clearHeadersTimer();
            releaseHeldBody();
            entry.req.unpipe(backendReq);
            upstreamResponse?.destroy();
            backendReq.destroy();
        }
        entry.res.once('close', onDownstreamClose);
        entry.req.once('aborted', onDownstreamClose);

        // 応答ヘッダーを待つ間だけ制限する。ヘッダーが届いた後のストリーミング
        // （SSE など）は対象外なので、長時間の配信は切られない。
        const attemptTimeout = health ? Math.min(backendTimeoutMs || 2000, 2000) : backendTimeoutMs;
        if (attemptTimeout > 0) {
            headersTimer = setTimeout(() => {
                headersTimer = null;
                if ((!health && headersReceived) || failed) return;
                failed = true;
                detachCancellation();
                try { upstreamResponse?.destroy(); backendReq.destroy(); } catch (_) {}
                releaseHeldBody();
                sendError(entry, 504, 'backend timeout', 'Gateway Timeout', 'The server did not respond in time. Please try again shortly.');
                if (closed) return;
                // 応答が返らないバックエンドが実際に落ちていれば停止扱いへ。
                probeBackend(state).then((alive) => {
                    if (!closed && !alive) markBackendDown(state);
                });
            }, attemptTimeout);
            headersTimer.unref?.();
        }

        // この要求だけ新規接続で一度やり直す。使い回した keep-alive ソケットが
        // 相手側で閉じられていた場合に、サーバー全体を停止扱いにしないため。
        const retryOnFreshConnection = () => {
            if (closed || entry.settled) return;
            if (entry.body || entry.bodyComplete) {
                if (!entry.body) {
                    entry.body = Buffer.concat(entry.chunks);
                    entry.chunks = [];
                }
                attemptProxy(state, entry, { fresh: true });
                return;
            }
            if (entry.bodyTooLarge) {
                releaseHeldBody();
                send503(entry, 'body too large to hold');
                return;
            }
            // 本体がまだ届いている途中なら、最後まで受け取ってから送り直す。
            entry.req.unpipe(backendReq);
            entry.req.resume();
            entry.req.once('end', () => {
                if (closed || entry.settled) return;
                if (entry.bodyTooLarge) {
                    releaseHeldBody();
                    send503(entry, 'body too large to hold');
                    return;
                }
                entry.body = Buffer.concat(entry.chunks);
                entry.chunks = [];
                entry.bodyComplete = true;
                attemptProxy(state, entry, { fresh: true });
            });
        };

        const handleDownFailure = () => {
            markBackendDown(state);
            if (isHealthCheck(state, entry.url)) {
                releaseHeldBody();
                send503(entry, 'health check not held');
                return;
            }
            if (entry.retried) {
                releaseHeldBody();
                send503(entry, 'backend failed on retry');
                return;
            }
            entry.retried = true;
            if (entry.bodyComplete) {
                if (!entry.body) {
                    entry.body = Buffer.concat(entry.chunks);
                    entry.chunks = [];
                }
                enqueue(state, entry);
            } else if (entry.bodyTooLarge) {
                releaseHeldBody();
                send503(entry, 'body too large to hold');
            } else {
                // 本体の到着を待ってから保持する。
                entry.req.unpipe(backendReq);
                holdRequest(state, entry);
            }
        };

        const failBeforeHeaders = (err) => {
            if (headersReceived || failed) return;
            failed = true;
            clearHeadersTimer();
            detachCancellation();
            try { backendReq.destroy(); } catch (_) {}
            const code = err && err.code;

            // 使い回した keep-alive ソケットを相手が閉じていただけの失敗は、
            // サーバー全体の停止と見なさず、その要求だけ新規接続で救う。
            if (backendReq.reusedSocket && !entry.freshRetried
                && (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED')) {
                entry.freshRetried = true;
                retryOnFreshConnection();
                return;
            }

            // 接続拒否は即ダウン。それ以外は /health で実死活を確かめてから決める。
            if (code === 'ECONNREFUSED' || !state.backendUp) {
                handleDownFailure();
                return;
            }
            probeBackend(state).then((alive) => {
                if (closed || entry.settled) return;
                if (!alive) {
                    handleDownFailure();
                    return;
                }
                if (!entry.freshRetried) {
                    entry.freshRetried = true;
                    retryOnFreshConnection();
                    return;
                }
                releaseHeldBody();
                send503(entry, 'backend failed on retry');
            });
        };

        backendReq.once('response', (backendRes) => {
            upstreamResponse = backendRes;
            headersReceived = true;
            if (!health) clearHeadersTimer();
            if (entry.settled || entry.res.destroyed) {
                backendRes.destroy();
                detachCancellation();
                try { entry.res.destroy(); } catch (_) {}
                return;
            }
            releaseHeldBody();
            try {
                entry.res.writeHead(backendRes.statusCode, stripHopByHop(backendRes.headers));
            } catch (_) {
                entry.res.destroy();
                return;
            }
            backendRes.pipe(entry.res);
            backendRes.once('error', () => entry.res.destroy());
            backendRes.once('aborted', () => entry.res.destroy());
            backendRes.once('end', () => { entry.settled = true; clearHeadersTimer(); detachCancellation(); });
        });
        backendReq.once('error', failBeforeHeaders);

        if (entry.body) {
            backendReq.end(entry.body);
        } else {
            entry.req.pipe(backendReq);
        }
    }

    function flushQueue(state) {
        if (closed || state.queue.length === 0) return;
        const held = state.queue.splice(0, state.queue.length);
        state.heldBodyBytes = 0;
        for (const entry of held) {
            if (entry.waitTimer) {
                clearTimeout(entry.waitTimer);
                entry.waitTimer = null;
            }
            if (entry.settled) continue;
            attemptProxy(state, entry);
        }
    }

    function handleRequest(state, req, res) {
        const entry = {
            state,
            method: req.method,
            url: req.url,
            headers: req.headers,
            req,
            res,
            chunks: [],
            bufferedBytes: 0,
            replayReleased: false,
            bodyTooLarge: false,
            body: null,
            bodyComplete: false,
            retried: false,
            settled: false,
            waitTimer: null,
        };
        // 転送しながら本体をためる。応答前に切れたら、ためた本体で保持して送り直す。
        let failed = false;
        const canBufferBody = entry.method !== 'GET' && entry.method !== 'HEAD';
        if (canBufferBody) {
            req.on('data', (chunk) => {
                if (failed || entry.settled || entry.replayReleased || entry.bodyTooLarge) return;
                if (entry.bufferedBytes + chunk.length <= maxHeldBodyBytes
                    && state.retainedBodyBytes + chunk.length <= maxTotalHeldBodyBytes) {
                    entry.chunks.push(chunk);
                    entry.bufferedBytes += chunk.length;
                    state.retainedBodyBytes += chunk.length;
                } else {
                    entry.bodyTooLarge = true;
                    releaseReplayBody(entry);
                }
            });
            req.once('end', () => {
                if (!failed && !entry.bodyTooLarge) {
                    entry.bodyComplete = true;
                }
            });
        } else {
            entry.bodyComplete = true;
        }
        req.once('error', () => { failed = true; });
        res.once('close', () => {
            if (!entry.settled) {
                entry.settled = true;
                failed = true;
                dropFromQueue(state, entry);
                releaseReplayBody(entry);
            }
        });
        if (!state.backendUp) {
            if (isHealthCheck(state, entry.url)) {
                send503(entry, 'health check not held');
                return;
            }
            holdRequest(state, entry);
            return;
        }
        attemptProxy(state, entry);
    }

    function handleUpgrade(state, req, socket, head) {
        if (!state.backendUp) {
            try {
                socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            } catch (_) {}
            socket.destroy();
            return;
        }
        const backend = net.connect(state.internalPort, state.host);
        let connected = false;
        const connectTimer = setTimeout(() => backend.destroy(new Error('backend connect timeout')), 2000);
        backend.once('connect', () => {
            clearTimeout(connectTimer);
            connected = true;
            const lines = [`${req.method} ${req.url} HTTP/1.1`];
            const raw = req.rawHeaders || [];
            let forwardedFor = null;
            for (let i = 0; i + 1 < raw.length; i += 2) {
                if (String(raw[i]).toLowerCase() === 'x-forwarded-for') {
                    forwardedFor = raw[i + 1];
                    continue;
                }
                lines.push(`${raw[i]}: ${raw[i + 1]}`);
            }
            const peer = req.socket?.remoteAddress;
            if (peer) {
                const clean = peer.startsWith('::ffff:') ? peer.slice('::ffff:'.length) : peer;
                lines.push(`X-Forwarded-For: ${forwardedFor ? `${forwardedFor}, ${clean}` : clean}`);
            } else if (forwardedFor) {
                lines.push(`X-Forwarded-For: ${forwardedFor}`);
            }
            backend.write(`${lines.join('\r\n')}\r\n\r\n`);
            if (head && head.length > 0) backend.write(head);
            socket.pipe(backend);
            backend.pipe(socket);
        });
        backend.once('error', () => {
            if (!connected) {
                markBackendDown(state);
                try {
                    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                } catch (_) {}
            }
            socket.destroy();
        });
        socket.once('error', () => backend.destroy());
        socket.once('close', () => { clearTimeout(connectTimer); backend.destroy(); });
        backend.once('close', () => { clearTimeout(connectTimer); socket.destroy(); });
    }

    async function start() {
        for (const state of states) {
            state.server = http.createServer((req, res) => handleRequest(state, req, res));
            state.server.on('upgrade', (req, socket, head) => handleUpgrade(state, req, socket, head));
            state.server.on('clientError', (err, socket) => {
                try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (_) {}
                socket.destroy();
            });
            await new Promise((resolve, reject) => {
                state.server.once('error', reject);
                state.server.listen(state.publicPort, state.publicHost, () => {
                    state.server.off('error', reject);
                    log(`${state.name}: listening on :${state.publicPort} -> ${state.host}:${state.internalPort}`);
                    resolve();
                });
            });
        }
        return { states };
    }

    async function close() {
        closed = true;
        for (const state of states) {
            stopProbing(state);
            for (const entry of state.queue.splice(0, state.queue.length)) {
                if (entry.waitTimer) clearTimeout(entry.waitTimer);
                send503(entry, 'gate shutting down');
            }
            state.heldBodyBytes = 0;
            state.agent?.destroy();
            state.healthAgent?.destroy();
            state.readyAgent?.destroy();
            if (state.server) {
                await new Promise((resolve) => {
                    state.server.close(resolve);
                    state.server.closeAllConnections?.();
                });
            }
        }
    }

    return { start, close, states };
}

function routesFromConfig(config) {
    const gate = config.restartGate || {};
    const apiEndpoint = config.server?.apiEndpoint || '/server';
    const healthPrefix = apiEndpoint === '/' ? '' : apiEndpoint;
    const routes = [{
        name: 'api',
        publicPort: config.server.port,
        internalPort: gate.internalPort,
        host: config.server.listenHost || '127.0.0.1',
        publicHost: config.server.listenHost || '',
        healthPath: `${healthPrefix}/health`,
        readyPath: `${healthPrefix}/ready`,
    }];
    if (config.userFiles?.port) {
        routes.push({
            name: 'user-files',
            publicPort: config.userFiles.port,
            internalPort: gate.userFilesInternalPort,
            host: config.userFiles.listenHost || '127.0.0.1',
            publicHost: config.userFiles.listenHost || '',
            healthPath: null,
            readyPath: null,
        });
    }
    if (config.sharePort) {
        routes.push({
            name: 'share',
            publicPort: config.sharePort,
            internalPort: gate.shareInternalPort,
            host: config.shareListenHost || '127.0.0.1',
            publicHost: config.shareListenHost || '',
            healthPath: null,
            readyPath: null,
        });
    }
    return routes;
}

async function main() {
    loadDotEnv();
    const config = require('./config');
    const gate = config.restartGate || {};
    if (!gate.enabled) {
        console.error('[restart-gate] restartGate is not enabled. Set restartGate.enabled or NYAITTER_RESTART_GATE=1.');
        process.exit(1);
    }
    const instance = createRestartGate({
        routes: routesFromConfig(config),
        maxQueued: gate.maxQueued,
        maxWaitMs: gate.maxWaitMs,
        maxHeldBodyBytes: gate.maxHeldBodyBytes,
        maxTotalHeldBodyBytes: gate.maxTotalHeldBodyBytes,
        backendTimeoutMs: gate.backendTimeoutMs,
    });
    const shutdown = async () => {
        await instance.close();
        process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    try {
        await instance.start();
    } catch (err) {
        console.error('[restart-gate] Failed to listen:', err.message);
        process.exit(1);
    }
}

if (require.main === module) {
    void main();
}

module.exports = { createRestartGate, routesFromConfig, loadDotEnv };
