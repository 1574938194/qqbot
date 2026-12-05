import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const IMAGE_UPLOAD_PREFIX = '/qq-image-upload/';
export const MAX_IMAGE_UPLOAD = 8 * 1024 * 1024;
const UPLOAD_TTL = 10 * 60_000;
const SEND_TTL = 24 * 60 * 60_000;
const WINDOW = 60_000;
const sha = value => createHash('sha256').update(value).digest('hex');

export function createMediaStore(db,{clock=Date.now,generationLimit=1,stickerLimit=3,signingKey=randomBytes(32).toString('hex')}={}) {
  const quotas = { sticker:stickerLimit, generated:generationLimit };
  if(Object.values(quotas).some(x=>!Number.isInteger(x)||x<1||x>30)) throw new Error('Invalid image send quota');
  db.exec('CREATE TABLE IF NOT EXISTS media_send(kind TEXT NOT NULL,target TEXT NOT NULL,key TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,ts INTEGER NOT NULL,exempt INTEGER NOT NULL,status TEXT NOT NULL,PRIMARY KEY(kind,target));' +
    'CREATE INDEX IF NOT EXISTS media_send_limit ON media_send(kind,exempt,ts);' +
    'CREATE TABLE IF NOT EXISTS qq_upload(id TEXT PRIMARY KEY,credential TEXT NOT NULL,target TEXT NOT NULL,expires INTEGER NOT NULL,status TEXT NOT NULL,image BLOB);');
  db.exec("UPDATE qq_upload SET status='failed' WHERE status='uploading'");
  const findUpload=db.prepare('SELECT * FROM qq_upload WHERE id=?');
  const findUploadState=db.prepare('SELECT target,expires,status FROM qq_upload WHERE id=?');
  const findSend=db.prepare('SELECT digest,status FROM media_send WHERE key=?');
  const findTarget=db.prepare('SELECT 1 FROM media_send WHERE kind=? AND target=?');
  const count=db.prepare('SELECT count(*) AS n FROM media_send WHERE kind=? AND exempt=0 AND ts>? AND target GLOB ?');
  const insert=db.prepare("INSERT INTO media_send VALUES (?,?,?,?,?,?,'unknown')");
  const getHash=(kind,anchor,asset)=>sha(JSON.stringify([kind,anchor,asset]));

  return {
    begin(target) {
      const live=db.prepare("SELECT count(*) AS n FROM qq_upload WHERE expires>? AND status IN ('pending','uploading','ready')").get(clock());
      if(live.n>=12) return {status:'upload_capacity'};
      const id=randomBytes(16).toString('hex'), expires=clock()+UPLOAD_TTL;
      const stamp=String(Math.floor(expires/1000)).padStart(10,'0');
      const mac=createHmac('sha256',signingKey).update('qq-image-upload:v1:'+id+':'+stamp).digest('hex');
      const token=stamp+'.'+mac;
      db.prepare("INSERT INTO qq_upload VALUES(?,?,?,?,'pending',NULL)").run(id,sha(token),JSON.stringify(target),expires);
      return {status:'upload_ready',id,token,expires};
    },
    checkUpload(id,token) {
      if(typeof token!=='string'||!/^[0-9]{10}[.][a-f0-9]{64}$/.test(token)) return false;
      const row=findUploadState.get(id);
      if(!row||row.expires<=clock()||row.status!=='pending') return false;
      const record=db.prepare('SELECT credential FROM qq_upload WHERE id=?').get(id);
      return timingSafeEqual(Buffer.from(record.credential,'hex'),Buffer.from(sha(token),'hex'));
    },
    claimUpload(id) {return db.prepare("UPDATE qq_upload SET status='uploading' WHERE id=? AND status='pending' AND expires>?").run(id,clock()).changes===1;},
    completeUpload(id,image) {
      const saved=db.prepare("UPDATE qq_upload SET status=?,image=? WHERE id=? AND status='uploading' AND expires>?").run(image?'ready':'failed',image??null,id,clock());
      return Boolean(saved.changes);
    },
    upload(id,withImage=false) {
      const row=(withImage?findUpload:findUploadState).get(id);
      return row&&row.expires>clock()?{status:row.status,target:JSON.parse(row.target),image:row.image}:null;
    },
    prior(kind,anchor,asset,key) {
      const saved=findSend.get(key);
      return saved?(saved.digest===getHash(kind,anchor,asset)?saved.status:'key_conflict'):null;
    },
    reserve(kind,target,anchor,asset,key) {
      if(!Object.hasOwn(quotas,kind)) throw new Error('Unknown media category');
      const digest=getHash(kind,anchor,asset); const now=clock();
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved=findSend.get(key);
        if(saved) return saved.digest===digest?saved.status:'key_conflict';
        if(findTarget.get(kind,target.ref)) return 'already_attempted';
        if(!target.exempt&&count.get(kind,now-WINDOW,'group_'+target.groupId+'_*').n>=quotas[kind]) return 'rate_limited';
        insert.run(kind,target.ref,key,digest,now,Number(target.exempt));
        return 'reserved';
      } finally {db.exec('COMMIT');}
    },
    finish(key,status,uploadId) {
      db.prepare('UPDATE media_send SET status=? WHERE key=?').run(status,key);
      if(uploadId) db.prepare("UPDATE qq_upload SET status='consumed',image=NULL WHERE id=?").run(uploadId);
    },
    cleanup() {
      const now=clock();
      db.prepare('DELETE FROM media_send WHERE ts<=?').run(now-SEND_TTL);
      db.prepare('DELETE FROM qq_upload WHERE expires<=?').run(now);
    },
  };
}

export async function readImageUpload(chunks,length,expected) {
  if(!Number.isSafeInteger(length)||length<1||length>MAX_IMAGE_UPLOAD||!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid upload metadata');
  const content=[];let size=0;const digest=createHash('sha256');
  for await(const chunk of chunks) {
    size+=chunk.length;
    if(size>length) throw new Error('Unexpected image size');
    digest.update(chunk);content.push(chunk);
  }
  if(size!==length||digest.digest('hex')!==expected) throw new Error('Image checksum or length mismatch');
  return Buffer.concat(content);
}

export function createFavoriteCatalog({listFaces,validateUrl,clock=Date.now}={}) {
  let cached=null;let until=0;let loading=null;
  async function refresh() {
    if(cached&&clock()<until) return cached;
    if(!loading) loading=(async()=>{
      const list=await listFaces();
      if(!Array.isArray(list)) throw new Error('Favorite sticker catalog unavailable');
      const catalog=[];const seen=new Set();
      for(const item of list.slice(0,100)) {
        const source=typeof item==='string'?item:item?.url??item?.imageUrl;
        let url;try{url=validateUrl(source);}catch{continue;}
        const id=sha(url.hostname+url.pathname).slice(0,24);
        if(seen.has(id)) continue;
        seen.add(id);
        const label=typeof item?.name==='string'?item.name.trim().slice(0,60):'';
        catalog.push({id,url:url.href,label});
      }
      cached=catalog;until=clock()+120_000;
      return catalog;
    })().finally(()=>{loading=null;});
    return loading;
  }
  return {
    async list(offset,limit) {const all=await refresh();return {total:all.length,stickers:all.slice(offset,offset+limit).map(({id,label},i)=>({sticker_id:id,label:label||'收藏表情 '+(offset+i+1)}))};},
    async get(id) {return (await refresh()).find(item=>item.id===id);},
  };
}
