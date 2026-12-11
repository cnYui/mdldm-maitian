import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

test('imports MP4 once, lists the four drafts, and saves copy without preparing a publish', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mt-occ-'));
  let server;
  try {
    process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
    process.env.MAITIAN_DB = path.join(dir, 'test.db');
    process.env.MAITIAN_OPENCHATCUT_TOKEN = 'test-handoff';
    await fs.writeFile(process.env.MAITIAN_CONFIG, JSON.stringify({ rootPath: dir, web: { port: 0, key: 'test-board' } }));
    const { db } = await import('../src/db.mjs');
    await import('../src/followers.mjs');
    const { startWeb } = await import('../src/web.mjs');
    const { request } = await import('node:http');
    server = startWeb();
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const id = randomUUID(), name = '测试成片';
    const dest = `${url}/api/openchatcut/import?${new URLSearchParams({ id, name })}`;
    const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
    const video = (body, headers = {}) => new Promise((resolve, reject) => {
      const req = request(dest, { method: 'PUT', headers: { 'content-type': 'video/mp4', ...headers } }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(await video(mp4), 401);
    const auth = { authorization: 'Bearer test-handoff' };
    assert.equal(await video(mp4, { ...auth, origin: 'https://elsewhere.test' }), 401);
    assert.equal(await video(Buffer.from('invalid'), auth), 400);
    const racing = await Promise.all([video(mp4, auth), video(mp4, auth)]);
    assert.deepEqual(racing.sort(), [200, 201]);

    const ep = `occ-${id}`, cookie = { cookie: 'mt_key=test-board' };
    const episode = async () => (await fetch(`${url}/api/episode?id=${ep}`, { headers: cookie })).json();
    const imported = await episode();
    assert.equal(imported.name, name);
    assert.deepEqual(imported.tasks.map(t => [t.platform, t.state]), ['douyin', 'xhs', 'bilibili', 'channels'].map(p => [p, 'planned']));
    assert.deepEqual(await fs.readFile(path.join(imported.dir, '成片.mp4')), mp4);
    const platforms = Object.fromEntries(Object.keys(imported.openChatCut.platforms).map(p => [p, { title: '剪辑后的测试标题', body: '测试文案', tags: '#测试' }]));
    const saved = await fetch(`${url}/api/openchatcut/draft?id=${ep}`, {
      method: 'POST', headers: { ...cookie, 'content-type': 'application/json' }, body: JSON.stringify({ platforms }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await episode()).openChatCut.platforms.channels.shortTitle, '剪辑后的测试标题');
    assert.equal((await episode()).openChatCut.lastAction, null);
    db.close();
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
