import {randomInt, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isPrivateFile, openPrivateDb, privateDirectory} from '../../../src/runtime/private-db.mjs';
import {home, offline, problem} from './ipc.mjs';
import {operate} from './page.mjs';

const protectedSpace = () => problem('EGO_SPACE_PROTECTED', '工作区身份或操作结果待核实，已禁止继续使用。');
const busy = () => problem('EGO_SPACE_BUSY', '专用浏览器页面正在执行另一项操作。');
const profileMismatch = () => problem('EGO_ROOM_PROFILE_MISMATCH', '专用浏览器只支持本机登记的单一配置。');
const validText = (value, limit) => typeof value === 'string' && value.length && value === value.trim() &&
  value.length <= limit && !/\p{Cc}/u.test(value);

// This is a directory of reservations, never a journal of navigation or clicks.
// EXCLUSIVE stays held between transactions. Only the process holding it can
// remove a stale socket or start Chromium with this user data directory.
export function reserveProfile() {
  privateDirectory(home, {create:true});
  const filename = 'directory.sqlite';
  if (!existsSync(join(home, filename)) && readdirSync(home).length) throw protectedSpace();
  const db = openPrivateDb(home, filename);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE');
    const configured = process.env.AI_OCEAN_BROWSER_PROFILE_ID;
    if (configured !== undefined && !validText(configured, 180)) throw profileMismatch();
    const profile = join(home, 'chromium');
    const marker = join(profile, '.ai-ocean-profile');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='profile'").get()) {
      if (readdirSync(home).some(file => file !== filename && file !== filename + '-journal')) throw protectedSpace();
      privateDirectory(profile, {create:true});
      const binding = randomUUID();
      writeFileSync(marker, binding, {mode:0o600, flag:'wx', flush:true});
      db.exec('CREATE TABLE profile (id TEXT NOT NULL, offline INTEGER NOT NULL, binding TEXT NOT NULL);' +
        'CREATE TABLE spaces (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL)');
      db.prepare('INSERT INTO profile VALUES (?,?,?)').run(configured ?? randomUUID(), Number(offline), binding);
      db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('spaces',?)").run(randomInt(2 ** 44, 2 ** 47));
    }
    const rows = db.prepare('SELECT * FROM profile').all();
    const profileId = rows[0]?.id;
    if (rows.length !== 1 || !validText(profileId, 180) || rows[0].offline !== Number(offline) ||
        (configured !== undefined && configured !== profileId) || !privateDirectory(profile)) throw profileMismatch();
    const stat = lstatSync(marker, {throwIfNoEntry:false});
    if (!stat || !isPrivateFile(marker, stat) || stat.size !== 36 || readFileSync(marker, 'utf8') !== rows[0].binding) throw profileMismatch();
    db.exec('COMMIT');
    return {db, profile, profileId};
  } catch (error) { db.close(); throw error; }
}

