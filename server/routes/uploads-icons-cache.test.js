'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const childScript = `
  const root=process.env.FIXTURE_REPO;
  require(require.resolve('dotenv',{paths:[root]})).config=()=>({parsed:{}});
  require(root+'/server/utils/operatorControl').startOperatorControlServer=async()=>({socketPath:'unused',close:async()=>{}});
  const fs=require('node:fs').promises;
  const read=fs.readFile;
  let sourceReads=0;
  fs.readFile=function(file,...opts){
    if (typeof file==='string' && file.endsWith('/uploads/icons/fixture.png')) sourceReads++;
    return read.call(this,file,...opts);
  };
  process.on('message',()=>process.send(sourceReads));
  require(root+'/server/index.js');
`;

async function port() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

for (const separate of [false, true]) test(`小さなアイコンの304とHEADで画像を再び読み込まない (専用ポート: ${separate})`, async t => {
  if (existsSync(path.join(root, 'server/config.json'))) {
    t.skip('ローカルの運用設定を使用しない');
    return;
  }
  const sharp = require('sharp');
  const [apiPort, sharePort, filesPort] = await Promise.all([port(), port(), port()]);
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'nyaitter-icon-'));
  const makeImage = size => sharp({create:{width:size,height:size,channels:3,background:'#48ac69'}}).png().toBuffer();
  await fs.mkdir(path.join(dir, 'uploads/icons'), { recursive: true });
  const filename = path.join(dir, 'uploads/icons/fixture.png');
  const original = await makeImage(64);
  await fs.writeFile(filename, original);
  const child = spawn(process.execPath, ['-e', childScript], { cwd: dir, stdio:['ignore','pipe','pipe','ipc'], env: {
    PATH: process.env.PATH, NODE_ENV: 'test', DB_ADAPTER: 'memory', STORAGE_ADAPTER: 'local', FIXTURE_REPO: root,
    PORT: String(apiPort), SHARE_PORT: String(sharePort), NYAITTER_HOST: '127.0.0.1',
    NYAITTER_API_ENDPOINT: '/api', NYAITTER_USER_FILES_ENDPOINT: '/assets',
    ...(separate ? { NYAITTER_USER_FILES_PORT: String(filesPort) } : {}),
    GUEST_BROWSING_DISABLED: 'true',
  } });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { logs += text; });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
    await fs.rm(dir, { recursive:true, force:true });
  });
  const base = 'http://127.0.0.1:' + (separate ? filesPort : apiPort);
  const get = (opts = {}) => fetch(base + '/assets/icons/fixture.png', { cache:'force-cache', ...opts, signal:AbortSignal.timeout(4000) });
  let initial;
  for (let i = 0; i < 90 && !initial && child.exitCode == null; i++) {
    try { initial = await get(); } catch (_) { await new Promise(resolve => setTimeout(resolve, 40)); }
  }
  assert.ok(initial, logs);
  assert.equal(initial.status, 200);
  assert.deepEqual(Buffer.from(await initial.arrayBuffer()), original);
  assert.match(initial.headers.get('cache-control'), /immutable/);
  const etag = initial.headers.get('etag');
  const revalidate = await get({headers:{'if-none-match':etag}});
  assert.equal(revalidate.status, 304);
  const head = await get({method:'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(original.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const range = await get({headers:{range:'bytes=0-7'}});
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), original.subarray(0,8));
  async function reads() {
    const result = once(child, 'message');
    child.send('reads');
    const [count] = await result;
    return count;
  }
  assert.equal(await reads(), 1, 'four HTTP requests should probe the same source only once');

  // 同じURLのファイルを交換したら、古い判定のまま配信しない。
  const large = await makeImage(850);
  await fs.writeFile(filename, large);
  const response = await get({headers:{'if-none-match':etag}});
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal((await sharp(bytes).metadata()).width, 512);
  assert.notEqual(response.headers.get('etag'),etag);
  assert.equal((await get({headers:{'if-none-match':response.headers.get('etag')}})).status,304);
  assert.equal(await reads(), 2);
});
