const productionStates = { planned: '待制作', editing: '制作中', review: '待审片', done: '已完成', published: '已发布', cancelled: '已取消' };
const productionMaterials = { none: '暂无素材', drive: 'Drive 素材', uploading: '待上传素材' };
const calendarDay = 86_400_000, calendarZone = 8 * 3600_000;
let calendarOffset = 0;
const calendarDate = ms => new Date(ms + calendarZone);
const calendarKey = d => d.toISOString().slice(0, 10);
const hm = ms => Number.isFinite(ms) ? calendarDate(ms).toISOString().slice(11, 16) : '–';

function productionTaskCard(task) {
  const state = productionStates[task.status] || productionStates.planned;
  const detail = [task.dueTime, state, task.assignee, productionMaterials[task.materialState]].filter(Boolean).map(esc).join(' · ');
  return `<button class="cal-e production-task ${esc(task.status)}" type="button" data-production-task="${esc(task.id)}" title="${esc(task.title)} · ${detail}"><div><b>${esc(task.title)}</b><span>${detail}</span></div></button>`;
}

function bindProductionCalendar(tasks, from, to, today, refresh) {
  const calendar = $('#production-calendar');
  if (!calendar || calendar.dataset.bound) return;
  calendar.dataset.bound = 'true';
  calendar.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.calendarShift) {
      calendarOffset = button.dataset.calendarShift === 'today' ? 0 : calendarOffset + Number(button.dataset.calendarShift);
      refresh();
      return;
    }
    const task = tasks.find(row => row.id === button.dataset.productionTask);
    if (task || button.dataset.productionDate) openProductionTask(task, button.dataset.productionDate || today, saved => {
      if (saved.dueDate < from || saved.dueDate > to) {
        const requested = Date.parse(saved.dueDate + 'T00:00:00Z'), visible = Date.parse(from + 'T00:00:00Z');
        calendarOffset += Math.floor((requested - visible) / (28 * calendarDay)) * 28;
      }
      refresh();
    });
  });
}

function openProductionTask(task, day, onSaved) {
  const dialog = document.createElement('dialog');
  dialog.className = 'panel production-dialog';
  dialog.setAttribute('aria-labelledby', 'production-title');
  dialog.innerHTML = `<form class="production-form">
    <div class="ph"><h2 id="production-title">${task ? '编辑制作任务' : '新建制作任务'}</h2><button class="btn" type="button" data-close-task>关闭</button></div>
    <label>任务名称<input class="inp" name="title" maxlength="120" value="${esc(task?.title || '')}" required autofocus></label>
    <div class="production-fields"><label>交片日期<input class="inp" type="date" name="dueDate" value="${esc(task?.dueDate || day)}" required></label>
    <label>北京时间<input class="inp" type="time" name="dueTime" value="${esc(task?.dueTime || '')}" required></label>
    <label>负责人<input class="inp" name="assignee" maxlength="60" value="${esc(task?.assignee || '')}" required></label>
    <label>状态<select class="inp" name="status" required><option value="" disabled ${task ? '' : 'selected'}>请选择</option>${Object.entries(productionStates).map(([value, name]) => `<option value="${value}" ${task?.status === value ? 'selected' : ''}>${name}</option>`).join('')}</select></label></div>
    <label>素材情况<select class="inp" name="materialState" required><option value="" disabled ${task ? '' : 'selected'}>请选择</option>${Object.entries(productionMaterials).map(([value, name]) => `<option value="${value}" ${task?.materialState === value ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
    <label data-drive-folder>Google Drive 素材链接<input class="inp" name="driveFolder" type="url" maxlength="1500" value="${esc(task?.driveFolder || '')}"></label>
    ${task?.driveFolder ? `<a class="production-drive-link" href="${esc(task.driveFolder)}" target="_blank" rel="noopener noreferrer">打开素材文件夹 ↗</a>` : ''}
    <label>制作要求<textarea class="inp" rows="4" name="notes" maxlength="2500" required>${esc(task?.notes || '')}</textarea></label>
    <label data-publish-link>已发布作品链接<input class="inp" name="publishedUrl" type="url" maxlength="1500" value="${esc(task?.publishedUrl || '')}"></label>
    <div class="btns"><button class="btn pri" type="submit">保存任务</button>${task && ['planned', 'editing', 'review'].includes(task.status) ? '<button class="btn" type="submit" value="done">标为已完成</button>' : ''}<span role="status"></span></div>
  </form>`;
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.querySelector('[data-close-task]').addEventListener('click', () => dialog.close());
  const form = dialog.querySelector('form'), submit = [...form.querySelectorAll('[type=submit]')], status = form.querySelector('[role=status]');
  const syncFields = () => {
    const members = form.elements, drive = members.materialState.value === 'drive';
    form.querySelector('[data-drive-folder]').hidden = !drive;
    members.driveFolder.required = drive; members.driveFolder.disabled = !drive;
    form.querySelector('[data-publish-link]').hidden = members.status.value !== 'published';
  };
  form.addEventListener('change', syncFields);
  syncFields();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit[0].disabled) return;
    submit.forEach(button => { button.disabled = true; });
    status.textContent = '';
    try {
      const fields = Object.fromEntries(new FormData(form));
      if (event.submitter?.value === 'done') fields.status = 'done';
      const response = await fetch('/api/production-tasks' + (task ? '?id=' + encodeURIComponent(task.id) : ''), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...fields, ...(task && { revision: task.revision }) }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body) throw new Error(body?.error || '保存任务失败');
      dialog.close();
      onSaved(body);
    } catch (error) { status.textContent = error.message; }
    finally { submit.forEach(button => { button.disabled = false; }); }
  });
  dialog.showModal();
}
