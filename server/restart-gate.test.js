'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createRestartGate, loadDotEnv } = require('./restart-gate');

function freePort() {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

function httpRequest(port, { method = 'GET', path = '/', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        req.on('error', reject);
        if (body !== null) req.write(body);
        req.end();
    });
}

function echoBackend() {
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            res.writeHead(201, { 'Content-Type': 'text/plain', 'X-Echo': 'yes' });
            res.end(`got:${req.method}:${req.url}:${body.toString('utf8')}`);
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
}

async function startGate(route, limits = {}) {
    const publicPort = await freePort();
    const gate = createRestartGate({
        routes: [{ name: 'test', publicPort, internalPort: route.internalPort, host: '127.0.0.1', publicHost: '127.0.0.1', healthPath: '/health', readyPath: '/ready' }],
        probeIntervalMs: 20,
        ...limits,
    });
    await gate.start();
    return { gate, publicPort };
}

test('appends the client address to X-Forwarded-For when proxying', async (t) => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(String(req.headers['x-forwarded-for'] || ''));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { gate, publicPort } = await startGate({ internalPort: server.address().port });
    t.after(() => gate.close());

    const plain = await httpRequest(publicPort, { path: '/' });
    assert.equal(plain.body, '127.0.0.1');

    const forwarded = await httpRequest(publicPort, {
        path: '/',
        headers: { 'X-Forwarded-For': '1.2.3.4' },
    });
    assert.equal(forwarded.body, '1.2.3.4, 127.0.0.1');
});

test('returns 503 at once for a health check whose proxy fails mid-flight', async (t) => {
    const { server, port } = await echoBackend();
    const { gate, publicPort } = await startGate({ internalPort: port }, { maxWaitMs: 10000 });
    t.after(() => gate.close());

    const ok = await httpRequest(publicPort, { path: '/health' });
    assert.equal(ok.status, 201);

    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    const res = await httpRequest(publicPort, { path: '/health' });
    assert.equal(res.status, 503);
    assert.ok(Date.now() - started < 2000);
});

test('does not hold health checks while the backend is down', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { maxWaitMs: 5000 });
    t.after(() => gate.close());

    const held = httpRequest(publicPort, { path: '/held' });
    // 先の要求の転送失敗でゲートが停止を検知するまで待つ。
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    const health = await httpRequest(publicPort, { path: '/health' });
    assert.equal(health.status, 503);
    assert.ok(Date.now() - started < 1000);

    const backend = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(req.url === '/health' ? 'ok' : 'back');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());

    const res = await held;
    assert.equal(res.status, 200);
    assert.equal(res.body, 'back');
});

test('treats the backend as down while its health check fails', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { maxWaitMs: 400 });
    t.after(() => gate.close());

    // First request marks the backend down and is held.
    const first = httpRequest(publicPort, { path: '/held' });
    await new Promise((resolve) => setTimeout(resolve, 150));

    // This backend answers TCP and other paths, but its health check fails.
    const backend = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(503);
            res.end('not ready');
            return;
        }
        res.writeHead(200);
        res.end('backend-body');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());
    await new Promise((resolve) => setTimeout(resolve, 300));

    const res = await httpRequest(publicPort, { path: '/later' });
    assert.equal(res.status, 503);
    assert.match(res.body, /restarting/);
    const firstRes = await first;
    assert.equal(firstRes.status, 503);
    assert.match(firstRes.body, /restarting/);
});

test('proxies GET and POST with body to the backend', async (t) => {
    const { server, port } = await echoBackend();
    t.after(() => server.close());
    const { gate, publicPort } = await startGate({ internalPort: port });
    t.after(() => gate.close());

    const get = await httpRequest(publicPort, { path: '/hello' });
    assert.equal(get.status, 201);
    assert.equal(get.headers['x-echo'], 'yes');
    assert.equal(get.body, 'got:GET:/hello:');

    const post = await httpRequest(publicPort, {
        method: 'POST', path: '/echo', body: 'abc',
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '3' },
    });
    assert.equal(post.status, 201);
    assert.equal(post.body, 'got:POST:/echo:abc');
});

