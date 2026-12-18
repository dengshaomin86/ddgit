'use strict';

const byId = id => document.getElementById(id);
const ui = Object.fromEntries([
  'projects', 'project-actions', 'add', 'controls', 'branches', 'refresh', 'notice', 'all', 'changed', 'filter',
  'files', 'viewer', 'project-dialog', 'project-form', 'cancel', 'directory', 'form-error',
  'project-info', 'project-name', 'project-path', 'project-options', 'project-filter', 'project-results',
  'remove-project-button', 'remove-dialog', 'remove-name', 'remove-path', 'confirm-remove', 'terminal', 'open-folder', 'open-remote',
  'branch-control', 'branch-name', 'branch-options', 'branch-filter', 'branch-results', 'branch-sync',
  'sync-unavailable', 'sync-counts', 'sync-behind', 'sync-ahead', 'sync-changes',
  'file-count', 'change-count', 'file-title', 'view-switch',
  'commit-form', 'commit-message', 'commit',
  'content-tab', 'diff-tab', 'save-project', 'trust-project', 'workspace', 'sidebar-resizer',
].map(id => [id, byId(id)]));

let projects = [];
let project;
let projectToRemove;
let state;
let selectedFile;
let listMode = 'all';
let viewMode = 'content';
let busy = false;
let projectRequest = 0;
let fileRequest = 0;
let branchRequest = 0;
let branchList;
const folders = new Map();

