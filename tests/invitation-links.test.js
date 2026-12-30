import test from 'node:test';
import assert from 'node:assert/strict';
import { integration } from '../src/base.js';

const target='https://st.music.163.com/listen-together/share/?songId=11&roomId=room-a&inviterId=7';

test('网易云短链按受限跳转解析，解析请求不带账号Cookie', async t => {
 const prior=globalThis.fetch; t.after(()=>{globalThis.fetch=prior;}); const calls=[];
 globalThis.fetch=async(url,options)=>{calls.push({url,options}); return {status:302,headers:new Headers({Location:target}),text:async()=>''};};
 assert.equal(await integration.resolveInvitation('https://163cn.tv/abc123'),target);
 assert.equal(calls.length,1);
 assert.equal(calls[0].options.redirect,'manual');
 assert.equal(Object.keys(calls[0].options.headers).some(k=>k.toLowerCase()==='cookie'),false);
});

test('短链不跟随站外、明文HTTP、凭据URL或非一起听落地地址', async t => {
 const prior=globalThis.fetch; t.after(()=>{globalThis.fetch=prior;});
 for(const location of ['https://evil.example/collect','http://st.music.163.com/listen-together/share/?roomId=x&inviterId=7','https://user@st.music.163.com/listen-together/share/?roomId=x&inviterId=7','https://music.163.com/api/arbitrary']) {
  let calls=0; globalThis.fetch=async()=>{calls++; return {status:302,headers:new Headers({Location:location}),text:async()=>''};};
  await assert.rejects(integration.resolveInvitation('https://163cn.tv/abc123'),/官方|一起听|邀请/);
  assert.equal(calls,1);
 }
});

test('短链解析有跳转次数上限，普通浏览不会隐式解析', async t => {
 const prior=globalThis.fetch; t.after(()=>{globalThis.fetch=prior;}); let calls=0;
 globalThis.fetch=async()=>{calls++;return {status:302,headers:new Headers({Location:'https://163cn.tv/loop'}),text:async()=>''};};
 await assert.rejects(integration.resolveInvitation('https://163cn.tv/abc123'),/跳转|解析|邀请/);
 assert.ok(calls<=5);
});
