import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {openSharedSettings} from '../src/dashboard/shared-settings.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

function folder(t) {
  const path=mkdtempSync(join(tmpdir(),'dashboard-shared-settings-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

function preference(path,model,effort='') {
  const workspace=openDashboard(path);
  try { workspace.db.prepare('UPDATE settings SET model=?,reasoning_effort=? WHERE id=1').run(model,effort); }
  finally { workspace.close(); }
}

function registration(path,subject,{sharing=true,expired=false,renewable=false}={}) {
  createChatGPT({directory:path}).close();
  const db=new DatabaseSync(join(path,'chatgpt','session.sqlite'));
  try {
    const session={access:'fixture',expires:expired?1:Date.now()+60_000,scopes:sharing?[shareScope]:[],
      refresh:renewable?'fixture':null,refreshExpires:renewable?Date.now()+60_000:null};
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('fixture-client',subject,'local@example.invalid',JSON.stringify(session));
    db.exec("UPDATE local_host SET selected='fixture-client' WHERE id=1");
  } finally { db.close(); }
}

test('新安装使用私有共享目录，一次保存模型及推理强度，重复写入与重启保留同一结果',t=>{
  const root=folder(t);
  let settings=openSharedSettings(relative(process.cwd(),root));
  try {
    assert.equal(settings.credentialDirectory,join(root,'shared'));
    assert.deepEqual(settings.read(),{model:'',reasoningEffort:''});
    assert.equal(settings.save('model-one','high'),true);
    assert.equal(settings.save('model-one','high'),false);
  } finally { settings.close(); }
  assert.equal(statSync(join(root,'shared','settings.sqlite3')).mode & 0o777,0o600);
  settings=openSharedSettings(root);
  try { assert.deepEqual(settings.read(),{model:'model-one',reasoningEffort:'high'}); }
  finally { settings.close(); }
});

test('沿用唯一可续期公司连接及其模型，断开后重启不会重新选用其他旧凭证',t=>{
  const root=folder(t), orgbravo=join(root,'companies','orgbravo'), orgalpha=join(root,'companies','orgalpha');
  preference(root,'pre-split-model');registration(root,'former-operator');
  preference(orgbravo,'current-model','high');registration(orgbravo,'current-operator',{expired:true,renewable:true});
  preference(orgalpha,'different-model','low');
  let shared=openSharedSettings(root);
  try {
    assert.equal(shared.credentialDirectory,orgbravo);
    assert.deepEqual(shared.read(),{model:'current-model',reasoningEffort:'high'});
    shared.save('new-model','low');
  } finally { shared.close(); }
  assert.equal(existsSync(join(root,'shared','chatgpt','session.sqlite')),false);
  const db=new DatabaseSync(join(orgbravo,'chatgpt','session.sqlite'));
  try { db.exec('UPDATE registrations SET session=NULL'); } finally { db.close(); }
  registration(orgalpha,'alternate-operator');
  shared=openSharedSettings(root);
  try {
    assert.equal(shared.credentialDirectory,orgbravo);
    assert.deepEqual(shared.read(),{model:'new-model',reasoningEffort:'low'});
  } finally { shared.close(); }
});

test('两份不同身份不自动绑定，身份一致时沿用已授予分析权限的连接',t=>{
  for (const same of [true,false]) {
    const root=folder(t), orgalpha=join(root,'companies','orgalpha'), orgbravo=join(root,'companies','orgbravo');
    preference(orgalpha,'first-model','low');registration(orgalpha,'first-subject',{sharing:false});
    preference(orgbravo,same?'first-model':'other-model','low');registration(orgbravo,same?'first-subject':'other-subject');
    const shared=openSharedSettings(root);
    try {
      assert.equal(shared.credentialDirectory,same?orgbravo:join(root,'shared'));
      assert.deepEqual(shared.read(),same?{model:'first-model',reasoningEffort:'low'}:{model:'',reasoningEffort:''});
    } finally { shared.close(); }
  }
});

test('分公司版连接都不可用时保留唯一已存偏好，忽略更早安装中的订阅账户',t=>{
  const root=folder(t), orgbravo=join(root,'companies','orgbravo'), orgalpha=join(root,'companies','orgalpha');
  preference(root,'pre-split-model','low');registration(root,'former-operator');
  preference(orgbravo,'saved-model','high');registration(orgbravo,'expired-operator',{expired:true});
  // A process interrupted while first creating its credential database has no usable login.
  createChatGPT({directory:orgalpha}).close();
  const partial=new DatabaseSync(join(orgalpha,'chatgpt','session.sqlite'));
  try { partial.exec('DROP TABLE registrations'); } finally { partial.close(); }
  const shared=openSharedSettings(root);
  try {
    assert.equal(shared.credentialDirectory,join(root,'shared'));
    assert.deepEqual(shared.read(),{model:'saved-model',reasoningEffort:'high'});
  } finally { shared.close(); }
});

test('分公司前的旧版保留原注册与已有模型，读取旧库时保持原表结构',t=>{
  const root=folder(t);
  preference(root,'original-model');registration(root,'original-subject');
  const db=new DatabaseSync(join(root,'dashboard.sqlite3'));
  try { db.exec('ALTER TABLE settings DROP COLUMN reasoning_effort'); } finally { db.close(); }
  const shared=openSharedSettings(root);
  try {
    assert.equal(shared.credentialDirectory,root);
    assert.deepEqual(shared.read(),{model:'original-model',reasoningEffort:''});
  } finally { shared.close(); }
  const original=new DatabaseSync(join(root,'dashboard.sqlite3'),{readOnly:true});
  try { assert.equal(original.prepare("SELECT 1 FROM pragma_table_info('settings') WHERE name='reasoning_effort'").get(),undefined); }
  finally { original.close(); }
});

test('旧公司库新增连接交接标记，已有偏好随原记录保留',t=>{
  const root=folder(t), path=join(root,'companies','orgalpha');
  preference(path,'existing-model','medium');
  const old=new DatabaseSync(join(path,'dashboard.sqlite3'));
  try { old.exec('ALTER TABLE settings DROP COLUMN shared_connection'); } finally { old.close(); }
  const workspace=openDashboard(path,{company:'orgalpha'});
  try {
    const row=workspace.db.prepare('SELECT model,reasoning_effort,shared_connection FROM settings WHERE id=1').get();
    assert.deepEqual({...row},{model:'existing-model',reasoning_effort:'medium',shared_connection:0});
  } finally { workspace.close(); }
});

test('首次选择拒绝经符号链接读取工作区',t=>{
  const root=folder(t), other=folder(t);
  symlinkSync(other,join(root,'companies'),'dir');
  assert.throws(()=>openSharedSettings(root),/仅当前用户可访问/u);
  assert.equal(existsSync(join(other,'chatgpt')),false);
});
