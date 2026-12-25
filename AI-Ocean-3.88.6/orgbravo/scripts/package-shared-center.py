"""打包 AI-Ocean 共享中台的浏览器入口，可选签发一次性操作员邀请。"""

import argparse
from base64 import b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from html import escape
from ipaddress import IPv4Address, IPv6Address
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import zipfile


ACCESS = Path(__file__).resolve().parents[1] / 'src/simple/shared-center-access.mjs'
WEB = ACCESS.parent / 'web'
DESKTOP_ORIGIN = 'https://center.example.invalid'
DNS_LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
HTTPS_ORIGIN = re.compile(
    rf'https://(?P<host>{DNS_LABEL}(?:\.{DNS_LABEL})*|\[[a-f0-9:.]+\])(?::(?P<port>[0-9]{{1,5}}))?/?',
    re.ASCII | re.IGNORECASE,
)
GRANT_ID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
INVITE_TOKEN = re.compile(r'[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]')

DESKTOP_TRANSPORT = r'''
function startDesktop(runWorkbench) {
  const config = document.getElementById('desktop-config');
  const {base, grant, invitation, invitationExpiry} = config.dataset;
  config.remove();
  const gate = document.getElementById('desktop-access');
  const status = document.getElementById('desktop-status');
  const activate = document.getElementById('desktop-activate');
  const workbench = document.getElementById('desktop-workbench');
  const origin = new URL(base).origin;
  const apiPrefix = new URL(base).pathname + '/api/';
  const scope = JSON.stringify([origin, grant]);
  const key = 'ai-ocean.desktop.v1:' + scope;
  const encoder = new TextEncoder();
  const additionalData = encoder.encode(JSON.stringify([origin, grant, location.host, location.pathname]));
  const expired = '会话已到期或被撤销。请让持有人为当前设备和浏览器另发邀请。';
  const storageBlocked = '浏览器无法保存此文件的会话。请解压后用 Chrome 或 Edge 的普通窗口打开，并允许本地存储，再重试激活。';
  const networkError = '暂时无法连接共享中台。请检查网络，或请持有人核对网关。';
  const sessionPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
  const client = 'desktop-v1';
  let storage, encryptionKey, active;
  let attempting = false;

  function show(message, retry = false) {
    status.textContent = message;
    activate.hidden = !retry;
    activate.disabled = !retry;
  }

  function encode(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
  }

  function decode(value) {
    const bytes = Uint8Array.from(atob(value.replace(/-/gu, '+').replace(/_/gu, '/')), character => character.charCodeAt(0));
    if (encode(bytes) !== value) throw new Error('会话数据格式无效');
    return bytes;
  }

  async function deriveKey() {
    // Each one-time invitation is an independent 32-byte random value.
    const material = await crypto.subtle.importKey('raw', decode(invitation), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('AI-Ocean desktop session storage v1'),
      info: encoder.encode(scope),
    }, material, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  }

  async function seal(record) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData},
      encryptionKey, encoder.encode(JSON.stringify(record)));
    return JSON.stringify({version: 1, iv: encode(iv), ciphertext: encode(ciphertext)});
  }

  async function unseal(raw) {
    if (typeof raw !== 'string' || raw.length > 512) throw new Error('会话数据格式无效');
    const value = JSON.parse(raw);
    if (value?.version !== 1 || Object.keys(value).length !== 3 ||
        typeof value.iv !== 'string' || value.iv.length !== 16 || typeof value.ciphertext !== 'string') {
      throw new Error('会话数据格式无效');
    }
    const bytes = await crypto.subtle.decrypt({name: 'AES-GCM', iv: decode(value.iv), additionalData},
      encryptionKey, decode(value.ciphertext));
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async function current() {
    const sealed = storage.getItem(key);
    if (sealed === null) return null;
    try { return {sealed, record: await unseal(sealed)}; } catch { return {sealed}; }
  }

  function isLive(candidate) {
    return typeof candidate?.session === 'string' && sessionPattern.test(candidate.session) &&
      Number.isSafeInteger(candidate.expiresAt) && candidate.expiresAt > Date.now();
  }

  function save(storageKey, value) {
    storage.setItem(storageKey, value);
    const read = storage.getItem(storageKey);
    if (read !== value) throw new Error('本地存储未能确认写入');
    return read;
  }

  async function checkStorage() {
    const probe = key + ':probe:' + crypto.randomUUID();
    // Exercise sealing and storage with a record at least as large as a real session.
    const sample = {session: 'A'.repeat(43), expiresAt: Number.MAX_SAFE_INTEGER};
    const value = await seal(sample);
    let read;
    try {
      read = save(probe, value);
    } finally {
      storage.removeItem(probe);
    }
    const recovered = await unseal(read);
    if (recovered.session !== sample.session || recovered.expiresAt !== sample.expiresAt) {
      throw new Error('会话数据校验失败');
    }
  }

  async function endSession(sealed = active?.sealed) {
    active = null;
    for (const dialog of workbench.querySelectorAll('dialog[open]')) dialog.close();
    workbench.inert = true;
    workbench.hidden = true;
    gate.hidden = false;
    try {
      const ended = await seal({ended: true});
      if (storage.getItem(key) === sealed) save(key, ended);
    } catch { /* The server also rejects the ended session. */ }
    show(expired);
  }

  function reuse({sealed, record}) {
    if (!record) {
      show('无法验证本地会话。请用原文件和同一浏览器打开，或请持有人另发邀请。');
      return;
    }
    if (record.ended === true) return show(expired);
    if (!isLive(record)) return endSession(sealed);
    active = {...record, sealed};
    show('正在核对共享中台会话…');
    runWorkbench(transport);
  }

  async function transport(path, options) {
    if (!active) throw new Error(expired);
    if (!isLive(active)) {
      await endSession();
      throw new Error(expired);
    }
    const target = new URL(base + '/api/' + path);
    if (target.origin !== origin || !target.pathname.startsWith(apiPrefix) || target.hash) {
      throw new Error('共享中台请求地址无效');
    }
    const session = active;
    const headers = new Headers(options.headers);
    headers.set('Authorization', 'Bearer ' + session.session);
    headers.set('X-AI-Ocean-Client', client);
    let response;
    try {
      response = await fetch(target, {...options, headers, credentials: 'omit',
        redirect: 'error', referrerPolicy: 'no-referrer'});
    } catch (error) {
      if (active && !gate.hidden && !options.signal?.aborted) show(networkError);
      if (active && !gate.hidden && options.signal?.reason?.name === 'TimeoutError') show(networkError);
      throw error;
    }
    if (active !== session) throw new Error(expired);
    if (response.status === 401 || !isLive(session)) {
      await endSession();
      throw new Error(expired);
    }
    if (!gate.hidden && target.pathname === apiPrefix + 'state') {
      const state = response.ok ? await response.clone().json().catch(() => null) : null;
      if (active !== session) throw new Error(expired);
      if (Array.isArray(state?.anchors) && Array.isArray(state.accounts) && typeof state.csrf === 'string') {
        workbench.hidden = false;
        workbench.inert = false;
        gate.hidden = true;
      } else {
        show('共享网关暂时未返回可用的工作台状态。请让持有人核对服务。');
      }
    }
    return response;
  }

  async function redeem() {
    show('正在激活本机访问…');
    let response;
    try {
      response = await fetch(base + '/redeem', {method: 'POST', cache: 'no-store',
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10_000),
        headers: {'X-AI-Ocean-Client': client, 'Content-Type': 'application/json'},
        body: JSON.stringify({token: invitation})});
    } catch {
      show(networkError + ' 连接恢复后可手动重试激活。', true);
      return;
    }
    if (response.status === 401) {
      try {
        const stored = await current();
        if (stored) return reuse(stored);
      } catch { /* The invitation was rejected. */ }
      show('邀请已过期、已使用或已撤销。请让持有人为当前设备和浏览器另发邀请。');
      return;
    }
    if (!response.ok) {
      show('共享网关未能确认激活。请让持有人核对服务后再试。', true);
      return;
    }
    const exchange = await response.json().catch(() => null);
    if (!isLive(exchange)) {
      show('共享网关未返回有效会话。请让持有人核对本次激活记录。');
      return;
    }
    const record = {session: exchange.session, expiresAt: exchange.expiresAt};
    let sealed;
    try {
      sealed = save(key, await seal(record));
    } catch {
      show('邀请已激活，但浏览器未能保存会话。请让持有人核对授权并另发邀请。');
      return;
    }
    return reuse({sealed, record});
  }

  function visible() {
    return !document.prerendering && document.visibilityState === 'visible';
  }

  async function openAccess() {
    if (!visible()) return false;
    try {
      storage = window.localStorage;
      encryptionKey ??= await deriveKey();
      const stored = await current();
      if (!visible()) return false;
      if (stored) {
        await reuse(stored);
        return true;
      }
      if (Number(invitationExpiry) <= Date.now()) {
        show('邀请已过期。请让工作台持有人另发邀请。');
        return true;
      }
      await checkStorage();
    } catch {
      show(storageBlocked, true);
      return true;
    }
    if (!visible()) return false;
    await redeem();
    return true;
  }

  async function openExclusively() {
    if (!navigator.locks) return openAccess();
    // Browsers that partition file: storage differently can also deny file: locks.
    let entered = false;
    try {
      return await navigator.locks.request(key, () => {
        entered = true;
        return openAccess();
      });
    } catch (error) {
      if (entered || error?.name !== 'SecurityError') throw error;
      return openAccess();
    }
  }

  async function openWhenVisible() {
    if (attempting || !visible()) return;
    attempting = true;
    document.removeEventListener('visibilitychange', openWhenVisible);
    document.removeEventListener('prerenderingchange', openWhenVisible);
    show('正在核对本机访问…');
    let finished;
    try {
      finished = await openExclusively();
    } catch {
      show(storageBlocked, true);
    } finally {
      attempting = false;
    }
    if (finished === false) waitForVisibility();
  }

  function waitForVisibility() {
    show('请切换到此浏览器标签页，工作台将在显示时打开。');
    document.addEventListener('visibilitychange', openWhenVisible);
    document.addEventListener('prerenderingchange', openWhenVisible);
    void openWhenVisible();
  }

  if (location.protocol !== 'file:' || window.top !== window.self) {
    return show('请先解压，再用浏览器单独打开本机的「打开投放中台.html」。');
  }
  if (!grant || !sessionPattern.test(invitation)) {
    return show('请让工作台持有人为当前设备和浏览器发放一次性邀请 ZIP。');
  }
  activate.addEventListener('click', () => {
    if (!activate.disabled) void openWhenVisible();
  });
  waitForVisibility();
}
'''


