import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createFavoriteCatalog, createMediaStore, readImageUpload } from './qq-media-replies.mjs';

test('sticker and generated image limits are independent by group and type',()=>{
  const db=new DatabaseSync(':memory:');let now=10000;
  const m=createMediaStore(db,{clock:()=>now});
  const group=(n,exempt=false,groupId='12345')=>({ref:'group_'+groupId+'_'+n,groupId,exempt});
  for(let i=0;i<3;i++) assert.equal(m.reserve('sticker',group(i),''+i,'asset','sticker-'+i),'reserved');
  assert.equal(m.reserve('sticker',group(3),'3','asset','sticker-3'),'rate_limited');
  assert.equal(m.reserve('generated',group(0),'upload','upload','generated-0'),'reserved');
  assert.equal(m.reserve('generated',group(4),'other','other','generated-1'),'rate_limited');
  assert.equal(m.reserve('sticker',group(0,false,'12346'),'other-0','asset','other-sticker-0'),'reserved');
  assert.equal(m.reserve('generated',group(0,false,'12346'),'other-upload','other-upload','other-generated-0'),'reserved');
  assert.equal(m.reserve('generated',group(1,false,'12346'),'other-upload1','other-upload1','other-generated-1'),'rate_limited');
  assert.equal(m.reserve('sticker',group(5,true),'5','asset','admin-sticker'),'reserved');
  assert.equal(m.reserve('generated',group(5,true),'upload5','upload5','admin-image'),'reserved');
  m.finish('sticker-0','onebot_accepted');
  assert.equal(m.prior('sticker','0','asset','sticker-0'),'onebot_accepted');
  assert.equal(m.reserve('sticker',group(0),'0','different','another-sticker-key'),'already_attempted');
  now+=60000;
  assert.equal(m.reserve('sticker',group(3),'3','asset','sticker-3'),'reserved');
  assert.equal(m.reserve('generated',group(4),'other','other','generated-1'),'reserved');
});

test('upload has a scoped one-time credential, validates bytes, and retains target until expiry',async()=>{
  let now=1700000000000; const signingKey='c'.repeat(64);
  const db=new DatabaseSync(':memory:');const m=createMediaStore(db,{clock:()=>now,signingKey});
  const target={ref:'group_1',groupId:'12345',exempt:false};
  const u=m.begin(target);const [stamp,mac]=u.token.split('.');
  assert.equal(mac,createHmac('sha256',signingKey).update('qq-image-upload:v1:'+u.id+':'+stamp).digest('hex'));
  assert.equal(m.checkUpload(u.id,u.token),true);
  assert.equal(m.checkUpload(m.begin(target).id,u.token),false);
  assert.equal(m.claimUpload(u.id),true);
  assert.equal(m.claimUpload(u.id),false);
  const body=Buffer.from('fixture');const hash=createHash('sha256').update(body).digest('hex');
  await assert.rejects(readImageUpload([body],body.length,hash.replace(/^./,hash[0]==='a'?'b':'a')));
  await assert.rejects(readImageUpload([body],body.length-1,hash));
  assert.deepEqual(await readImageUpload([body.subarray(0,1),body.subarray(1)],body.length,hash),body);
  assert.equal(m.completeUpload(u.id,body),true);
  assert.equal(m.checkUpload(u.id,u.token),false);
  assert.deepEqual(m.upload(u.id,true).target,target);
  assert.equal(Buffer.from(m.upload(u.id,true).image).toString(),'fixture');
  now=u.expires+1;m.cleanup();assert.equal(m.upload(u.id),null);
});

test('favorite catalog only returns safe opaque IDs and stays stable across query tokens',async()=>{
  let now=0,calls=0;
  const catalog=createFavoriteCatalog({clock:()=>now,listFaces:async()=>{calls++;return ['https://p.qpic.cn/a/0?t='+calls,'https://other.example/a','https://p.qpic.cn/a/0?ignored',{url:'https://p.qpic.cn/b/0',name:'笑'}];},validateUrl(value){const u=new URL(value);if(u.hostname!=='p.qpic.cn')throw new Error('unexpected host');return u;}});
  const r=await catalog.list(0,10);assert.equal(r.total,2);assert.equal(r.stickers[1].label,'笑');
  assert.deepEqual(Object.keys(r.stickers[0]),['sticker_id','label']);
  assert.ok((await catalog.get(r.stickers[0].sticker_id)).url.includes('t=1'));
  now=130000;assert.equal((await catalog.list(0,10)).stickers[0].sticker_id,r.stickers[0].sticker_id);
});
