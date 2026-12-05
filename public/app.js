const $ = id => document.getElementById(id);
const icon = name => { const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const use = document.createElementNS(svg.namespaceURI, 'use'); use.setAttribute('href', `#icon-${name}`); svg.append(use); svg.setAttribute('aria-hidden', 'true'); return svg; };
const formatSize = bytes => { if (!bytes) return '0 МБ'; const n = bytes >= 1073741824 ? bytes / 1073741824 : bytes / 1048576; return `${new Intl.NumberFormat('ru', { maximumFractionDigits: n < 10 ? 2 : 1 }).format(n)} ${bytes >= 1073741824 ? 'ГБ' : 'МБ'}`; };
let config = { maxUploadBytes: 500 * 1048576, maxStorageBytes: 5000 * 1048576, persistent: true };
let selected; let uploading = false; let uploadRequest; let page = 1; let pages = 1; let listRequest; let searchTimer; let toastTimer;
const sharedId = location.pathname.match(/^\/f\/([a-f0-9-]{36})$/)?.[1];
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500); }
function message(text, error = false) { $('form-message').textContent = text; $('form-message').className = `form-message ${error ? 'error' : 'success'}`; }
function pick(file) {
  if (uploading || !file) return;
  if (!/\.zip$/i.test(file.name)) return message('Выберите файл с расширением .zip.', true);
  if (file.size > config.maxUploadBytes) return message(`Максимальный размер архива — ${formatSize(config.maxUploadBytes)}.`, true);
  selected = file; $('selected-name').textContent = file.name; $('selected-file').hidden = false;
  $('drop-title').textContent = 'Архив выбран'; $('drop-description').textContent = 'Нажмите, чтобы заменить'; $('drop-size').textContent = formatSize(file.size); message('');
}
function clearFile() { selected = undefined; $('file-input').value = ''; $('selected-file').hidden = true; $('drop-title').textContent = 'Перетащите ZIP сюда'; $('drop-description').replaceChildren(document.createTextNode('или ')); const u = document.createElement('u'); u.textContent = 'выберите на компьютере'; $('drop-description').append(u); $('drop-size').textContent = `Один архив до ${formatSize(config.maxUploadBytes)}`; }
$('file-input').addEventListener('change', event => pick(event.target.files[0]));
$('clear-file').addEventListener('click', clearFile);
$('drop-zone').addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('file-input').click(); } });
for (const type of ['dragenter', 'dragover']) $('drop-zone').addEventListener(type, event => { event.preventDefault(); if (!uploading) $('drop-zone').classList.add('dragging'); });
for (const type of ['dragleave', 'drop']) $('drop-zone').addEventListener(type, event => { event.preventDefault(); $('drop-zone').classList.remove('dragging'); });
$('drop-zone').addEventListener('drop', event => { if (event.dataTransfer.files.length !== 1) return message('Добавьте один ZIP-архив за раз.', true); pick(event.dataTransfer.files[0]); });
$('comment').addEventListener('input', () => { $('char-count').textContent = $('comment').value.length; });

function setBusy(value) { uploading = value; $('submit-upload').disabled = value; $('clear-file').disabled = value; $('file-input').disabled = value; $('comment').disabled = value; $('upload-progress').hidden = !value; $('submit-upload').querySelector('span').textContent = value ? 'Загружаем…' : 'Загрузить и поделиться'; }
$('upload-form').addEventListener('submit', event => {
  event.preventDefault(); if (uploading) return; if (!selected) return message('Сначала выберите ZIP-архив.', true);
  const data = new FormData(); data.append('comment', $('comment').value); data.append('archive', selected);
  setBusy(true); message(''); $('progress-bar').value = 0; $('progress-percent').textContent = '0%'; $('progress-label').textContent = 'Загружаем архив…';
  const xhr = new XMLHttpRequest(); uploadRequest = xhr;
  xhr.open('POST', '/api/files'); xhr.timeout = 15 * 60 * 1000;
  xhr.upload.addEventListener('progress', e => { if (!e.lengthComputable) return; const percent = Math.round(e.loaded / e.total * 100); $('progress-bar').value = percent; $('progress-percent').textContent = `${percent}%`; if (percent === 100) $('progress-label').textContent = 'Проверяем и сохраняем ZIP…'; });
  xhr.onload = () => {
    setBusy(false); uploadRequest = undefined;
    let result; try { result = JSON.parse(xhr.responseText); } catch { return message('Сервер вернул неожиданный ответ. Попробуйте ещё раз.', true); }
    if (xhr.status !== 201) return message(result.error ?? 'Не удалось загрузить архив.', true);
    clearFile(); $('comment').value = ''; $('char-count').textContent = '0';
    message('Готово! Архив сохранён. Ссылка доступна в его карточке.'); toast('Архив загружен'); page = 1;
    if (sharedId) location.assign(`/f/${result.id}`); else { $('search').value = ''; loadFiles(); }
  };
  const failed = text => { setBusy(false); uploadRequest = undefined; message(text, true); };
  xhr.onerror = () => failed('Нет связи с сервером. Проверьте интернет и повторите загрузку.');
  xhr.ontimeout = () => failed('Загрузка заняла слишком много времени. Повторите попытку.');
  xhr.onabort = () => failed('Загрузка отменена.'); xhr.send(data);
});
$('cancel-upload').addEventListener('click', () => uploadRequest?.abort());