class PackageError(Exception):
    pass


def https_origin(value):
    error = '请指定仅含主机名和可选端口的 HTTPS Origin'
    match = HTTPS_ORIGIN.fullmatch(value)
    if not match:
        raise argparse.ArgumentTypeError(error)
    host = match['host'].lower()
    port = int(match['port'] or '443')
    if len(host) > 253 or not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError(error)
    try:
        if host.startswith('['):
            host = f'[{IPv6Address(host[1:-1]).compressed}]'
        else:
            last_label = host.rsplit('.', 1)[-1]
            if last_label.isdecimal() or re.fullmatch(r'0x[0-9a-f]*', last_label):
                host = str(IPv4Address(host))
    except ValueError:
        raise argparse.ArgumentTypeError(error) from None
    return f'https://{host}' + ('' if port == 443 else f':{port}')


def run_access(command):
    # The issue command writes the credential only to a pipe. Suppress its
    # diagnostics and give Node no inherited loader, debug or credential settings.
    try:
        process = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, env={}, timeout=15)
    except subprocess.TimeoutExpired as error:
        return False, error.stdout or b''
    return process.returncode == 0, process.stdout


def read_json(line):
    def unique_keys(pairs):
        record = dict(pairs)
        if len(record) != len(pairs):
            raise ValueError('重复的 JSON 字段')
        return record

    try:
        return json.loads(line, object_pairs_hook=unique_keys)
    except ValueError:
        return None