test('holds requests while the backend is down and delivers them after it returns', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort });
    t.after(() => gate.close());

    const pending = httpRequest(publicPort, { path: '/held' });
    await new Promise((resolve) => setTimeout(resolve, 150));

    const backend = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('back');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());

    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body, 'back');
});

test('returns 503 for requests beyond the queue limit', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { maxQueued: 3 });
    t.after(() => gate.close());

    const pending = Array.from({ length: 6 }, () => httpRequest(publicPort, { path: '/' }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const backend = http.createServer((req, res) => {
        res.writeHead(200);
        res.end('ok');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());

    const results = await Promise.all(pending);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 200, 503, 503, 503]);
});

test('returns 503 when the wait time is exceeded', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { maxWaitMs: 150 });
    t.after(() => gate.close());

    const started = Date.now();
    const res = await httpRequest(publicPort, { path: '/' });
    assert.equal(res.status, 503);
    assert.ok(Date.now() - started >= 100);
});

test('returns 503 at once for a body too large to hold', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate(
        { internalPort },
        { maxHeldBodyBytes: 100, maxTotalHeldBodyBytes: 100 },
    );
    t.after(() => gate.close());

    const started = Date.now();
    const res = await httpRequest(publicPort, {
        method: 'POST', path: '/', body: 'x'.repeat(200),
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '200' },
    });
    assert.equal(res.status, 503);
    assert.ok(Date.now() - started < 1000);
});

test('retries once when the backend drops a request before responding', async (t) => {
    const internalPort = await freePort();
    let first = true;
    const backend = http.createServer((req, res) => {
        if (first) {
            first = false;
            req.socket.destroy();
            return;
        }
        res.writeHead(200);
        res.end('second-try');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());
    const { gate, publicPort } = await startGate({ internalPort });
    t.after(() => gate.close());

    const res = await httpRequest(publicPort, { path: '/flaky' });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'second-try');
});

test('proxies WebSocket upgrades while the backend is up and cuts them while it is down', async (t) => {
    const { server, port } = await echoBackend();
    const { WebSocketServer } = WebSocket;
    const wsServer = new WebSocketServer({ server });
    wsServer.on('connection', (ws) => {
        ws.on('message', (message) => ws.send(`echo:${message}`));
    });
    t.after(() => { wsServer.close(); server.close(); });
    const { gate, publicPort } = await startGate({ internalPort: port });
    t.after(() => gate.close());

    const ws = new WebSocket(`ws://127.0.0.1:${publicPort}/`);
    const echoed = await new Promise((resolve, reject) => {
        ws.on('open', () => ws.send('hello'));
        ws.on('message', (message) => resolve(message.toString()));
        ws.on('error', reject);
    });
    assert.equal(echoed, 'echo:hello');
    ws.close();

    // Backend stops: a new upgrade is cut at once instead of held.
    await new Promise((resolve) => server.close(resolve));
    wsServer.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const down = new WebSocket(`ws://127.0.0.1:${publicPort}/`);
    const outcome = await new Promise((resolve) => {
        down.on('open', () => resolve('open'));
        down.on('error', () => resolve('error'));
        down.on('unexpected-response', () => resolve('unexpected-response'));
        setTimeout(() => resolve('timeout'), 2000);
    });
    assert.notEqual(outcome, 'open');
    assert.notEqual(outcome, 'timeout');
    down.close();
});

