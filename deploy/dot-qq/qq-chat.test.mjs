import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { GROUP_TOPIC, MEDIA_TOPIC, openChatStore, parseGroups, WINDOW_MS } from './qq-chat.mjs';

const OWNER='10001', BOT='10002', G1='20001', G2='20002', OUT='20009';
const text = (s) => ({type:'text',data:{text:s}});
const at = (qq) => ({type:'at',data:{qq}});
const img = {type:'image',data:{file:'abc.jpg',url:'https://gchat.qpic.cn/example'}};
const group = (id,who,g,msg) => ({post_type:'message',message_type:'group',self_id:BOT,user_id:who,group_id:g,message_id:id,message:msg,sender:{nickname:'成员'}});
const priv = (id,who,msg) => ({post_type:'message',message_type:'private',sub_type:'friend',self_id:BOT,user_id:who,message_id:id,message:msg});
function setup(overrides={}) {
  const db = new DatabaseSync(':memory:');let now=1_000_000;
  const chat=openChatStore(db,{owner:OWNER,bot:BOT,groups:parseGroups(G1+','+G2),clock:()=>now,roll:()=>0,...overrides});
  return {db,chat,keep:(event)=>chat.keep(event,()=>true),advance:(ms)=>{now+=ms;}};
}

test('real @ wins; probability applies to ordinary messages and groups require opt-in',()=>{
  let draw=10_000;
  const {db,chat,keep}=setup({roll:()=>draw});
  keep(group(1,'10003',G1,[text('@机器人 只是文本')]));
  keep(group(2,'10003',G1,[at('all'),text('各位好')]));
  keep(group(3,'10003',OUT,[at(BOT),text('群外')]));
  keep(group(4,BOT,G1,[at(BOT),text('自己')]));
  assert.equal(chat.next(GROUP_TOPIC),undefined);
  keep(group(5,'10003',G1,[at(BOT),img]));
  assert.equal(chat.get('group_'+G1+'_5').trigger,'mention');
  assert.equal(chat.get('group_'+G1+'_5').images.length,1);
  draw=9999;
  keep(group(6,'10003',G1,[text('边界内')]));
  assert.equal(chat.get('group_'+G1+'_6').trigger,'sample');
  assert.deepEqual(db.prepare('SELECT msg_id FROM group_context ORDER BY msg_id').all().map(x=>x.msg_id),['1','2','5','6']);
  assert.throws(()=>parseGroups('not-a-qq-group'));
});

test('mentions and sampled text share a quota within each group, not across groups',()=>{
  const {chat,keep,advance}=setup();
  keep(group(1,'10003',G1,[text('sample')]));
  assert.equal(chat.reserve('group_'+G1+'_1','sample-key','回复一').status,'reserved');
  advance(1000);
  keep(group(2,'10004',G1,[at(BOT),text('mention')]));
  keep(group(3,'10005',G1,[at(BOT),text('waiting')]));
  assert.equal(chat.reserve('group_'+G1+'_2','mention-key','回复二').status,'reserved');
  keep(group(7,'10003',G1,[at(BOT),text('文字限额已满仍可处理图片回复')]));
  assert.equal(chat.get('group_'+G1+'_7').trigger,'mention');
  assert.equal(chat.reserve('group_'+G1+'_3','second-mention-key','还在上一分钟').status,'rate_limited');
  for(const id of [10,11,12])keep(group(id,'10003',G2,[at(BOT),text('另一个群')]));
  assert.equal(chat.reserve('group_'+G2+'_10','other-group-10','另一个群有名额').status,'reserved');
  assert.equal(chat.reserve('group_'+G2+'_11','other-group-11','还有一条').status,'reserved');
  assert.equal(chat.reserve('group_'+G2+'_12','other-group-12','超过群额度').status,'rate_limited');
  for (const id of [4,5,6]) {
    keep(group(id,OWNER,G1,[at(BOT),text('管理员')]));
    assert.equal(chat.reserve('group_'+G1+'_'+id,'admin-key-'+id,'不限额').status,'reserved');
  }
  assert.equal(chat.reserve('group_'+G1+'_1','sample-key','回复一').status,'unknown');
  assert.equal(chat.reserve('group_'+G1+'_1','other-key','换一个键').status,'already_attempted');
  assert.equal(chat.reserve('group_'+G2+'_2','sample-key','更改收件人').status,'key_conflict');
  advance(WINDOW_MS-1000);
  assert.equal(chat.reserve('group_'+G1+'_3','second-mention-key','滑动窗口已释放一个额度').status,'reserved');
  assert.equal(chat.reserve('group_'+G2+'_12','other-group-12','另一个群窗口还没到').status,'rate_limited');
});

test('a busy group does not consume another group’s event admission budget',()=>{
  const {chat,keep}=setup();
  for(let i=1;i<=9;i++)keep(group(i,'10003',G1,[at(BOT),text('测试')]));
  assert.ok(chat.get('group_'+G1+'_8'));
  assert.equal(chat.get('group_'+G1+'_9'),null);
  keep(group(10,'10003',G2,[at(BOT),text('另一个群')]));
  assert.ok(chat.get('group_'+G2+'_10'));
});

test('context stays inside one group and prioritizes the quoted message and relevant words',()=>{
  const {chat,keep,advance}=setup({roll:()=>10000});
  keep(group(1,'10003',G1,[text('火星任务明天开始')]));
  keep(group(2,'10003',G2,[text('火星任务不在本群可见范围')]));
  keep(priv(3,OWNER,[text('私聊不能进群上下文'),img]));
  for(let i=4;i<18;i++){advance(1000);keep(group(i,'10004',G1,[text('无关消息 '+i)]));}
  advance(1000);
  keep(group(18,'10003',G1,[at(BOT),{type:'reply',data:{id:'1'}},text('火星任务怎么安排')]));
  const history=chat.context(chat.get('group_'+G1+'_18'),3);
  assert.ok(history.some(x=>x.text==='火星任务明天开始'));
  assert.ok(history.every(x=>!x.text.includes('不在本群')&&!x.text.includes('私聊')));
});

test('private images are owner-only, time bounded and never delivered as public links',()=>{
  const {chat,keep,advance}=setup();
  keep(priv(1,'10005',[img]));
  keep(priv(2,OWNER,[img, text('识图')]));
  const v=chat.next(MEDIA_TOPIC);
  assert.equal(v.id,'media_2');
  assert.equal(v.text,'识图');
  assert.equal(chat.get('media_1'),null);
  advance(300_001);
  chat.cleanup();
  assert.equal(chat.get('media_2'),null);
});

test('group invites are taken only from the administrator for a configured group, once',()=>{
  const {chat}=setup();
  const invite={post_type:'request',request_type:'group',sub_type:'invite',self_id:BOT,user_id:OWNER,group_id:G1,flag:'test-flag-1'};
  assert.equal(chat.takeInvite({...invite,user_id:'10003'}),null);
  assert.equal(chat.takeInvite({...invite,group_id:OUT}),null);
  assert.equal(chat.takeInvite({...invite,sub_type:'add'}),null);
  assert.equal(chat.takeInvite(invite),'test-flag-1');
  assert.equal(chat.takeInvite(invite),null);
});