def issued_receipt(output):
    lines = output.splitlines()
    receipts = []
    for line in lines:
        record = read_json(line)
        if (isinstance(record, dict) and record.keys() == {'id', 'token', 'expiresAt'}
                and isinstance(record['id'], str) and GRANT_ID.fullmatch(record['id'])):
            receipts.append(record)
    # Recover a single known issuance even if the helper exits unsuccessfully
    # or adds unexpected output. Never select a grant by label or recency.
    return (receipts[0] if len(receipts) == 1 else {}), len(lines) == 1


def expiry_text(value):
    if type(value) is not int or value <= 0:
        return None
    try:
        expiry = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=value)
    except OverflowError:
        return None
    return expiry.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def browser_files(root, url, personal):
    link = '激活一次性邀请' if personal else '打开共享中台'
    page = f'''<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>AI-Ocean 共享中台</title>
<p><a href="{escape(url, quote=True)}">{link}</a></p>
'''
    use = ('只在要开通的设备和浏览器激活一次。需要开通另一台设备时，请让持有人另发邀请。'
           if personal else '首次开通请使用持有人单独发给你的一次性邀请。')
    readme = '\r\n'.join([
        'AI-Ocean 共享中台',
        'Mac 打开 AI-Ocean.webloc，Windows 打开 AI-Ocean.url，也可以用浏览器打开 Open AI-Ocean.html。',
        use,
        f'激活后收藏根地址 {root}，以后从收藏进入。',
        '操作员可访问整个共享中台的业务数据，并使用现有账户操作权限。',
        '',
    ])
    return {
        'AI-Ocean.webloc': plistlib.dumps({'URL': url}),
        'AI-Ocean.url': f'[InternetShortcut]\r\nURL={url}\r\n'.encode('ascii'),
        'Open AI-Ocean.html': page.encode('utf-8'),
        'README.txt': readme.encode('utf-8'),
    }


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise PackageError('工作台源码的打包入口已变更，请核对 HTML 标签和 API 请求入口')
    return source.replace(old, new, 1)


