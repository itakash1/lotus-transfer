const el = id => document.getElementById(id);
let state;
let pending = false;
let requests = 0;
const tabs = [el('main-tab'), el('settings-tab')];

async function request(action, input = {}) {
  const response = await fetch('/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...input })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function selectTab(active) {
  for (const [index, tab] of tabs.entries()) {
    tab.setAttribute('aria-selected', String(index === active));
    tab.tabIndex = index === active ? 0 : -1;
    el(index === 0 ? 'main-panel' : 'settings-panel').hidden = index !== active;
  }
}
tabs.forEach((tab, index) => {
  tab.onclick = () => selectTab(index);
  tab.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
    selectTab(next);
    tabs[next].focus();
  };
});

function button(label, disabled, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.disabled = disabled;
  element.onclick = action;
  return element;
}

function editFolder(folder) {
  const { elements } = el('folder-form');
  elements.key.value = folder?.paths ? folder.key : '';
  elements.name.value = folder?.name ?? '';
  elements.directory.value = folder?.paths?.[state.platform] ?? '';
  el('save-folder').textContent = folder?.paths ? 'Сохранить проект' : 'Добавить проект';
  el('cancel-edit').hidden = !folder;
  if (folder) elements.name.focus();
}

function folderRow(folder, settings) {
  const item = document.createElement('li');
  const description = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = folder.name;
  description.append(name);
  if (settings) {
    const remote = state.profile.find(entry => entry.key === folder.key);
    for (const [label, value] of [
      ['На этом устройстве', folder.paths[state.platform]],
      ['На другом устройстве', remote?.directory]
    ]) {
      const detail = document.createElement('p');
      detail.textContent = label + ' · ' + (value || 'Путь не указан');
      description.append(detail);
    }
  } else {
    const status = document.createElement('small');
    status.textContent = folder.status?.text || (folder.online ? 'Устройство в сети' : 'Второе устройство недоступно');
    status.dataset.error = String(Boolean(folder.status?.error));
    description.append(document.createElement('br'), status);
  }
  item.append(description);
  const controls = document.createElement('div');
  controls.className = 'row';
  const locked = state.busy || pending || folder.busy;
  if (settings) {
    const edit = button('Изменить', locked, () => editFolder(folder));
    const remove = button('Убрать', locked, () => run('remove', { key: folder.key }, () => {
      if (el('folder-form').elements.key.value === folder.key) editFolder();
    }));
    remove.setAttribute('aria-label', 'Убрать из списка: ' + folder.name);
    controls.append(edit, remove);
  } else {
    const disabled = locked || !folder.online;
    const receive = button('Получить на устройство', disabled, () => run('receive', { key: folder.key }));
    receive.className = 'primary';
    controls.append(receive, button('Отправить с устройства', disabled, () => run('send', { key: folder.key })));
  }
  item.append(controls);
  return item;
}

