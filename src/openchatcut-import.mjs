import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { db, getEpisode, getTasks, LOCKED, log, setTask, upsertEpisode } from './db.mjs';

export const OPENCHATCUT_PLATFORMS = ['douyin', 'xhs', 'bilibili', 'channels'];
const MAX_VIDEO_BYTES = 10 * 1024 ** 3;
const VIDEO = '成片.mp4';
const problem = (status, message) => Object.assign(new Error(message), { status });

export function openChatCutAuthorized(req, token) {
  if (!token || req.headers.origin || req.headers['sec-fetch-site']) return false;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false;
  const expected = Buffer.from(`Bearer ${token}`), actual = Buffer.from(req.headers.authorization || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function initialPlatform(id, name) {
  const title = n => Array.from(name).slice(0, n).join('');
  if (id === 'channels') return { shortTitle: title(16), body: '', topics: [], covers: [] };
  if (id === 'bilibili') return { title: title(80), desc: '', tags: [], covers: [] };
  return { title: title(id === 'xhs' ? 20 : 30), body: '', topics: [], covers: [] };
}

function register(dir, project) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!getEpisode(project.id)) {
      upsertEpisode({ id: project.id, name: project.name, dir });
      for (const id of OPENCHATCUT_PLATFORMS) setTask(project.id, id, 'planned', 'OpenChatCut 成片已接收');
      log(project.id, '', 'plan', 'OpenChatCut 成片已接收');
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export async function importOpenChatCutVideo(req, rootPath, uploadId, name) {
  if (!/^[a-f0-9-]{36}$/.test(uploadId) || !name.trim() || name.length > 240) throw problem(400, '成片信息无效');
  if (req.headers['content-type'] !== 'video/mp4') throw problem(415, '请发送 MP4 成片');
  if (Number(req.headers['content-length']) > MAX_VIDEO_BYTES) throw problem(413, '成片超过 10 GiB');
  if (!rootPath || !existsSync(rootPath)) throw problem(503, '麦田发布目录不可用');
  const root = path.resolve(rootPath, 'OpenChatCut');
  await mkdir(root, { recursive: true });
  const id = `occ-${uploadId}`, dir = path.join(root, id);
  const manifest = path.join(dir, 'publish.json');
  // A previous attempt may have delivered the file but lost the response or DB write.
  if (existsSync(manifest)) {
    req.resume();
    register(dir, JSON.parse(readFileSync(manifest, 'utf8')));
    return { id, created: false };
  }
  const staging = await mkdtemp(path.join(root, '.incoming-'));
  try {
    let size = 0, header = Buffer.alloc(0);
    const check = new Transform({ transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > MAX_VIDEO_BYTES) return done(problem(413, '成片超过 10 GiB'));
      if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
      done(null, chunk);
    } });
    // Pipe through a transform so a validation failure can return an HTTP response.
    req.once('error', error => check.destroy(error));
    req.once('aborted', () => check.destroy(new Error('成片传输已中断')));
    req.pipe(check);
    await pipeline(check, createWriteStream(path.join(staging, VIDEO)));
    if (size < 12 || header.toString('ascii', 4, 8) !== 'ftyp') throw problem(400, '无法识别 MP4 成片');
    const project = { version: 1, id, name: name.trim(), source: 'OpenChatCut', video: VIDEO, covers: {}, platforms: Object.fromEntries(OPENCHATCUT_PLATFORMS.map(p => [p, initialPlatform(p, name.trim())])) };
    writeFileSync(path.join(staging, 'publish.json'), JSON.stringify(project, null, 2) + '\n');
    try { renameSync(staging, dir); }
    catch (error) {
      if (!existsSync(manifest)) throw error;
      register(dir, JSON.parse(readFileSync(manifest, 'utf8')));
      return { id, created: false };
    }
    register(dir, project);
    return { id, created: true };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export function saveOpenChatCutCopy(ep, project, form) {
  const tasks = getTasks(ep.id);
  const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  for (const id of OPENCHATCUT_PLATFORMS) {
    if (tasks.some(t => t.platform === id && (LOCKED.includes(t.state) || t.state === 'running'))) continue;
    const entry = form.platforms?.[id];
    if (!entry || typeof entry !== 'object') throw problem(400, '缺少平台文案');
    const title = text(entry.title, 200), body = text(entry.body, 5000);
    const tags = text(entry.tags, 1000).split(/[\s,，]+/).map(tag => tag.replace(/^#/, '')).filter(Boolean);
    const previous = project.platforms[id];
    project.platforms[id] = { ...previous, ...(id === 'channels' ? { shortTitle: title, body, topics: tags }
      : id === 'bilibili' ? { title, desc: body, tags } : { title, body, topics: tags }) };
  }
  const coverFiles = { '16x9': ['bilibili'], '3x4': ['xhs', 'douyin', 'channels'], '4x3': ['douyin', 'channels'] };
  const uploads = [];
  for (const [ratio, platforms] of Object.entries(coverFiles)) {
    const input = form.covers?.[ratio];
    if (!input) continue;
    const data = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(input);
    if (!data || data[2].length > 7 * 1024 ** 2) throw problem(400, '封面需要 JPG 或 PNG，且不能超过 5 MiB');
    const bytes = Buffer.from(data[2], 'base64'), png = data[1] === 'png';
    const signature = png ? '89504e470d0a1a0a' : 'ffd8ff';
    if (bytes.length > 5 * 1024 ** 2 || !bytes.toString('hex', 0, signature.length / 2).startsWith(signature)) throw problem(400, '封面格式无效或超过 5 MiB');
    uploads.push({ ratio, platforms, bytes, file: `封面/cover-${ratio}-${randomUUID()}.${png ? 'png' : 'jpg'}` });
  }
  for (const { ratio, platforms, bytes, file } of uploads) {
    mkdirSync(path.join(ep.dir, '封面'), { recursive: true });
    writeFileSync(path.join(ep.dir, file), bytes);
    project.covers[ratio] = file;
    for (const id of platforms) {
      if (tasks.some(t => t.platform === id && (LOCKED.includes(t.state) || t.state === 'running'))) continue;
      const covers = project.platforms[id].covers;
      if (!covers.includes(ratio)) covers.push(ratio);
    }
  }
  const manifest = path.join(ep.dir, 'publish.json'), temporary = manifest + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(project, null, 2) + '\n');
  renameSync(temporary, manifest);
}
