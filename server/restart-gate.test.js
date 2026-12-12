'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const WebSocket = require('ws');
const { createRestartGate } = require('./restart-gate');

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
