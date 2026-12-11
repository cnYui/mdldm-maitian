import { randomUUID } from 'node:crypto';
import { db } from './db.mjs';

export const PRODUCTION_STATES = ['planned', 'editing', 'review', 'done', 'published', 'cancelled'];
const error = (status, message) => Object.assign(new Error(message), { status });

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw error(400, '请选择有效日期');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) throw error(400, '请选择有效日期');
  return +parsed;
}

function string(value, limit, label) {
  if (typeof value !== 'string' || value.trim().length > limit) throw error(400, `${label}不能超过 ${limit} 字`);
  return value.trim();
}

function driveFolder(value) {
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw error(400, '请输入 Google Drive 文件夹链接'); }
  const validPath = /^(?:\/drive\/(?:u\/\d+\/)?folders\/[\w-]+|\/file\/d\/[\w-]+(?:\/view|\/edit)?)\/?$/.test(url.pathname)
    || (url.pathname === '/open' && /^[\w-]+$/.test(url.searchParams.get('id') || ''));
  if (url.origin !== 'https://drive.google.com' || url.username || url.password || !validPath) {
    throw error(400, '请输入 Google Drive 文件或文件夹链接');
  }
  return url.href;
}

const columns = `id, title, assignee, due_date AS dueDate, due_time AS dueTime, status, notes,
  drive_folder AS driveFolder, CASE WHEN material_state='uploading' THEN 'uploading' WHEN drive_folder<>'' THEN 'drive' ELSE 'none' END AS materialState,
  published_url AS publishedUrl, revision`;

export function listProductionTasks(from, to) {
  const length = date(to) - date(from);
  if (length < 0 || length > 62 * 864e5) throw error(400, '查询范围最多 63 天');
  return db.prepare(`SELECT ${columns} FROM production_tasks WHERE due_date BETWEEN ? AND ? ORDER BY due_date, due_time, created_at`).all(from, to);
}

function taskId(id) {
  if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id)) throw error(400, '制作任务编号无效');
  return id;
}

export function getProductionTask(id) {
  const task = db.prepare(`SELECT ${columns} FROM production_tasks WHERE id=?`).get(taskId(id));
  if (!task) throw error(404, '找不到这条制作任务');
  return task;
}

function externalLink(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* invalid URL */ }
  throw error(400, '请输入 HTTPS 作品链接');
}

function normalize(body, creating) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, '制作任务格式不对');
  const title = string(body.title, 120, '任务名称');
  if (!title) throw error(400, '请输入任务名称');
  const assignee = string(body.assignee ?? '', 60, '负责人');
  const notes = string(body.notes ?? '', 2500, '制作要求');
  const folder = driveFolder(string(body.driveFolder ?? '', 1500, '文件夹链接'));
  const dueDate = body.dueDate, dueTime = body.dueTime ?? '', status = body.status;
  date(dueDate);
  if ((dueTime || creating) && (typeof dueTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dueTime))) throw error(400, '请选择北京时间（时:分）');
  if (!PRODUCTION_STATES.includes(status)) throw error(400, '制作状态不正确');
  if (creating && (!assignee || !notes)) throw error(400, '请填写负责人和具体制作要求');
  if (creating && !['none', 'drive', 'uploading'].includes(body.materialState)) throw error(400, '请确认是否已有素材');
  if (body.materialState === 'drive' && !folder) throw error(400, '请填写 Google Drive 素材文件夹链接');
  const materialState = body.materialState === 'uploading' ? 'uploading' : folder ? 'drive' : 'none';
  const publishedUrl = externalLink(string(body.publishedUrl ?? '', 1500, '作品链接'));
  return { title, assignee, dueDate, dueTime, status, notes, folder, materialState, publishedUrl };
}

export function saveProductionTask(id, body, createId) {
  const value = normalize(body, !id), now = new Date().toISOString();
  const { title, assignee, dueDate, dueTime, status, notes, folder, materialState, publishedUrl } = value;
  if (!id) {
    id = createId ? taskId(createId) : randomUUID();
    db.prepare('INSERT OR IGNORE INTO production_tasks (id,title,assignee,due_date,due_time,status,notes,drive_folder,material_state,published_url,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, title, assignee, dueDate, dueTime, status, notes, folder, materialState, publishedUrl, now, now);
  } else {
    if (!Number.isSafeInteger(body.revision) || body.revision < 1) throw error(400, '任务版本无效');
    const result = db.prepare('UPDATE production_tasks SET title=?,assignee=?,due_date=?,due_time=?,status=?,notes=?,drive_folder=?,material_state=?,published_url=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?')
      .run(title, assignee, dueDate, dueTime, status, notes, folder, materialState, publishedUrl, now, taskId(id), body.revision);
    if (!result.changes) {
      if (!db.prepare('SELECT 1 FROM production_tasks WHERE id=?').get(id)) throw error(404, '找不到这条制作任务');
      throw error(409, '这条任务已被更新，请关闭表单并刷新日历后重试');
    }
  }
  return getProductionTask(id);
}
