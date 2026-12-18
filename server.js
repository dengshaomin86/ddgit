'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');

const exec = promisify(execFile);
const port = Number(process.env.PORT || 4173);
const stateDirectory = path.resolve(process.env.DDGIT_DATA_DIR || path.join(__dirname, '.ddgit'));
const stateFile = path.join(stateDirectory, 'projects.json');
const maxOutput = 8 * 1024 * 1024;
const maxPreview = 1024 * 1024;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/highlight.js', ['highlight.js', 'text/javascript; charset=utf-8']],
  ['/highlight.js', ['highlight.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

async function git({ root: cwd, trusted }, args, { allowDifference = false, timeout = 20000 } = {}) {
  const safeDirectory = process.platform === 'win32' ? cwd.replaceAll('\\', '/') : cwd;
  const trustOption = trusted && !safeDirectory.endsWith('/*') ? ['-c', `safe.directory=${safeDirectory}`] : [];
  try {
    const result = await exec('git', [
      '--no-pager', '--literal-pathspecs', '-c', 'core.quotePath=false',
      '-c', `core.hooksPath=${path.join(__dirname, 'package.json')}`, ...trustOption, ...args,
    ], {
      cwd, windowsHide: true, maxBuffer: maxOutput, timeout,
      env: { ...gitEnv, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    });
    return result.stdout;
  } catch (error) {
    if (allowDifference && error.code === 1) return error.stdout;
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new RequestError(413, 'Git 输出过大，无法显示。');
    }
    if (error.code === 'ENOENT') throw new RequestError(503, '无法运行 Git 或打开项目目录。');
    if (error.killed) throw new RequestError(504, 'Git 操作超时。');
    if (error.stderr?.includes('detected dubious ownership')) {
      throw new RequestError(409, 'Git 无法验证仓库所有权。请确认输入的是你信任的仓库根目录，再选择「信任并添加」。', 'dubious_ownership');
    }
    throw new RequestError(409, error.stderr?.trim() || 'Git 操作失败。');
  }
}

let projects;
let projectWrite = Promise.resolve();
const writingRepositories = new Set();

function changeProjects(update) {
  const operation = projectWrite.then(async () => {
    const updated = update(projects);
    if (updated === projects) return;
    await fs.mkdir(stateDirectory, { recursive: true });
    const temp = path.join(stateDirectory, `projects-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, JSON.stringify(updated, null, 2));
      await fs.rename(temp, stateFile);
      projects = updated;
    } finally {
      await fs.rm(temp, { force: true });
    }
  });
  projectWrite = operation.catch(() => {});
  return operation;
}

function splitNull(value) {
  return value.split('\0').filter(Boolean);
}

async function branchOptions(project) {
  const [current, refs] = await Promise.all([
    git(project, ['branch', '--show-current']),
    git(project, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(objectname:short)%00%(authorname)%00%(subject)%00%(committerdate:iso-strict)', 'refs/heads/']),
  ]);
  const branch = current.trim();
  const branches = refs.split(/\r?\n/).filter(Boolean).map(record => {
    const [name, revision, author, commitSubject, commitTime] = record.split('\0');
    return { name, revision, author, commitSubject, commitTime };
  });
  if (branch && !branches.some(option => option.name === branch)) {
    branches.unshift({ name: branch, revision: '', author: '', commitSubject: '', commitTime: '' });
  }
  return { branch, branches };
}

function isBrowsablePath(file) {
  return !/(^|\/)node_modules\//i.test(file);
}

async function browseFiles(root, prefix = '') {
  const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true }).catch(error => {
    if (prefix && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    if (/^\.git[. ]*$/i.test(entry.name)) continue;
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isBrowsablePath(`${file}/`)) {
        for (const child of await browseFiles(root, file)) files.push(child);
      }
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      files.push(file);
    }
  }
  return files;
}

async function repository(project) {
  const [branch, commit, refs, status, files, untrackedFiles] = await Promise.all([
    git(project, ['branch', '--show-current']),
    git(project, ['log', '-1', '--no-notes', '--no-show-signature', '--encoding=UTF-8', '--format=%h%x00%s', 'HEAD', '--']).catch(error => {
      if (error.status !== 409 || error.code) throw error;
      return '';
    }),
    git(project, ['for-each-ref', '--sort=refname', '--format=%(refname:short)', 'refs/heads/']),
    git(project, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=none']),
    browseFiles(project.root),
    git(project, ['ls-files', '-z', '--others', '--exclude-standard', '--exclude=node_modules/']),
  ]);
  const branchName = branch.trim();
  const [revision, commitSubject = ''] = commit.trimEnd().split('\0');
  let sync = null;
  if (branchName && revision) {
    try {
      sync = await countCommits(project, 'HEAD', '@{upstream}');
    } catch (error) {
      if (error.status !== 409 || error.code) throw error;
    }
  }
  const remoteUrl = await repositoryWebUrl(project, branchName);
  const changes = new Map();
  for (const record of splitNull(status)) {
    const file = record.slice(3);
    const previous = changes.get(file);
    changes.set(file, {
      file, index: previous?.index || record[0], worktree: record[1],
    });
  }
  for (const file of splitNull(untrackedFiles).filter(isBrowsablePath)) {
    const previous = changes.get(file);
    changes.set(file, { file, index: previous?.index || '?', worktree: '?' });
  }
  return {
    branch: branchName, revision, commitSubject, sync, remoteUrl, branches: refs.trim().split(/\r?\n/).filter(Boolean),
    changes: Array.from(changes.values()),
    files: files.sort(),
  };
}

function webUrlFromRemote(remoteUrl) {
  const scp = /^(?:[^@\s/:]+@)?(\[[\da-f:]+\]|[\w.-]{2,}):([^\\\s].*)$/i.exec(remoteUrl);
  try {
    const url = new URL(scp && !remoteUrl.includes('://') ? `ssh://${scp[1]}/${scp[2].replace(/^\/+/, '')}` : remoteUrl);
    const web = ['http:', 'https:'].includes(url.protocol);
    if (!web && !['ssh:', 'git:'].includes(url.protocol)) return null;
    const pathname = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    if (!url.hostname || !pathname || pathname === '/') return null;
    const link = new URL(web ? url.origin : `https://${url.hostname}`);
    link.pathname = pathname;
    return link.href;
  } catch {
    return null;
  }
}

async function repositoryWebUrl(project, branch) {
  const remoteNames = (await git(project, ['remote'])).trim().split(/\r?\n/).filter(Boolean);
  if (!remoteNames.length) return null;
  const branchRemote = branch ? (await git(project, ['config', '--get', `branch.${branch}.remote`],
    { allowDifference: true })).trim() : '';
  const preferred = [branchRemote, 'origin', ...remoteNames];
  for (const remote of new Set(preferred)) {
    if (!remoteNames.includes(remote)) continue;
    const rawUrl = (await git(project, ['remote', 'get-url', '--', remote])).trim();
    const url = webUrlFromRemote(rawUrl);
    if (url) return url;
  }
  return null;
}

async function countCommits(project, local, upstream) {
  const counts = await git(project, ['rev-list', '--left-right', '--count', `${local}...${upstream}`, '--']);
  const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
  return { ahead, behind };
}

async function syncBranch(project, expectedBranch) {
  const branch = (await git(project, ['branch', '--show-current'])).trim();
  if (!branch || branch !== expectedBranch) throw new RequestError(409, '当前分支已变化，请刷新后重试。');
  const local = `refs/heads/${branch}`;
  const refs = await git(project, [
    'for-each-ref', '--count=1', '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)', local,
  ]);
  const [remote, remoteRef, tracking] = refs.trimEnd().split('\0');
  if (!remote || remote === '.' || !remoteRef?.startsWith('refs/heads/') || !tracking?.startsWith('refs/remotes/')) {
    throw new RequestError(409, '当前分支没有配置可同步的远端上游。');
  }
  const network = { timeout: 60000 };
  await git(project, ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', '--', remote, `+${remoteRef}:${tracking}`], network);
  const current = (await git(project, ['branch', '--show-current'])).trim();
  if (current !== branch) throw new RequestError(409, '同步期间当前分支已变化，请刷新后重试。');
  const { ahead, behind } = await countCommits(project, local, tracking);
  if (ahead && behind) throw new RequestError(409, '本地和远端分支已分叉，请处理分叉后再同步。');
  if (behind) await git(project, ['merge', '--ff-only', '--no-autostash', '--', tracking]);
  if (ahead) {
    await git(project, [
      '-c', `remote.${remote}.mirror=false`, 'push', '--no-follow-tags', '--recurse-submodules=no', '--',
      remote, `${local}:${remoteRef}`,
    ], network);
  }
}

function relativeFile(root, file) {
  if (!file || path.isAbsolute(file) || (process.platform === 'win32' && /[\\:]/.test(file)) ||
      file.split('/').some(part => !part || part === '.' || part === '..' || /^\.git[. ]*$/i.test(part))) {
    throw new RequestError(400, '文件路径无效。');
  }
  return path.resolve(root, file);
}

async function regularFile(root, file) {
  const target = relativeFile(root, file);
  try {
    const actual = await fs.realpath(target);
    const relative = path.relative(root, actual);
    const info = await fs.lstat(target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        relative.split(path.sep).some(part => /^\.git[. ]*$/i.test(part)) || !info.isFile()) {
      throw new RequestError(400, '只能预览项目内的普通文件。');
    }
    return { target: actual, size: info.size };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new RequestError(404, '工作区中没有此文件。可切换到差异标签查看改动。');
    throw error;
  }
}

async function preview(project, file) {
  const { target, size } = await regularFile(project.root, file);
  if (size > maxPreview) throw new RequestError(413, '文件超过 1 MiB，无法预览。');
  const handle = await fs.open(target, 'r');
  try {
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      return { binary: true, size: bytesRead };
    }
    return content.includes('\0') ? { binary: true, size: bytesRead } : { content, size: bytesRead };
  } finally {
    await handle.close();
  }
}

async function differences(project, file) {
  relativeFile(project.root, file);
  const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const [staged, unstaged, status] = await Promise.all([
    git(project, ['diff', '--cached', ...options, '--', file]),
    git(project, ['diff', ...options, '--', file]),
    git(project, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', file]),
  ]);
  if (!splitNull(status).includes(`?? ${file}`)) return { staged, unstaged };
  const { target, size } = await regularFile(project.root, file);
  if (size > maxOutput) throw new RequestError(413, '未跟踪文件过大，无法显示差异。');
  const untracked = await git(project, ['diff', '--no-index', ...options, '--', '/dev/null', path.relative(project.root, target)], { allowDifference: true });
  return { staged, unstaged: untracked };
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16384) throw new RequestError(413, '请求内容过大。');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new RequestError(400, '请求内容无效。');
}

async function openTerminal(project) {
  if (process.platform !== 'win32') throw new RequestError(501, '打开命令行窗口目前仅支持 Windows。');
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  try {
    // Keep the repository path out of the command string. The new window inherits cwd.
    const launcher = spawn(cmd, ['/d', '/c', 'start "" "%SystemRoot%\\System32\\cmd.exe" /d'], {
      cwd: project.root, stdio: 'ignore', windowsHide: true, timeout: 5000, windowsVerbatimArguments: true,
    });
    const [code] = await once(launcher, 'exit');
    if (code !== 0) throw new Error('Terminal launcher failed');
  } catch {
    throw new RequestError(409, '无法在项目目录打开命令行窗口，请检查目录是否可用。');
  }
  return { opened: true };
}

async function openFolder(project) {
  if (process.platform !== 'win32') throw new RequestError(501, '打开本地目录目前仅支持 Windows。');
  try {
    const directory = await fs.stat(project.root);
    if (!directory.isDirectory()) throw new Error('Project directory unavailable');
    const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    const child = spawn(explorer, [project.root], { detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    child.unref();
  } catch {
    throw new RequestError(409, '无法打开项目目录，请检查目录是否可用。');
  }
  return { opened: true };
}

async function api(request, url) {
  const { method } = request;
  if (url.pathname === '/api/projects') {
    if (method === 'GET') return projects;
    if (method === 'POST') {
      const body = await readBody(request);
      const { directory } = body;
      const trusted = body.trusted === true;
      if (typeof directory !== 'string' || !path.isAbsolute(directory.trim())) {
        throw new RequestError(400, '请输入本地仓库的绝对路径。');
      }
      const cwd = await fs.realpath(directory.trim()).catch(() => null);
      if (!cwd || !(await fs.stat(cwd)).isDirectory()) throw new RequestError(404, '目录不存在。');
      const root = await fs.realpath((await git({ root: cwd, trusted }, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''));
      if (trusted && root !== cwd) throw new RequestError(400, '请填写要信任的仓库根目录。');
      let project;
      await changeProjects(current => {
        project = current.find(item => item.root === root);
        if (project) {
          if (!trusted || project.trusted) return current;
          project = { ...project, trusted: true };
          return current.map(item => item.id === project.id ? project : item);
        }
        project = { id: randomUUID(), name: path.basename(root) || root, root, ...(trusted && { trusted }) };
        return [...current, project];
      });
      return project;
    }
  }
  const match = /^\/api\/projects\/([\w-]+)(?:\/(state|branches|file|diff|switch|terminal|folder|stage|commit|sync|refresh))?$/.exec(url.pathname);
  if (!match) throw new RequestError(404, '接口不存在。');
  const [, id, action] = match;
  const project = projects.find(item => item.id === id);
  if (!project) throw new RequestError(404, '项目不存在。');
  if (!action && method === 'DELETE') {
    await changeProjects(current => current.filter(item => item.id !== id));
    return { removed: true };
  }
  if (method === 'GET') {
    if (action === 'state') return repository(project);
    if (action === 'branches') return branchOptions(project);
    if (action === 'file') return preview(project, url.searchParams.get('path'));
    if (action === 'diff') return differences(project, url.searchParams.get('path'));
  }
  if (method === 'POST' && action === 'terminal') return openTerminal(project);
  if (method === 'POST' && action === 'folder') return openFolder(project);
  if (method === 'POST' && ['switch', 'stage', 'commit', 'sync', 'refresh'].includes(action)) {
    const body = action === 'refresh' ? null : await readBody(request);
    if (writingRepositories.has(project.root)) throw new RequestError(409, '项目正在执行另一项 Git 操作。');
    writingRepositories.add(project.root);
    try {
      if (action === 'switch') {
        const { branch } = body;
        if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw new RequestError(400, '分支名称无效。');
        await git(project, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
        await git(project, ['switch', '--no-guess', '--', branch]);
      } else if (action === 'stage') {
        const { file, all } = body;
        if (all === true && file === undefined) {
          await git(project, ['add', '-A', '--']);
        } else {
          if (typeof file !== 'string' || file.includes('\0')) throw new RequestError(400, '请选择要暂存的文件。');
          relativeFile(project.root, file);
          await git(project, ['add', '--', file]);
        }
      } else if (action === 'refresh') {
        await git(project, ['fetch', '--all', '--no-recurse-submodules'], { timeout: 60000 });
      } else if (action === 'sync') {
        await syncBranch(project, body.branch);
      } else {
        const { message } = body;
        if (typeof message !== 'string' || !message.trim() || message.includes('\0')) {
          throw new RequestError(400, '请输入有效的提交说明。');
        }
        await git(project, ['commit', '--cleanup=whitespace', '-m', message]);
      }
      return await repository(project);
    } finally {
      writingRepositories.delete(project.root);
    }
  }
  throw new RequestError(405, '请求方法不受支持。');
}

function sendJson(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function handle(request, response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  const local = `127.0.0.1:${server.address().port}`;
  const allowedHosts = [local, `localhost:${server.address().port}`];
  if (!allowedHosts.includes(request.headers.host)) {
    return sendJson(response, 403, { error: '请使用本地地址打开应用。' });
  }
  try {
    const url = new URL(request.url, `http://${local}`);
    if (url.pathname.startsWith('/api/')) {
      const origin = request.headers.origin;
      if (request.headers['x-ddgit'] !== '1' || (origin && !allowedHosts.some(host => origin === `http://${host}`))) {
        throw new RequestError(403, '请求来源无效。');
      }
      return sendJson(response, 200, await api(request, url));
    }
    const asset = assets.get(url.pathname);
    if (!asset || request.method !== 'GET') throw new RequestError(404, '页面不存在。');
    const content = await fs.readFile(path.join(__dirname, 'public', asset[0]));
    response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
    response.end(content);
  } catch (error) {
    if (!(error instanceof RequestError)) console.error(error);
    sendJson(response, error.status || 500, {
      error: error.status ? error.message : '服务暂时无法完成请求。',
      code: error instanceof RequestError ? error.code : undefined,
    });
  }
}

const server = http.createServer(handle);

async function main() {
  try {
    projects = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    if (!Array.isArray(projects)) throw new Error('项目配置必须为数组。');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    projects = [];
  }
  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${server.address().port}`;
    console.log(`DDGit 已启动：${url}`);
    if (process.platform !== 'win32' || process.argv.slice(2).includes('--no-browser')) return;
    const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    execFile(cmd, ['/d', '/c', `start "" "${url}"`], {
      windowsHide: true, windowsVerbatimArguments: true, timeout: 10000,
    }, error => {
      if (error) console.warn(`无法自动打开浏览器，请手动访问 ${url}`);
    });
  });
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