function enableSidebarResize(workspace, handle) {
  const minimumWidth = 230;
  const minimumEditorWidth = 240;
  let preferredWidth = 300;
  let currentWidth = preferredWidth;
  let drag;

  const maximumWidth = () => Math.max(minimumWidth, workspace.clientWidth - minimumEditorWidth);
  function updateWidth() {
    const maximum = maximumWidth();
    currentWidth = Math.min(maximum, Math.max(minimumWidth, preferredWidth));
    workspace.style.setProperty('--sidebar-width', `${currentWidth}px`);
    handle.setAttribute('aria-valuemax', maximum);
    handle.setAttribute('aria-valuenow', currentWidth);
  }

  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, startX: event.clientX, startWidth: currentWidth };
    handle.setPointerCapture(event.pointerId);
    workspace.classList.add('is-resizing');
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    preferredWidth = Math.min(maximumWidth(), Math.max(minimumWidth, drag.startWidth + event.clientX - drag.startX));
    updateWidth();
  });
  handle.addEventListener('lostpointercapture', event => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    workspace.classList.remove('is-resizing');
  });
  handle.addEventListener('keydown', event => {
    const width = {
      ArrowLeft: currentWidth - 16, ArrowRight: currentWidth + 16,
      Home: minimumWidth, End: maximumWidth(),
    }[event.key];
    if (!Number.isFinite(width)) return;
    preferredWidth = Math.min(maximumWidth(), Math.max(minimumWidth, width));
    updateWidth();
    event.preventDefault();
  });
  updateWidth();
  new ResizeObserver(updateWidth).observe(workspace);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(url, method = 'GET', data) {
  const response = await fetch(`/api/projects${url}`, {
    method,
    headers: { 'X-DDGit': '1', ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code });
  return result;
}

function showNotice(message = '') {
  ui.notice.textContent = message;
  ui.notice.hidden = !message;
}

function showDialog() {
  ui['project-form'].reset();
  setProjectError();
  ui['project-dialog'].showModal();
  ui.directory.focus();
}

function setProjectError(error) {
  const needsTrust = error?.code === 'dubious_ownership';
  ui['form-error'].textContent = error?.message || '';
  ui['form-error'].hidden = !error;
  ui['trust-project'].hidden = !needsTrust;
  ui['save-project'].hidden = needsTrust;
}

function closeProjects() {
  ui['project-options'].hidden = true;
  ui.projects.setAttribute('aria-expanded', 'false');
}

function renderProjectOptions() {
  const query = ui['project-filter'].value.trim().toLowerCase().replaceAll('\\', '/');
  const results = ui['project-results'];
  const options = document.createDocumentFragment();
  for (const { id, name, root } of projects) {
    if (!name.toLowerCase().includes(query) && !root.toLowerCase().replaceAll('\\', '/').includes(query)) continue;
    const option = element('button', 'project-option');
    option.type = 'button';
    option.title = root;
    option.setAttribute('aria-current', String(id === project?.id));
    option.append(element('span', '', name), element('span', '', root));
    option.addEventListener('click', () => {
      if (id === project?.id) closeProjects();
      else void chooseProject(id);
      ui.projects.focus();
    });
    const remove = ui['remove-project-button'].content.firstElementChild.cloneNode(true);
    remove.setAttribute('aria-label', `移除项目 ${name}`);
    remove.addEventListener('click', event => {
      event.stopPropagation();
      if (busy) return;
      projectToRemove = id;
      ui['remove-name'].textContent = name;
      ui['remove-path'].textContent = root;
      ui['remove-dialog'].showModal();
    });
    const row = element('div', 'project-option-row');
    row.append(option, remove);
    options.append(row);
  }
  if (!options.childElementCount) {
    const feedback = element('p', 'branch-feedback', projects.length ? '没有匹配的项目' : '暂无项目');
    feedback.setAttribute('role', 'status');
    options.append(feedback);
  }
  results.replaceChildren(options);
  results.scrollTop = 0;
}

function openProjects() {
  if (ui.projects.disabled) return;
  closeBranches();
  ui['project-filter'].value = '';
  ui['project-options'].hidden = false;
  ui.projects.setAttribute('aria-expanded', 'true');
  renderProjectOptions();
  ui['project-filter'].focus({ preventScroll: true });
}

function renderHeader() {
  ui['project-name'].textContent = project?.name || '选择项目';
  ui['project-path'].textContent = project?.root || '';
  ui['project-path'].title = project?.root || '';
  ui['project-path'].hidden = !project;
  ui['project-actions'].hidden = !project;
  const remoteLink = ui['open-remote'];
  remoteLink.hidden = !state?.remoteUrl;
  if (state?.remoteUrl) remoteLink.href = state.remoteUrl;
  else remoteLink.removeAttribute('href');
  ui.controls.hidden = !project;
  const branchName = state?.branch || (state?.revision ? '游离 HEAD' : '—');
  ui['branch-name'].textContent = branchName;
  ui.branches.title = branchName;
  ui.branches.disabled = busy || !project;
  const sync = state?.sync;
  const syncStatus = ui['branch-sync'];
  syncStatus.hidden = !state?.branch || !state?.revision;
  ui['sync-changes'].hidden = syncStatus.hidden;
  ui['sync-changes'].disabled = busy;
  ui['sync-unavailable'].hidden = Boolean(sync);
  ui['sync-counts'].hidden = !sync;
  for (const direction of ['behind', 'ahead']) {
    const count = sync?.[direction] ?? 0;
    const counter = ui[`sync-${direction}`];
    counter.textContent = count;
    counter.classList.toggle('sync-pending', count > 0);
  }
  syncStatus.title = sync
    ? `未拉取 ${sync.behind} 个，未推送 ${sync.ahead} 个（基于本地的上游记录）`
    : '当前分支没有可比较的上游记录';
  syncStatus.setAttribute('aria-label', syncStatus.title);
  ui.refresh.disabled = busy;
  ui.terminal.disabled = busy;
  ui['open-folder'].disabled = busy;
  ui.add.disabled = busy;
  ui.projects.disabled = busy;
  ui.filter.disabled = !state;
  ui['file-count'].textContent = state?.files.length || 0;
  const changeCount = state?.changes.length || 0;
  ui['change-count'].textContent = changeCount;
  ui.changed.classList.toggle('has-changes', changeCount > 0);
  ui['commit-message'].readOnly = busy;
  updateCommitButton();
  for (const button of ui.files.querySelectorAll('.stage-button')) button.disabled = busy;
}

function closeBranches() {
  branchRequest++;
  branchList = undefined;
  ui['branch-options'].hidden = true;
  ui.branches.setAttribute('aria-expanded', 'false');
}

function branchFeedback(message, loading = false) {
  const feedback = element('p', 'branch-feedback');
  feedback.setAttribute('role', 'status');
  if (loading) {
    const spinner = element('span', 'branch-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    feedback.append(spinner);
  }
  feedback.append(message);
  ui['branch-results'].replaceChildren(feedback);
}

const branchTimeFormat = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function renderBranchOptions() {
  if (!branchList) return;
  const { branch, branches } = branchList;
  const results = ui['branch-results'];
  const query = ui['branch-filter'].value.trim().toLowerCase();
  const matching = branches.map(option => {
    const timestamp = Date.parse(option.commitTime);
    return { ...option, timeLabel: Number.isFinite(timestamp) ? branchTimeFormat.format(timestamp) : '' };
  }).filter(option => Object.values(option).some(value => String(value ?? '').toLowerCase().includes(query)));
  if (!matching.length) {
    branchFeedback(query ? '没有匹配的分支' : '没有本地分支');
    return;
  }
  const options = document.createDocumentFragment();
  for (const { name, revision, author, commitSubject, commitTime, timeLabel } of matching) {
    const option = element('button', 'branch-option');
    option.type = 'button';
    option.setAttribute('aria-current', String(name === branch));
    option.title = [name, revision, author, commitSubject, timeLabel].filter(Boolean).join(' · ');
    option.append(element('span', 'branch-label', name),
      element('span', 'branch-sha', revision),
      element('span', 'branch-author', author),
      element('span', 'branch-subject', commitSubject));
    if (timeLabel) {
      const time = element('time', 'branch-time', timeLabel);
      time.dateTime = commitTime;
      option.append(time);
    }
    option.addEventListener('click', async () => {
      closeBranches();
      if (name !== branch) {
        await projectOperation(async current => applyState(await api(`/${current.id}/switch`, 'POST', { branch: name })));
      }
      ui.branches.focus();
    });
    options.append(option);
  }
  results.replaceChildren(options);
  const current = query ? null : results.querySelector('[aria-current="true"]');
  results.scrollTop = current ? current.offsetTop - (results.clientHeight - current.offsetHeight) / 2 : 0;
}

async function openBranches() {
  if (busy || !project) return;
  closeProjects();
  const request = ++branchRequest;
  branchList = undefined;
  ui['branch-filter'].value = '';
  ui['branch-options'].hidden = false;
  ui.branches.setAttribute('aria-expanded', 'true');
  branchFeedback('正在加载分支…', true);
  ui['branch-filter'].focus({ preventScroll: true });
  try {
    const updated = await api(`/${project.id}/branches`);
    if (request !== branchRequest) return;
    branchList = updated;
    if (state && updated.branch !== state.branch) void loadProject();
    renderBranchOptions();
  } catch (error) {
    if (request === branchRequest) branchFeedback(error.message);
  }
}

function fileRow(file, label, change, depth = 0) {
  const row = element('button', 'file-row');
  row.title = file;
  row.dataset.path = file;
  row.setAttribute('aria-current', String(selectedFile === file));
  row.style.paddingLeft = `${10 + depth * 14}px`;
  const icon = element('span', 'file-icon', '◇');
  icon.setAttribute('aria-hidden', 'true');
  row.append(icon, element('span', 'file-label', label));
  if (change) {
    const marker = element('span', 'file-status', (change.index + change.worktree).trim());
    marker.title = `暂存区 [${change.index}]，工作区 [${change.worktree}]`;
    row.append(marker);
  }
  row.addEventListener('click', () => selectFile(file, listMode === 'changed' ? 'diff' : 'content'));
  return row;
}

function renderTree(files, changes) {
  const root = { directories: new Map(), files: [] };
  for (const file of files) {
    const parts = file.split('/');
    const name = parts.pop();
    let current = root;
    for (const part of parts) {
      if (!current.directories.has(part)) current.directories.set(part, { directories: new Map(), files: [] });
      current = current.directories.get(part);
    }
    current.files.push({ file, name });
  }
  function render(node, parent, prefix = '', depth = 0) {
    for (const [name, directory] of node.directories) {
      const key = `${prefix}${name}/`;
      const details = element('details');
      details.open = folders.get(key) ?? false;
      details.addEventListener('toggle', () => folders.set(key, details.open));
      const summary = element('summary', '', name);
      summary.style.paddingLeft = `${10 + depth * 14}px`;
      details.append(summary);
      render(directory, details, key, depth + 1);
      parent.append(details);
    }
    for (const { file, name } of node.files) parent.append(fileRow(file, name, changes.get(file), depth));
  }
  const tree = document.createDocumentFragment();
  render(root, tree);
  return tree;
}

function isUnmerged({ index, worktree }) {
  return index === 'U' || worktree === 'U' || ['AA', 'DD'].includes(index + worktree);
}

function isStaged(change) {
  return change.index !== ' ' && change.index !== '?' && !isUnmerged(change);
}

function isUnstaged(change) {
  return change.worktree !== ' ' || isUnmerged(change);
}

function updateCommitButton() {
  ui.commit.disabled = busy || !ui['commit-message'].value.trim() || !state?.changes.some(isStaged);
}

function stageButton(label, body) {
  const button = element('button', 'button stage-button', '+');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.disabled = busy;
  button.addEventListener('click', () => projectOperation(async current => {
    applyState(await api(`/${current.id}/stage`, 'POST', body));
  }));
  return button;
}

function renderChangeGroups(changes, filter) {
  const fragment = document.createDocumentFragment();
  const groups = [
    { title: '已暂存', files: changes.filter(isStaged), canStage: false },
    { title: '未暂存', files: changes.filter(isUnstaged), canStage: true },
  ];
  for (const { title, files, canStage } of groups) {
    if (!files.length) continue;
    const heading = element('div', 'change-heading');
    heading.append(element('h3', '', title), element('span', '', String(files.length)));
    if (canStage) heading.append(stageButton('暂存全部改动', { all: true }));
    fragment.append(heading);
    const visible = files.filter(change => change.file.toLowerCase().includes(filter));
    if (!visible.length) fragment.append(element('p', 'message', '此组没有匹配的文件'));
    for (const change of visible) {
      const row = element('div', 'change-row');
      const label = change.file.split('/').pop();
      row.append(fileRow(change.file, label, canStage
        ? { index: ' ', worktree: change.worktree }
        : { index: change.index, worktree: ' ' }));
      if (canStage) row.append(stageButton(`暂存 ${change.file}`, { file: change.file }));
      fragment.append(row);
    }
  }
  ui.files.replaceChildren(fragment);
}

function renderFiles() {
  ui.all.setAttribute('aria-pressed', String(listMode === 'all'));
  ui.changed.setAttribute('aria-pressed', String(listMode === 'changed'));
  const filter = ui.filter.value.trim().toLowerCase();
  ui['commit-form'].hidden = listMode !== 'changed' || !state;
  if (listMode === 'changed' && state) {
    if (state.changes.length) renderChangeGroups(state.changes, filter);
    else ui.files.replaceChildren(element('p', 'message', '工作区干净'));
    return;
  }
  const changes = new Map(state?.changes.map(item => [item.file, item]));
  const files = (state?.files || []).filter(file => file.toLowerCase().includes(filter));
  if (!files.length) {
    const reason = !project ? '添加项目后即可浏览文件' : !state ? '暂无仓库数据'
      : filter ? '没有匹配的文件' : '仓库中没有文件';
    ui.files.replaceChildren(element('p', 'message', reason));
  } else if (!filter) {
    ui.files.replaceChildren(renderTree(files, changes));
  } else {
    const rows = document.createDocumentFragment();
    for (const file of files) rows.append(fileRow(file, file, changes.get(file)));
    ui.files.replaceChildren(rows);
  }
}

function emptyView() {
  const empty = element('div', 'empty');
  const icon = element('div', 'empty-icon', '</>');
  icon.setAttribute('aria-hidden', 'true');
  empty.append(icon, element('h2', '', project ? '选择一个文件' : '打开一个 Git 项目'),
    element('p', '', project ? '从左侧选择文件，查看内容或 Git 差异。' : '添加本地仓库，在这里浏览文件和改动。'));
  if (!project) {
    const button = element('button', 'button primary', '＋ 添加项目');
    button.addEventListener('click', showDialog);
    empty.append(button);
  }
  return empty;
}

function codeView(content, { patch = false, file = '' } = {}) {
  const pre = element('pre', `code ${patch ? 'patch' : 'plain'}`);
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const visible = lines.slice(0, 10000);
  const fragment = document.createDocumentFragment();
  const highlight = patch ? null : createPreviewHighlighter(file);
  for (const [index, line] of visible.entries()) {
    const row = element('span', 'code-line');
    if (highlight) highlight(line, row);
    else row.textContent = line;
    if (!patch) row.dataset.line = index + 1;
    else if (line.startsWith('@@')) row.classList.add('hunk');
    else if (line.startsWith('+') && !line.startsWith('+++ ')) row.classList.add('insert');
    else if (line.startsWith('-') && !line.startsWith('--- ')) row.classList.add('delete');
    fragment.append(row);
  }
  pre.append(fragment);
  if (visible.length === lines.length) return pre;
  const truncated = document.createDocumentFragment();
  truncated.append(pre, element('p', 'message', '仅显示前 10,000 行。'));
  return truncated;
}

function diffView({ staged, unstaged }) {
  const fragment = document.createDocumentFragment();
  for (const [title, patch] of [['已暂存', staged], ['未暂存', unstaged]]) {
    if (patch) fragment.append(element('h3', 'diff-heading', title), codeView(patch, { patch: true }));
  }
  if (!fragment.childNodes.length) fragment.append(element('p', 'message', '此文件没有待提交的改动。'));
  return fragment;
}

async function renderViewer() {
  const request = ++fileRequest;
  ui['file-title'].textContent = selectedFile || '文件查看器';
  ui['file-title'].title = selectedFile || '';
  ui['view-switch'].hidden = !selectedFile;
  ui['content-tab'].setAttribute('aria-pressed', String(viewMode === 'content'));
  ui['diff-tab'].setAttribute('aria-pressed', String(viewMode === 'diff'));
  ui.viewer.scrollTo(0, 0);
  if (!selectedFile || !project) {
    ui.viewer.replaceChildren(emptyView());
    return;
  }
  ui.viewer.replaceChildren(element('p', 'message', '正在加载…'));
  const endpoint = viewMode === 'content' ? 'file' : 'diff';
  try {
    const result = await api(`/${project.id}/${endpoint}?${new URLSearchParams({ path: selectedFile })}`);
    if (request !== fileRequest) return;
    if (endpoint === 'diff') ui.viewer.replaceChildren(diffView(result));
    else if (result.binary) ui.viewer.replaceChildren(element('p', 'message', `无法预览此文件的文本内容（${result.size} 字节）。`));
    else ui.viewer.replaceChildren(result.content ? codeView(result.content, { file: selectedFile }) : element('p', 'message', '空文件'));
  } catch (error) {
    if (request === fileRequest) ui.viewer.replaceChildren(element('p', 'message', error.message));
  }
}

function selectFile(file, mode) {
  selectedFile = file;
  viewMode = mode;
  for (const row of ui.files.querySelectorAll('[data-path]')) {
    row.setAttribute('aria-current', String(row.dataset.path === file));
  }
  renderViewer();
}

function applyState(updated) {
  state = updated;
  if (selectedFile && state && !state.files.includes(selectedFile) && !state.changes.some(item => item.file === selectedFile)) {
    selectedFile = undefined;
  }
  renderHeader();
  renderFiles();
  renderViewer();
}

async function loadProject() {
  if (!project) return;
  const request = ++projectRequest;
  try {
    const updated = await api(`/${project.id}/state`);
    if (request === projectRequest) applyState(updated);
  } catch (error) {
    if (request === projectRequest) showNotice(error.message);
  }
}

function chooseProject(id) {
  projectRequest++;
  closeProjects();
  closeBranches();
  project = projects.find(item => item.id === id);
  if (project) localStorage.setItem('ddgit-project', project.id);
  else localStorage.removeItem('ddgit-project');
  selectedFile = undefined;
  folders.clear();
  ui.filter.value = '';
  ui['commit-message'].value = '';
  showNotice();
  applyState(undefined);
  return loadProject();
}

async function projectOperation(operation) {
  if (busy || !project) return;
  busy = true;
  closeProjects();
  closeBranches();
  projectRequest++;
  showNotice();
  renderHeader();
  try {
    await operation(project);
  } catch (error) {
    showNotice(error.message);
    await loadProject();
  } finally {
    busy = false;
    renderHeader();
  }
}

ui.add.addEventListener('click', showDialog);
ui.cancel.addEventListener('click', () => ui['project-dialog'].close());
ui.projects.addEventListener('click', () => {
  if (ui['project-options'].hidden) openProjects();
  else closeProjects();
});
ui['project-filter'].addEventListener('input', renderProjectOptions);
ui['project-info'].addEventListener('keydown', event => {
  if (event.key === 'Escape' && !ui['project-options'].hidden) {
    closeProjects();
    ui.projects.focus();
    event.preventDefault();
  }
  if (event.key === 'ArrowDown' && event.target === ui.projects && ui['project-options'].hidden) {
    openProjects();
    event.preventDefault();
  }
});
function refreshProject() {
  return projectOperation(async current => {
    ui.refresh.setAttribute('aria-busy', 'true');
    try {
      applyState(await api(`/${current.id}/refresh`, 'POST'));
    } finally {
      ui.refresh.removeAttribute('aria-busy');
    }
  });
}

ui.refresh.addEventListener('click', refreshProject);
ui['sync-changes'].addEventListener('click', async () => {
  const button = ui['sync-changes'];
  if (busy || !state?.branch) return;
  const branch = state.branch;
  button.setAttribute('aria-busy', 'true');
  button.title = '正在同步…';
  try {
    await projectOperation(async current => applyState(await api(`/${current.id}/sync`, 'POST', { branch })));
  } finally {
    button.setAttribute('aria-busy', 'false');
    button.title = '同步改动';
  }
});
ui.terminal.addEventListener('click', () => projectOperation(current => api(`/${current.id}/terminal`, 'POST')));
ui['open-folder'].addEventListener('click', () => projectOperation(current => api(`/${current.id}/folder`, 'POST')));
ui['confirm-remove'].addEventListener('click', () => {
  if (!ui['remove-dialog'].open) return;
  const id = projectToRemove;
  ui['remove-dialog'].close();
  return projectOperation(async current => {
    await api(`/${id}`, 'DELETE');
    projects = projects.filter(item => item.id !== id);
    if (current.id === id) await chooseProject(projects[0]?.id);
  });
});
ui.branches.addEventListener('click', () => {
  if (ui['branch-options'].hidden) void openBranches();
  else closeBranches();
});
ui['branch-filter'].addEventListener('input', renderBranchOptions);
ui['branch-control'].addEventListener('keydown', event => {
  const menu = ui['branch-options'];
  if (event.key === 'Escape' && !menu.hidden) {
    closeBranches();
    ui.branches.focus();
    event.preventDefault();
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  if (menu.hidden) {
    void openBranches();
    return;
  }
  const options = Array.from(ui['branch-results'].querySelectorAll('button'));
  if (!options.length) return;
  const index = options.indexOf(document.activeElement);
  const next = event.key === 'ArrowDown' ? (index + 1) % options.length
    : index <= 0 ? options.length - 1 : index - 1;
  options[next]?.focus();
});
document.addEventListener('pointerdown', event => {
  if (!ui['project-options'].hidden && !ui['project-info'].contains(event.target)) closeProjects();
  if (!ui['branch-options'].hidden && !ui['branch-control'].contains(event.target)) closeBranches();
});
ui.all.addEventListener('click', () => { listMode = 'all'; renderFiles(); });
ui.changed.addEventListener('click', () => { listMode = 'changed'; renderFiles(); });
ui.filter.addEventListener('input', renderFiles);
ui['commit-message'].addEventListener('input', updateCommitButton);
ui['commit-message'].addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !ui.commit.disabled) {
    event.preventDefault();
    ui['commit-form'].requestSubmit();
  }
});
ui['commit-form'].addEventListener('submit', event => {
  event.preventDefault();
  if (ui.commit.disabled) return;
  const message = ui['commit-message'].value;
  return projectOperation(async current => {
    const updated = await api(`/${current.id}/commit`, 'POST', { message });
    ui['commit-message'].value = '';
    applyState(updated);
  });
});
ui['content-tab'].addEventListener('click', () => selectFile(selectedFile, 'content'));
ui['diff-tab'].addEventListener('click', () => selectFile(selectedFile, 'diff'));
ui.directory.addEventListener('input', () => setProjectError());
ui['project-form'].addEventListener('submit', async event => {
  event.preventDefault();
  const trusted = event.submitter === ui['trust-project'] && !ui['trust-project'].hidden;
  ui.directory.readOnly = true;
  ui.cancel.disabled = ui['save-project'].disabled = ui['trust-project'].disabled = true;
  try {
    const added = await api('', 'POST', { directory: ui.directory.value, trusted });
    const existing = projects.some(item => item.id === added.id);
    projects = existing ? projects.map(item => item.id === added.id ? added : item) : [...projects, added];
    ui['project-dialog'].close();
    await chooseProject(added.id);
  } catch (error) {
    setProjectError(error);
  } finally {
    ui.directory.readOnly = false;
    ui.cancel.disabled = ui['save-project'].disabled = ui['trust-project'].disabled = false;
  }
});

enableSidebarResize(ui.workspace, ui['sidebar-resizer']);
applyState(undefined);
api('').then(async items => {
  projects = items;
  const saved = localStorage.getItem('ddgit-project');
  const loading = chooseProject(projects.find(item => item.id === saved)?.id || projects[0]?.id);
  const request = projectRequest;
  await loading;
  if (request === projectRequest && state) await refreshProject();
}).catch(error => showNotice(error.message));