def content_hash(source):
    return "'sha256-" + b64encode(sha256(source.encode('utf-8')).digest()).decode('ascii') + "'"


def prepare_desktop(origin):
    html = (WEB / 'index.html').read_text(encoding='utf-8')
    js = (WEB / 'app.js').read_text(encoding='utf-8')
    css = (WEB / 'style.css').read_text(encoding='utf-8')
    if (len(re.findall(r'\bfetch\s*\(', js)) != 1 or re.search(r'(?m)^\s*(?:import|export)\b', js)
            or re.search(r'</?script\b|<!--', js, re.I) or re.search(r'</style\b|@import\b|\burl\s*\(', css, re.I)
            or len(re.findall(r'<(?:script|link)\b', html, re.I)) != 2):
        raise PackageError('工作台源码增加了网络或资源入口，请核对独立 HTML 能否完整运行')
    js = replace_once(js, "await fetch('/api/' + path,", 'await desktopFetch(path,')
    js = replace_once(js, "  byId('connect').disabled = !canWrite() || Boolean(connected || connection?.pending);\n", '')
    js = replace_once(js, "'等待 ChatGPT 登录…' : '连接 ChatGPT'",
                      "'等待中台 Mac 登录 ChatGPT…' : '请在中台 Mac 登录 ChatGPT'")
    js = replace_once(js, '请先连接 ChatGPT 并授权分析', '请在中台 Mac 登录 ChatGPT 并授权分析')
    connect_handlers = re.findall(r"(?ms)^byId\('connect'\)\.addEventListener\('click', [^\n]+\n.*?^\}\);\n\n", js)
    if len(connect_handlers) != 1:
        raise PackageError('工作台源码的 ChatGPT 连接入口已变更，请核对独立 HTML 的状态显示')
    js = replace_once(js, connect_handlers[0], '')
    program = f'{DESKTOP_TRANSPORT}\nstartDesktop(desktopFetch => {{\n{js}\n}});\n'
    policy = ("default-src 'none'; " + f"script-src {content_hash(program)}; style-src {content_hash(css)}; "
              + f"connect-src {origin}; base-uri 'none'; form-action 'none'; object-src 'none'")
    html = replace_once(html, '<meta charset="utf-8">',
                        '<meta charset="utf-8">\n  <meta name="referrer" content="no-referrer">\n'
                        f'  <meta http-equiv="Content-Security-Policy" content="{escape(policy, quote=True)}">')
    html = replace_once(html, '<link rel="stylesheet" href="/style.css">', f'<style>{css}</style>')
    html = replace_once(html, '<script type="module" src="/app.js"></script>', f'<script type="module">{program}</script>')
    html = replace_once(html, '<a href="/" aria-current="page">', '<a href="" aria-current="page">')
    html = replace_once(html, '<button type="button" id="connect" disabled>连接 ChatGPT</button>',
                        '<span id="connect" class="meta" role="status">正在核对 ChatGPT 连接…</span>')
    html = replace_once(html, '<body>', '''<body>
  <!-- DESKTOP_CONFIGURATION -->
  <main class="wrap" id="desktop-access" aria-labelledby="desktop-title">
    <section class="panel empty">
      <h1 id="desktop-title">投放工作台</h1>
      <p id="desktop-status" role="status">正在核对本机访问…</p>
      <button type="button" class="primary" id="desktop-activate" hidden>重试激活</button>
    </section>
  </main>
  <div id="desktop-workbench" hidden inert>''')
    return replace_once(html, '</body>', '  </div>\n</body>')