export function createDirectory({db, profileId}, context, timeout) {
  const spaces = new Map();
  const knownPages = new Set(context.pages());
  if (knownPages.size !== 1 || [...knownPages][0].url() !== 'about:blank') throw protectedSpace();
  // The initial login tab and its authentication popups never enter a space.
  function personal(page) {
    knownPages.add(page);
    page.once('close', () => knownPages.delete(page));
    page.on('popup', personal);
  }
  if (process.env.AI_OCEAN_STANDALONE === '1') personal([...knownPages][0]);
  for (const {id, name} of db.prepare('SELECT * FROM spaces').all()) {
    if (!Number.isSafeInteger(id) || id <= 0 || !validText(name, 512)) throw protectedSpace();
    spaces.set(id, {id, name, locked:true, tabs:[]});
  }
  const unknownPage = () => !opening && context.pages().some(page => !knownPages.has(page));
  const entry = space => {
    const pinned = Boolean(space.locked || space.changing || unknownPage());
    return {id:space.id, name:space.name, profileId, createdBy:'agent', ownership:pinned ? 'unknown' : 'agent', pinned};
  };
  const describe = ({page, label, targetId}) => ({label, targetId, openedBy:'agent', url:page.url()});
  const tabs = space => space.tabs.map(describe);
  let opening = 0;
  const check = space => {
    if (!space || space.locked || space.tabs.some(tab => tab.page.isClosed())) throw protectedSpace();
    if (space.changing) throw busy();
    if (unknownPage()) throw protectedSpace();
    return space;
  };

  // There is no action queue. Never dispatch a stale operation after its worker
  // was killed. An ambiguous in-flight operation fences the whole workspace.
  async function bounded(space, signal, operation, interrupt) {
    signal.throwIfAborted();
    let timer, abort;
    const stopped = new Promise((_, reject) => {
      abort = () => {
        space.locked = true;
        interrupt?.();
        reject(problem('EGO_OPERATION_UNCERTAIN', '浏览器操作中断或超时，请核对原请求，禁止重发。'));
      };
      signal.addEventListener('abort', abort, {once:true});
      timer = setTimeout(abort, timeout);
    });
    try { return await Promise.race([operation(), stopped]); }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }

  async function add(space, signal) {
    if (space.tabs.length >= 2 || space.tabs.some(tab => tab.busy)) throw busy();
    space.changing = true;
    opening++;
    try {
      return await bounded(space, signal, async () => {
        const page = await context.newPage();
        knownPages.add(page);
        if (space.locked || page.url() !== 'about:blank' || page.isClosed()) throw protectedSpace();
        // Chromium's real target identity stays tied to this Page. The session
        // uses Playwright's private pipe, never a TCP debugging endpoint.
        const session = await context.newCDPSession(page);
        let targetId;
        try { ({targetInfo:{targetId}} = await session.send('Target.getTargetInfo')); }
        finally { await session.detach(); }
        if (!validText(targetId, 512) || page.isClosed() || space.locked) throw protectedSpace();
        const tab = {page, targetId, label:'p' + (space.tabs.length + 1)};
        page.on('close', () => { knownPages.delete(page); if (!space.retiring) space.locked = true; });
        page.on('crash', () => { space.locked = true; });
        page.on('popup', popup => {
          space.locked = true;
          knownPages.add(popup);
          popup.once('close', () => knownPages.delete(popup));
        });
        space.tabs.push(tab);
        return describe(tab);
      });
    } catch (error) { space.locked = true; throw error; }
    finally { opening--; space.changing = false; }
  }

  async function dispatch(request, signal) {
    signal.throwIfAborted();
    const {op, key, options, spaceId, label, targetId, method, args, targets} = request;
    if (op === 'list') return [...spaces.values()].map(entry);
    if (op === 'open') {
      if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(k => k !== 'profileId') || options.profileId !== profileId)) throw profileMismatch();
      let space;
      if (typeof key === 'number') space = check(spaces.get(key));
      else {
        if (!validText(key, 512) || unknownPage()) throw protectedSpace();
        if ([...spaces.values()].some(s => s.name === key)) throw problem('EGO_SPACE_NAME_CONFLICT', '工作区重名，请按原编号核实。');
        if (spaces.size >= 64) throw problem('EGO_CAPACITY', '专用浏览器已达到工作区上限。');
        const {lastInsertRowid:id} = db.prepare('INSERT INTO spaces(name) VALUES (?)').run(key);
        space = {id, name:key, tabs:[]};
        spaces.set(id, space);
        await add(space, signal);
      }
      check(space);
      return {entry:entry(space), tabs:tabs(space)};
    }
    const space = check(spaces.get(spaceId));
    if (op === 'tabs') return tabs(space);
    if (op === 'newPage') return add(space, signal);
    if (op === 'finish') {
      if (!Array.isArray(options?.keep) || options.keep.length || !Array.isArray(targets) ||
          targets.length !== space.tabs.length || space.tabs.some((t, i) => t.targetId !== targets[i])) throw protectedSpace();
      if (space.tabs.some(tab => tab.busy)) throw busy();
      space.changing = space.retiring = true;
      try {
        await bounded(space, signal, () => Promise.all(space.tabs.map(tab => tab.page.close())));
        if (space.locked || space.tabs.some(tab => !tab.page.isClosed())) throw protectedSpace();
        db.prepare('DELETE FROM spaces WHERE id=?').run(space.id);
        spaces.delete(space.id);
      } catch (error) { space.locked = true; throw error; }
      return;
    }
    if (op !== 'page') throw problem('EGO_UNSUPPORTED', '未知的专用浏览器操作。');
    const tab = space.tabs.find(tab => tab.label === label && tab.targetId === targetId);
    if (!tab) throw protectedSpace();
    if (method === 'url') return tab.page.url();
    if (tab.busy) throw busy();
    tab.busy = true;
    try {
      const value = await bounded(space, signal, () => operate(tab.page, method, args),
        () => tab.page.close().catch(() => {}));
      check(space);
      return value;
    } catch (error) {
      // Playwright can time out before our hard deadline. A submitted action
      // or navigation may already have taken effect. Never replay it.
      if (error.name === 'TimeoutError' && !['waitForFunction','waitForTimeout','title'].includes(method)) {
        space.locked = true;
        throw problem('EGO_OPERATION_UNCERTAIN', '页面操作超时，原工作区已锁定，请核实原请求。');
      }
      throw error;
    } finally { tab.busy = false; }
  }

  // On a normal desktop shutdown, retire only idle, positively identified
  // tabs using the same checks as explicit finish. A crash or uncertain
  // operation leaves its original reservation protected across restarts.
  dispatch.retireIdle = async () => {
    if (opening || unknownPage()) return;
    await Promise.all([...spaces.values()].map(async space => {
      if (space.locked || space.changing || space.tabs.some(tab => tab.busy)) return;
      try {
        await dispatch({op:'finish',spaceId:space.id,options:{keep:[]},
          targets:space.tabs.map(tab => tab.targetId)},new AbortController().signal);
      } catch { space.locked = true; }
    }));
  };
  return dispatch;
}
