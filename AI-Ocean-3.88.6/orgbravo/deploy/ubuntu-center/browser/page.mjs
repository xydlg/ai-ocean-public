export const pageMethods = [
  'url', 'title', 'goto', 'reload', 'evaluate', 'waitForFunction', 'waitForTimeout',
  'click', 'dblclick', 'hover', 'fill', 'press', 'focus',
];
export const mouseMethods = ['click', 'move', 'down', 'up', 'wheel'];
export const keyboardMethods = ['press', 'down', 'up', 'type', 'insertText'];

function checkNavigation(address) {
  if (typeof address === 'string' && (address === 'about:blank' ||
      /^data:text\/html(?:;[^,]*)?,/iu.test(address) ||
      ['http:', 'https:'].includes(URL.parse(address)?.protocol))) return;
  throw new TypeError('浏览器只允许访问 HTTP、HTTPS、about:blank 或内嵌 HTML 页面。');
}

// Playwright evaluates this expression in the renderer. Never compile the
// worker's source in the daemon. The argument is JSON data, even for keys
// such as "__proto__" that have special meaning in object literals.
function expression({source, isFunction, hasArgument}, value) {
  if (typeof source !== 'string' || typeof isFunction !== 'boolean' || typeof hasArgument !== 'boolean') {
    throw new TypeError('浏览器页面脚本格式无效。');
  }
  if (!isFunction) return source;
  const argument = hasArgument ? `JSON.parse(${JSON.stringify(JSON.stringify(value))})` : '';
  return `(${source}\n)(${argument})`;
}

function locator(page, selector) {
  if (typeof selector !== 'string' || !selector) throw new TypeError('浏览器控件定位条件无效。');
  if (!selector.startsWith('loc=')) return page.locator(selector);
  const role = /^loc=role:([a-z]+)\[name="([^"]+)"\]$/u.exec(selector);
  if (!role) throw new TypeError('不支持此浏览器角色定位条件。');
  return page.getByRole(role[1], {name:role[2], exact:true});
}

function actionArgs(args) {
  const options = args.at(-1);
  if (!options || typeof options !== 'object') return args;
  const {label, strict, ...rest} = options;
  return [...args.slice(0, -1), rest];
}

export async function operate(page, method, args) {
  if (typeof method !== 'string' || !Array.isArray(args)) throw new TypeError('浏览器操作格式无效。');
  if (method.startsWith('mouse.') && mouseMethods.includes(method.slice(6))) {
    return page.mouse[method.slice(6)](...actionArgs(args));
  }
  if (method.startsWith('keyboard.') && keyboardMethods.includes(method.slice(9))) {
    return page.keyboard[method.slice(9)](...actionArgs(args));
  }
  if (!pageMethods.includes(method)) throw new TypeError('不支持此浏览器操作。');
  switch (method) {
    case 'url':
    case 'title':
      return page[method]();
    case 'goto':
    case 'reload':
      checkNavigation(method === 'goto' ? args[0] : page.url());
      // A Playwright Response is a live handle and cannot cross the socket.
      await page[method](...actionArgs(args));
      return;
    case 'evaluate':
      return page.evaluate(expression(args[0], args[1]));
    case 'waitForFunction': {
      const options = args[2] ?? {};
      let handle;
      try {
        handle = await page.waitForFunction(expression(args[0], args[1]), undefined, options);
      } catch (error) {
        // The legacy list accepts this one timeout while waiting for a UUID.
        if (error.name !== 'TimeoutError' || !Number.isFinite(options.timeout)) throw error;
        throw new Error(`page.waitForFunction timed out after ${options.timeout}ms`, {cause:error});
      }
      await handle.dispose();
      return true;
    }
    case 'waitForTimeout':
      return page.waitForTimeout(args[0]);
    default:
      // Locator actions require a single match, including text= and xpath=.
      return locator(page, args[0])[method](...actionArgs(args.slice(1)));
  }
}