def desktop_files(html, origin, receipt):
    attributes = {
        'data-base': origin + '/ai-ocean-share/device',
        'data-grant': receipt.get('id', ''),
        'data-invitation': receipt.get('token', ''),
        'data-invitation-expiry': receipt.get('expiresAt', ''),
    }
    data = ' '.join(f'{name}="{escape(str(value), quote=True)}"' for name, value in attributes.items())
    html = replace_once(html, '<!-- DESKTOP_CONFIGURATION -->', f'<template id="desktop-config" {data}></template>')
    use = ('请在邀请签发后 24 小时内打开 HTML，工作台会自动激活。以后用同一浏览器打开原文件，会话最长 30 天。'
           if receipt else '请让工作台持有人为当前设备和浏览器发放一次性邀请 ZIP。')
    readme = '\r\n'.join([
        'AI-Ocean 共享投放中台',
        'Mac 和 Windows 请先完整解压 ZIP，再用 Chrome 或 Edge 的普通窗口打开「打开投放中台.html」。接收方只需浏览器。',
        use,
        'ChatGPT 连接状态可在工作台查看，登录和连接设置由持有人在中台 Mac 处理。',
        '换设备、换浏览器、换另一份文件或给下一位操作员使用时，请让持有人另发邀请。',
        '操作员可访问整个共享中台的业务数据，并使用现有账户操作权限。',
        '',
    ])
    return {'打开投放中台.html': html.encode('utf-8'), 'README.txt': readme.encode('utf-8')}


def write_archive(stream, files):
    with zipfile.ZipFile(stream, 'w') as archive:
        for name, content in files.items():
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100600 << 16
            archive.writestr(entry, content)