function element(tag, className, text) { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; }
function empty(title, subtitle, retry = false) {
  const el = element('div', 'empty-state'); el.append(icon('zip'), element('h3', '', title), element('p', '', subtitle));
  if (retry) { const button = element('button', 'subtle-button', 'Повторить'); button.type = 'button'; button.addEventListener('click', loadFiles); el.append(button); }
  $('files').replaceChildren(el);
}
async function copyLink(id) {
  const value = `${location.origin}/f/${id}`;
  try { await navigator.clipboard.writeText(value); toast('Ссылка скопирована'); }
  catch { window.prompt('Скопируйте ссылку на архив:', value); }
}
function card(row) {
  const article = element('article', 'file-card'); article.id = `archive-${row.id}`;
  const art = element('span', 'file-icon'); art.append(icon('zip')); const body = element('div', 'file-body');
  const title = element('h3'); const permalink = element('a', '', row.name); permalink.href = `/f/${row.id}`; title.append(permalink);
  const meta = element('div', 'file-meta'); const date = new Date(row.createdAt); const time = element('time', '', new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)); time.dateTime = row.createdAt;
  meta.append(element('span', 'tag', 'ZIP'), element('span', '', formatSize(row.size)), element('span', '', '·'), time);
  body.append(title, meta); if (row.comment) body.append(element('p', 'file-comment', row.comment));
  const actions = element('div', 'file-actions'); const download = element('a', 'download-button'); download.href = `/api/files/${row.id}/download`; download.setAttribute('download', row.name); download.append(icon('zip'), document.createTextNode('Скачать ZIP'));
  const share = element('button', 'share-button'); share.type = 'button'; share.append(icon('link'), document.createTextNode('Копировать ссылку')); share.addEventListener('click', () => copyLink(row.id));
  actions.append(download, share); body.append(actions); article.append(art, body); return article;
}
async function loadFiles() {
  listRequest?.abort(); const controller = new AbortController(); listRequest = controller;
  $('refresh').disabled = true;
  try {
    const query = new URLSearchParams({ page: String(page), q: $('search').value });
    const response = await fetch(`/api/files?${query}`, { signal: controller.signal });
    if (!response.ok) throw new Error(); const data = await response.json();
    $('file-count').textContent = data.total; $('storage-text').textContent = `${formatSize(data.usedBytes)} / ${formatSize(data.maxStorageBytes)}`; $('storage-meter').value = data.usedBytes / data.maxStorageBytes;
    pages = data.pages; $('pagination').hidden = pages <= 1 || Boolean(sharedId); $('prev-page').disabled = page <= 1; $('next-page').disabled = page >= pages; $('page-label').textContent = `${page} из ${pages}`;
    let rows = data.files;
    if (sharedId) {
      const specific = await fetch(`/api/files/${sharedId}`, { signal: controller.signal });
      if (specific.status === 404) { empty('Архив не найден', 'Возможно, он уже недоступен. Проверьте ссылку или откройте общий список.'); return; }
      if (!specific.ok) throw new Error(); rows = [await specific.json()]; $('files-title').firstChild.textContent = 'Архив по ссылке '; $('file-count').hidden = true; $('show-all').hidden = false; $('search').closest('.list-tools').hidden = true;
    }
    if (rows.length) $('files').replaceChildren(...rows.map(card));
    else if ($('search').value) empty('Ничего не нашли', 'Попробуйте другое имя или слово из комментария.');
    else empty('Здесь появится первый архив', 'Загрузите ZIP слева, добавьте описание и поделитесь ссылкой с другими.');
  } catch (error) { if (error.name !== 'AbortError') empty('Список пока недоступен', 'Не удалось связаться с сервером. Повторите попытку.', true); }
  finally { if (listRequest === controller) $('refresh').disabled = false; }
}
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 1; loadFiles(); }, 250); });
$('refresh').addEventListener('click', loadFiles);
$('prev-page').addEventListener('click', () => { if (page > 1) { page--; loadFiles(); } });
$('next-page').addEventListener('click', () => { if (page < pages) { page++; loadFiles(); } });
async function init() {
  try { const response = await fetch('/api/config'); if (!response.ok) throw new Error(); config = await response.json(); $('hero-limit').textContent = formatSize(config.maxUploadBytes); $('drop-size').textContent = `Один архив до ${formatSize(config.maxUploadBytes)}`; $('storage-notice').hidden = config.persistent; }
  catch { message('Не удалось получить настройки сервера. Обновите страницу перед загрузкой.', true); $('submit-upload').disabled = true; }
  await loadFiles();
}
init();
