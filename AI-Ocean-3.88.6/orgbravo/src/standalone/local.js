// A tab credential stays out of cookies, other loopback ports and the URL history.
const key = 'ai-ocean-local';
const opening = new URLSearchParams(location.hash.slice(1)).get('open');
try {
  if (opening) {
    history.replaceState(null, '', '/');
    const response = await fetch('/open', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token: opening}), redirect: 'error'});
    if (!response.ok) throw new Error();
    sessionStorage.setItem(key, (await response.json()).token);
  }
  const token = sessionStorage.getItem(key);
  if (!token) throw new Error();
  const send = window.fetch.bind(window);
  const offline = document.createElement('p');
  offline.setAttribute('role', 'alert');
  offline.textContent = '设备授权暂时无法核实，数据可能过时。写入已暂停，恢复连接后请重新确认托管。';
  offline.hidden = true;
  document.body.prepend(offline);
  window.fetch = async (input, options) => {
    const request = new Request(input, options);
    const url = new URL(request.url);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return send(request);
    request.headers.set('X-AI-Ocean-Local', token);
    const response = await send(request, {redirect: 'error'});
    if (response.headers.has('X-AI-Ocean-Online')) offline.hidden = response.headers.get('X-AI-Ocean-Online') === '1';
    return response;
  };
  await import('/app.js');
} catch {
  document.body.textContent = '本机看板无法打开，请用启动器重新启动。';
}