def package(options):
    output = Path(options.output).absolute()
    if os.path.lexists(output):
        raise PackageError('输出路径已经存在，请选择新的 ZIP 文件')
    personal = options.operator is not None
    root = options.origin + '/'
    url = root
    attempted = False
    revoke = None
    published = False
    if personal:
        node = shutil.which('node')
        if node is None or not ACCESS.is_file():
            raise PackageError('签发邀请需要 Node.js 和仓库中的共享访问管理入口')
        cli = [os.path.abspath(node), str(ACCESS)]
        directory = str(Path(options.directory).absolute())
    try:
        html = prepare_desktop(options.origin) if options.desktop else None
        receipt = {}
        with tempfile.NamedTemporaryFile(prefix='.ai-ocean-package-', dir=output.parent) as stream:
            os.fchmod(stream.fileno(), 0o600)
            if personal:
                attempted = True
                ok, response = run_access([*cli, 'issue', '--directory', directory, '--label=' + options.operator,
                                           '--confirm-full-workspace'])
                receipt, single_line = issued_receipt(response)
                if 'id' in receipt:
                    revoke = [*cli, 'revoke', '--directory', directory, '--id', receipt['id']]
                valid_until = expiry_text(receipt.get('expiresAt'))
                token = receipt.get('token')
                if not (ok and single_line and valid_until and isinstance(token, str) and INVITE_TOKEN.fullmatch(token)):
                    raise PackageError('未取得有效的一次性邀请回执')
                if not options.desktop:
                    url = root + 'join#invite=' + token
            files = (desktop_files(html, options.origin, receipt) if options.desktop else browser_files(root, url, personal))
            write_archive(stream, files)
            stream.flush()
            os.fsync(stream.fileno())
            # A same-directory hard link publishes the complete 0600 file and fails
            # atomically if another process has already taken the destination name.
            os.link(stream.name, output, follow_symlinks=False)
            published = True
    except (OSError, PackageError, KeyboardInterrupt) as error:
        if published:
            if personal:
                print_receipt(receipt['id'], valid_until, revoke)
            raise PackageError('ZIP 已生成，临时文件清理需要核查') from None
        if isinstance(error, FileExistsError):
            message = '输出路径已经存在，请选择新的 ZIP 文件'
        elif isinstance(error, OSError):
            message = f'无法生成 ZIP（{error.strerror or "文件操作失败"}）'
        elif isinstance(error, KeyboardInterrupt):
            message = '打包已中断'
        else:
            message = str(error)
        if revoke:
            try:
                ok, response = run_access(revoke)
                confirmation = read_json(response)
                revoked = ok and isinstance(confirmation, dict) and confirmation.get('revoked') is True
            except (OSError, KeyboardInterrupt):
                revoked = False
            if revoked:
                message += f'。已撤销本次授权 {revoke[-1]}'
            else:
                message += f'。请核查本次授权并执行撤销\n{shlex.join(revoke)}'
        elif attempted:
            message += '。请按本次操作员标签和时间核查签发记录'
        raise PackageError(message) from None

    if personal:
        print_receipt(receipt['id'], valid_until, revoke)
    elif options.desktop:
        print('已生成共享中台的桌面浏览器入口 ZIP。')
    else:
        print('已生成共享中台的普通浏览器入口 ZIP。')


def print_receipt(grant_id, valid_until, revoke):
    print('已生成共享中台的一次性邀请 ZIP。')
    print(f'授权编号 {grant_id}')
    print(f'邀请有效至 {valid_until}（UTC）')
    print('权限覆盖整个共享中台的业务数据与现有账户操作。')
    print('撤销此授权的命令')
    print(shlex.join(revoke))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--output', required=True, metavar='ZIP', help='新 ZIP 文件路径')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--desktop', action='store_true', help='生成 Mac 和 Windows 可打开的独立 HTML（默认）')
    mode.add_argument('--web', action='store_true', help='为本地 HTTPS 测试站点生成浏览器快捷方式')
    parser.add_argument('--origin', type=https_origin, help='共享中台的 HTTPS Origin')
    parser.add_argument('--directory', metavar='DIR', help='个性化邀请使用的中台数据目录')
    parser.add_argument('--operator', metavar='LABEL', help='个性化邀请使用的操作员标签')
    parser.add_argument('--confirm-full-workspace', action='store_true', help='确认授予整个共享中台的操作员权限')
    options = parser.parse_args()
    options.desktop = not options.web
    options.origin = options.origin or DESKTOP_ORIGIN
    host = urlsplit(options.origin).hostname
    device_host = urlsplit(DESKTOP_ORIGIN).hostname
    device_site = host == device_host or host.endswith('.' + device_host)
    local = not device_site and (host in ('127.0.0.1', '::1') or host.endswith(('.test', '.invalid')))
    if options.web and not local:
        parser.error('--web 仅支持回环地址或保留的测试域名')
    if options.desktop and options.origin != DESKTOP_ORIGIN and not local:
        parser.error('桌面包仅支持生产设备入口或本地测试站点')
    if options.directory is not None or options.operator is not None or options.confirm_full_workspace:
        if not (options.directory and options.directory.strip() and options.operator and options.operator.strip()
                and options.confirm_full_workspace):
            parser.error('签发邀请须同时指定 --directory、--operator 和 --confirm-full-workspace')
    try:
        package(options)
    except PackageError as error:
        sys.exit(str(error))


if __name__ == '__main__':
    main()