function render() {
  if (!state) return;
  const locked = state.busy || pending || state.folders.some(folder => folder.busy);
  el('sync-status').textContent = state.connectionError || (!state.paired
    ? 'Настройте связь устройств.'
    : !state.folders.length ? 'Добавьте папку проекта.'
    : state.peers ? 'Связанные устройства в сети: ' + state.peers : 'Поиск второго устройства в локальной сети…');
  el('pair-status').textContent = state.paired
    ? 'Устройства связаны.'
    : 'Создайте код на каждом устройстве и введите его на другом. Сверяйте коды напрямую между своими устройствами.';
  el('pair-controls').disabled = locked;
  el('folder-controls').disabled = locked;
  el('generate').hidden = state.hasCode;
  el('pair-form').hidden = state.paired;
  el('show-code').hidden = !state.hasCode;
  el('unpair').hidden = !state.paired;
  el('empty').hidden = Boolean(state.folders.length);
  for (const [list, settings] of [[el('overview'), false], [el('settings-folders'), true]]) {
    const signature = JSON.stringify([state.folders, state.profile, locked]);
    if (list.dataset.state === signature) continue;
    list.dataset.state = signature;
    list.replaceChildren(...state.folders.map(folder => folderRow(folder, settings)));
  }
  renderList(el('invitations'), state.invitations, invitation => {
    const section = document.createElement('article');
    section.className = 'card';
    const title = document.createElement('h3');
    title.textContent = invitation.direction === 'send' ? 'Запрос на отправку' : 'Запрос на получение';
    const name = document.createElement('p');
    name.textContent = invitation.name;
    const actions = document.createElement('div');
    actions.className = 'row';
    const accept = button('Подтвердить', pending, () => run('approve', { id: invitation.id }));
    accept.className = 'primary';
    actions.append(accept, button('Отклонить', pending, () => run('decline', { id: invitation.id })));
    section.append(title, name, actions);
    return section;
  }, pending);
  el('invitations').hidden = !state.invitations.length;
  renderList(el('remote-folders'), state.profile.filter(remote => !state.folders.some(folder => folder.key === remote.key)), remote => {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = remote.name;
    const detail = document.createElement('p');
    detail.textContent = 'На другом устройстве · ' + remote.directory;
    info.append(title, detail);
    row.append(info, button('Привязать папку', locked, () => editFolder(remote)));
    return row;
  }, locked);
  el('history-empty').hidden = !!state.history.length;
  renderList(el('history'), state.history, event => {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = event.name;
    const detail = document.createElement('p');
    detail.textContent = new Date(event.time).toLocaleString('ru') + ' · ' +
      (event.direction === 'send' ? 'Отправка' : 'Получение') + ' · ' + event.text;
    info.append(title, detail);
    if (event.backup) {
      const backup = document.createElement('p');
      backup.textContent = 'Резервная папка: ' + event.backup;
      info.append(backup);
    }
    row.append(info);
    return row;
  });
}

function renderList(list, entries, create, extra) {
  const signature = JSON.stringify([entries, extra]);
  if (list.dataset.state === signature) return;
  list.dataset.state = signature;
  list.replaceChildren(...entries.map(create));

}

async function refresh() {
  const requestId = ++requests;
  try {
    const next = await request('state');
    if (requestId !== requests) return;
    state = next;
    render();
  } catch (error) {
    if (requestId === requests) el('notice').textContent = error.message;
  }
}

async function run(action, input, onSuccess) {
  if (pending) return;
  pending = true;
  requests++;
  el('notice').textContent = '';
  render();
  try {
    const result = await request(action, input);
    requests++;
    if ('paired' in result) state = result;
    onSuccess?.(result);
  } catch (error) {
    el('notice').textContent = error.message;
  } finally {
    pending = false;
    render();
    refresh();
  }
}

function showCode(code) {
  el('code-display').textContent = code;
  el('code-display').hidden = !code;
  el('copy-code').hidden = !code;
  el('copy-code').textContent = 'Скопировать код';
}
function runLaterShow() {
  queueMicrotask(() => run('showCode', {}, result => showCode(result.code)));
}
el('generate').onclick = () => run('generate', {}, runLaterShow);
el('show-code').onclick = runLaterShow;
el('unpair').onclick = () => run('unpair', {}, () => showCode(''));
el('copy-code').onclick = async () => {
  try {
    await navigator.clipboard.writeText(el('code-display').textContent);
    el('copy-code').textContent = 'Скопировано';
  } catch {
    el('notice').textContent = 'Выделите код и скопируйте вручную.';
  }
};
el('pair-form').onsubmit = event => {
  event.preventDefault();
  run('pair', Object.fromEntries(new FormData(event.currentTarget)), () => el('pair-form').reset());
};
el('folder-form').onsubmit = event => {
  event.preventDefault();
  run('saveFolder', Object.fromEntries(new FormData(event.currentTarget)), () => editFolder());
};
el('cancel-edit').onclick = () => editFolder();
el('choose-folder').onclick = () => run('chooseFolder', {}, result => {
  if (result.directory) el('folder-form').elements.directory.value = result.directory;
});

refresh();
setInterval(refresh, 1500);