test('rescues a request whose reused keep-alive socket was reset without marking the backend down', async (t) => {
    const internalPort = await freePort();
    const logs = [];
    let connections = 0;
    let staleResets = 0;
    const backend = net.createServer((socket) => {
        connections += 1;
        const connection = connections;
        let buffer = '';
        socket.on('error', () => {});
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            let index;
            while ((index = buffer.indexOf('\r\n\r\n')) !== -1) {
                const firstLine = buffer.slice(0, index).split('\r\n')[0];
                buffer = buffer.slice(index + 4);
                const requestPath = firstLine.split(' ')[1];
                if (connection === 1 && requestPath === '/stale') {
                    staleResets += 1;
                    socket.resetAndDestroy();
                    return;
                }
                const body = requestPath === '/first' ? 'first' : 'fresh';
                socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`);
            }
        });
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());
    const { gate, publicPort } = await startGate({ internalPort }, { logger: { log: (message) => logs.push(message) } });
    t.after(() => gate.close());

    const first = await httpRequest(publicPort, { path: '/first' });
    assert.equal(first.status, 200);
    assert.equal(first.body, 'first');

    const second = await httpRequest(publicPort, { path: '/stale' });
    assert.equal(second.status, 200);
    assert.equal(second.body, 'fresh');
    assert.equal(staleResets, 1);
    assert.equal(gate.states[0].backendUp, true);
    assert.ok(!logs.some((line) => line.includes('backend down')));
    assert.ok(!logs.some((line) => line.includes('backend up')));
});

test('confirms health before marking the backend down when a fresh connection drops', async (t) => {
    const internalPort = await freePort();
    const logs = [];
    let dropped = false;
    const backend = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
            return;
        }
        if (req.url === '/boom' && !dropped) {
            dropped = true;
            req.socket.destroy();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('recovered');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());
    const { gate, publicPort } = await startGate({ internalPort }, { logger: { log: (message) => logs.push(message) } });
    t.after(() => gate.close());

    const res = await httpRequest(publicPort, { path: '/boom' });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'recovered');
    assert.equal(gate.states[0].backendUp, true);
    assert.ok(!logs.some((line) => line.includes('backend down')));
});

test('returns 504 when the backend never sends response headers and keeps streaming responses intact', async (t) => {
    const internalPort = await freePort();
    const backend = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
            return;
        }
        if (req.url === '/hang') {
            return;
        }
        if (req.url === '/stream') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: start\n\n');
            setTimeout(() => res.end('data: end\n\n'), 400);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => {
        backend.closeAllConnections?.();
        backend.close();
    });
    const { gate, publicPort } = await startGate({ internalPort }, { backendTimeoutMs: 150 });
    t.after(() => gate.close());

    const started = Date.now();
    const hang = await httpRequest(publicPort, { path: '/hang' });
    const elapsed = Date.now() - started;
    assert.equal(hang.status, 504);
    assert.equal(JSON.parse(hang.body).error, 'Gateway Timeout');
    assert.ok(elapsed >= 100 && elapsed < 1500);
    assert.equal(gate.states[0].backendUp, true);

    const after = await httpRequest(publicPort, { path: '/ok' });
    assert.equal(after.status, 200);

    const stream = await httpRequest(publicPort, { path: '/stream' });
    assert.equal(stream.status, 200);
    assert.equal(stream.body, 'data: start\n\ndata: end\n\n');
});

test('never runs overlapping probes and stops probing after recovery', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { probeIntervalMs: 20, maxWaitMs: 3000 });
    t.after(() => gate.close());

    const held = httpRequest(publicPort, { path: '/held' });
    await new Promise((resolve) => setTimeout(resolve, 120));

    let inFlight = 0;
    let maxInFlight = 0;
    let probes = 0;
    const backend = http.createServer((req, res) => {
        if (req.url === '/health') {
            probes += 1;
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            setTimeout(() => {
                inFlight -= 1;
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('ok');
            }, 120);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('back');
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => {
        backend.closeAllConnections?.();
        backend.close();
    });

    const res = await held;
    assert.equal(res.status, 200);
    assert.equal(res.body, 'back');
    assert.equal(maxInFlight, 1);
    assert.equal(gate.states[0].probeTimer, null);
    const probesAtRecovery = probes;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(probes, probesAtRecovery);
});

test('loads PUBLIC_URL and other needed settings from the dotenv file', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-gate-env-'));
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, [
        'PUBLIC_URL="https://public.example.test"',
        'NODE_ENV=production',
        'NYAITTER_RESTART_GATE=1',
        'UNRELATED_SETTING=keep-out',
        '',
    ].join('\n'));
    const keys = ['PUBLIC_URL', 'NODE_ENV', 'NYAITTER_RESTART_GATE', 'UNRELATED_SETTING'];
    const saved = {};
    for (const key of keys) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
    t.after(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });

    loadDotEnv(envPath);
    assert.equal(process.env.PUBLIC_URL, 'https://public.example.test');
    assert.equal(process.env.NODE_ENV, 'production');
    assert.equal(process.env.NYAITTER_RESTART_GATE, '1');
    assert.equal(process.env.UNRELATED_SETTING, undefined);

    delete process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = 'https://existing.example.test';
    loadDotEnv(envPath);
    assert.equal(process.env.PUBLIC_URL, 'https://existing.example.test');
});

test('holds a POST and forwards its body unchanged after the backend returns', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort });
    t.after(() => gate.close());

    const pending = httpRequest(publicPort, {
        method: 'POST', path: '/save', body: '{"a":1}',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '7' },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const backend = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(Buffer.concat(chunks));
        });
    });
    await new Promise((resolve) => backend.listen(internalPort, '127.0.0.1', resolve));
    t.after(() => backend.close());

    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body, '{"a":1}');
});

async function until(condition, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() >= deadline) throw new Error('condition did not become true');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

test('health stays available when all ordinary upstream connections are occupied', async (t) => {
    const active = new Set();
    const backend = http.createServer((req, res) => {
        if (['/health', '/ready', '/status'].includes(req.url)) return res.end('ok');
        active.add(res);
        res.once('close', () => active.delete(res));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write('start');
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, { backendTimeoutMs: 300 });
    const upstreamLimit = gate.states[0].agent.maxSockets;
    const clients = [];
    t.after(async () => {
        for (const req of clients) req.destroy();
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    for (let i = 0; i < upstreamLimit; i++) {
        const req = http.get({ host: '127.0.0.1', port: publicPort, path: '/stream', agent: false }, res => res.resume());
        req.on('error', () => {});
        clients.push(req);
    }
    await until(() => active.size === upstreamLimit);
    const healthDirect = await httpRequest(backend.address().port, { path: '/health' });
    assert.equal(healthDirect.status, 200);
    const health = await httpRequest(publicPort, { path: '/health' });
    assert.equal(health.status, 200);
    const ready = await httpRequest(publicPort, { path: '/ready' });
    assert.equal(ready.status, 200);
    // Ordinary requests also recover promptly without restarting the gate.
    const status = httpRequest(publicPort, { path: '/status' });
    await until(() => Object.values(gate.states[0].agent.requests).some(queue => queue.length));
    for (const req of clients) req.destroy();
    assert.equal((await status).status, 200);
    await until(() => active.size === 0);
});

test('closing the downstream during a partial response releases the upstream socket', async (t) => {
    let active = 0;
    const backend = http.createServer((req, res) => {
        active++;
        res.once('close', () => active--);
        res.writeHead(200);
        res.write('partial response');
        // The upstream intentionally never completes.
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, { backendTimeoutMs: 300 });
    let client;
    t.after(async () => {
        client?.destroy();
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    await new Promise((resolve, reject) => {
        client = http.get({ host: '127.0.0.1', port: publicPort, agent: false }, res => {
            res.on('error', () => {});
            res.once('data', resolve);
        });
        client.once('error', reject);
    });
    assert.equal(active, 1);
    client.destroy();
    await until(() => active === 0, 500);
});

test('an aborted partial health probe cannot prevent restart recovery', async (t) => {
    const internalPort = await freePort();
    const { gate, publicPort } = await startGate({ internalPort }, { maxWaitMs: 1500 });
    let firstProbe = true;
    const pending = httpRequest(publicPort, { path: '/held' });
    await until(() => !gate.states[0].backendUp);
    const backend = http.createServer((req, res) => {
        if (req.url === '/health' && firstProbe) {
            firstProbe = false;
            res.writeHead(200, { 'Content-Length': '10' });
            res.write('x', () => setTimeout(() => res.socket?.destroy(), 10));
            return;
        }
        res.end('ok');
    });
    t.after(async () => {
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    await new Promise(resolve => backend.listen(internalPort, '127.0.0.1', resolve));
    const result = await pending;
    assert.equal(result.status, 200);
    assert.equal(gate.states[0].backendUp, true);
});


test('abandoned requests before response headers release their connection for ordinary traffic', async (t) => {
    let active = 0;
    const backend = http.createServer((req, res) => {
        if (req.url === '/status') return res.end('ok');
        active++;
        res.once('close', () => active--);
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, { backendTimeoutMs: 1000 });
    gate.states[0].agent.maxSockets = 2;
    const clients = [];
    t.after(async () => {
        for (const req of clients) req.destroy();
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    for (let i = 0; i < 2; i++) {
        const req = http.get({ host: '127.0.0.1', port: publicPort, agent: false });
        req.on('error', () => {});
        clients.push(req);
    }
    await until(() => active === 2);
    const status = httpRequest(publicPort, { path: '/status' });
    await until(() => Object.values(gate.states[0].agent.requests).some(queue => queue.length));
    for (const req of clients) req.destroy();
    assert.equal((await status).status, 200);
    await until(() => active === 0);
});

test('overloaded ordinary admission rejects beyond the finite queue budget', async (t) => {
    let active = 0;
    const backend = http.createServer((req, res) => {
        if (req.url === '/health' || req.url === '/status') return res.end('ok');
        active++;
        res.once('close', () => active--);
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, { backendTimeoutMs: 1000, maxQueued: 1 });
    gate.states[0].agent.maxSockets = 1;
    const client = http.get({ host: '127.0.0.1', port: publicPort, agent: false });
    client.on('error', () => {});
    t.after(async () => {
        client.destroy();
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    await until(() => active === 1);
    const pending = httpRequest(publicPort, { path: '/status' });
    await until(() => Object.values(gate.states[0].agent.requests).some(queue => queue.length));
    assert.equal((await httpRequest(publicPort, { path: '/status' })).status, 503);
    assert.equal((await httpRequest(publicPort, { path: '/health' })).status, 200);
    client.destroy();
    assert.equal((await pending).status, 200);
});

test('readiness waiting for the database cannot consume health capacity', async (t) => {
    let active = 0;
    const backend = http.createServer((req, res) => {
        if (req.url === '/ready') {
            active++;
            res.once('close', () => active--);
            return;
        }
        res.end('ok');
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, { backendTimeoutMs: 400 });
    t.after(async () => {
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    const pending = Array.from({ length: gate.states[0].readyAgent.maxSockets }, () => httpRequest(publicPort, { path: '/ready' }));
    await until(() => active === gate.states[0].readyAgent.maxSockets);
    assert.equal((await httpRequest(publicPort, { path: '/health' })).status, 200);
    assert.equal((await httpRequest(publicPort, { path: '/ready' })).status, 503);
    assert.deepEqual((await Promise.all(pending)).map(result => result.status), [504, 504]);
    await until(() => active === 0);
});

test('simultaneous request bodies share a finite replay budget but stream unchanged', async (t) => {
    const received = [];
    const pendingResponses = [];
    const backend = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            received.push(Buffer.concat(chunks).toString());
            pendingResponses.push(res);
        });
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    const { gate, publicPort } = await startGate({ internalPort: backend.address().port }, {
        maxHeldBodyBytes: 16, maxTotalHeldBodyBytes: 16, backendTimeoutMs: 1000,
    });
    t.after(async () => {
        backend.closeAllConnections?.();
        backend.close();
        await gate.close();
    });
    const bodies = ['first-123456', 'second-12345'];
    const post = body => httpRequest(publicPort, {
        method: 'POST', body, headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    });
    const first = post(bodies[0]);
    await until(() => received.length === 1);
    assert.equal(gate.states[0].retainedBodyBytes, 12);
    const second = post(bodies[1]);
    await until(() => received.length === 2);
    assert.equal(gate.states[0].retainedBodyBytes, 12);
    assert.deepEqual(received, bodies);
    for (const res of pendingResponses) res.end('ok');
    assert.deepEqual((await Promise.all([first, second])).map(result => result.status), [200, 200]);
    assert.equal(gate.states[0].retainedBodyBytes, 0);
});
