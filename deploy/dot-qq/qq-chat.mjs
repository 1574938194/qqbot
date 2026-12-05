import { createHash, randomInt } from 'node:crypto';

export const GROUP_TOPIC = 'qq.group_message';
export const MEDIA_TOPIC = 'qq.owner_media';
export const WINDOW_MS = 60_000;
const HISTORY_MS = 30 * 60_000;
const EVENT_MS = 5 * 60_000;
const REPLY_MS = 24 * 60 * 60_000;
const QQ_ID = /^[1-9][0-9]{4,14}$/;

export function parseGroups(value = '') {
  const ids = value.split(',').map(x => x.trim()).filter(Boolean);
  if (ids.some(x => !QQ_ID.test(x)) || ids.length > 30) throw new Error('Invalid QQ group allowlist');
  return new Set(ids);
}

function plain(value, cap) {
  if (typeof value !== 'string') return '';
  let result = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code !== 127 && (code >= 32 || code === 9 || code === 10)) result += ch;
    if (result.length >= cap) break;
  }
  return result.slice(0, cap);
}

function parts(message, bot) {
  const texts = []; const images = []; let mentioned = false; let quote = null;
  for (const seg of message.slice(0, 64)) {
    if (seg?.type === 'text') texts.push(plain(seg.data?.text, 4000));
    if (seg?.type === 'at' && String(seg.data?.qq) === bot) mentioned = true;
    if (seg?.type === 'reply' && /^-?[0-9]{1,16}$/.test(String(seg.data?.id))) quote = String(seg.data.id);
    if (seg?.type === 'image' && images.length < 3) {
      const file = typeof seg.data?.file === 'string' && /^[a-zA-Z0-9_.-]{1,196}$/.test(seg.data.file) ? seg.data.file : '';
      const url = typeof seg.data?.url === 'string' && seg.data.url.length <= 2048 ? seg.data.url : '';
      if (file || url) images.push({file,url});
    }
  }
  return { text: texts.join('').trim().slice(0, 4000), images, mentioned, quote };
}

function keywords(text) {
  const out = new Set();
  for (const term of text.toLowerCase().match(/[a-z0-9]{2,}|\p{Script=Han}+/gu) ?? []) {
    if (/^[a-z0-9]/.test(term)) {out.add(term); continue;}
    const stream = Array.from(term);
    for (let i = 0; i + 1 < stream.length && out.size < 80; i++) out.add(stream[i] + stream[i+1]);
  }
  return out;
}

export function openChatStore(db, {owner, bot, groups = new Set(), chance = 10000, randomMode = 'all', clock = Date.now, roll = () => randomInt(1_000_000)} = {}) {
  if (!Number.isInteger(chance) || chance < 0 || chance > 1_000_000 || !['all','images'].includes(randomMode)) throw new Error('Invalid sampling settings');
  db.exec(
    'CREATE TABLE IF NOT EXISTS group_context(group_id TEXT NOT NULL,msg_id TEXT NOT NULL,sender TEXT NOT NULL,label TEXT NOT NULL,text TEXT NOT NULL,has_image INTEGER NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(group_id,msg_id));' +
    'CREATE INDEX IF NOT EXISTS group_context_recent ON group_context(group_id,ts);' +
    'CREATE TABLE IF NOT EXISTS chat_event(id TEXT PRIMARY KEY,topic TEXT NOT NULL,group_id TEXT,msg_id TEXT NOT NULL,sender TEXT NOT NULL,text TEXT NOT NULL,images TEXT NOT NULL,trigger TEXT NOT NULL,quote TEXT,ts INTEGER NOT NULL,delivery TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS chat_event_pending ON chat_event(topic,delivery,ts);' +
    'CREATE TABLE IF NOT EXISTS group_send(event_id TEXT PRIMARY KEY,key TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,ts INTEGER NOT NULL,exempt INTEGER NOT NULL,status TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS group_send_limit ON group_send(exempt,ts);' +
    'CREATE TABLE IF NOT EXISTS chat_subscription(topic TEXT PRIMARY KEY,data TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS group_invite_attempt(flag_hash TEXT PRIMARY KEY,ts INTEGER NOT NULL);'
  );
  const count = db.prepare('SELECT count(*) AS n FROM group_send WHERE exempt=0 AND ts>? AND event_id GLOB ?');
  const findEvent = db.prepare('SELECT * FROM chat_event WHERE id=?');
  const prior = db.prepare('SELECT * FROM group_send WHERE key=?');
  const priorEvent = db.prepare('SELECT * FROM group_send WHERE event_id=?');
  const eventAdd = db.prepare("INSERT OR IGNORE INTO chat_event VALUES (?,?,?,?,?,?,?,?,?,?,'pending')");
  const contextAdd = db.prepare('INSERT OR IGNORE INTO group_context VALUES (?,?,?,?,?,?,?)');
  const trimGroup = db.prepare('DELETE FROM group_context WHERE group_id=? AND rowid NOT IN (SELECT rowid FROM group_context WHERE group_id=? ORDER BY ts DESC,rowid DESC LIMIT 80)');
  const groupBusy = db.prepare("SELECT count(*) AS n FROM chat_event WHERE group_id=? AND sender!=? AND ts>? AND delivery IN ('pending','sending')");
  const getSubscription = db.prepare('SELECT data FROM chat_subscription WHERE topic=?');
  function isActive(row) { return row && row.ts>clock()-EVENT_MS && (row.group_id===null ? row.sender===owner : groups.has(row.group_id)); }

  return {
    takeInvite(value) {
      if (value?.post_type!=='request' || value.request_type!=='group' || value.sub_type!=='invite' ||
          String(value.self_id)!==bot || String(value.user_id)!==owner || !groups.has(String(value.group_id)) ||
          typeof value.flag!=='string' || value.flag.length<1 || value.flag.length>512 ||
          [...value.flag].some(ch=>ch.charCodeAt(0)<32 || ch.charCodeAt(0)>126)) return null;
      const hash=createHash('sha256').update(value.flag).digest('hex');
      const saved=db.prepare('INSERT OR IGNORE INTO group_invite_attempt VALUES (?,?)').run(hash,clock());
      return saved.changes ? value.flag : null;
    },
    keep(value, activeTopic) {
      if (value?.post_type !== 'message' || String(value.self_id) !== bot || !Array.isArray(value.message) || !Number.isSafeInteger(value.message_id)) return;
      const sender = String(value.user_id); if (!QQ_ID.test(sender) || sender === bot) return;
      const msg = String(value.message_id);
      const group = value.message_type === 'group' ? String(value.group_id) : null;
      if (group === null ? value.message_type !== 'private' || value.sub_type !== 'friend' || sender !== owner : !groups.has(group)) return;
      const item = parts(value.message, bot);
      const time = clock();
      if (group === null) {
        if (item.images.length && activeTopic(MEDIA_TOPIC)) eventAdd.run('media_'+msg,MEDIA_TOPIC,null,msg,sender,item.text,JSON.stringify(item.images),'private',null,time);
        return;
      }
      if (!item.text && !item.images.length && !item.mentioned) return;
      const label = plain(value.sender?.card || value.sender?.nickname, 50).trim() || sender;
      const insert = contextAdd.run(group,msg,sender,label,item.text.slice(0,1200),Number(Boolean(item.images.length)),time);
      if (!insert.changes) return;
      trimGroup.run(group,group);
      if (!activeTopic(GROUP_TOPIC)) return;
      if (!item.mentioned && ((randomMode === 'images' && !item.images.length) || roll() >= chance)) return;
      if (sender !== owner && groupBusy.get(group,owner,time-WINDOW_MS).n >= 8) return;
      eventAdd.run('group_'+group+'_'+msg,GROUP_TOPIC,group,msg,sender,item.text,JSON.stringify(item.images),item.mentioned?'mention':'sample',item.quote,time);
    },
    get(id) { const row=findEvent.get(id); return isActive(row) ? {...row, images:JSON.parse(row.images)} : null; },
    context(row, limit=10) {
      if (!isActive(row) || row.group_id===null) return [];
      const candidates=db.prepare('SELECT msg_id,sender,label,text,has_image,ts,rowid FROM group_context WHERE group_id=? AND ts>=? AND ts<=? ORDER BY ts DESC,rowid DESC LIMIT 80').all(row.group_id,row.ts-HISTORY_MS,row.ts);
      const terms=keywords(row.text);
      return candidates.filter(x=>x.msg_id!==row.msg_id).map((x,index)=>({x,score:(x.msg_id===row.quote?200:0)+[...keywords(x.text)].filter(s=>terms.has(s)).length*7+(x.sender===row.sender?2:0)+(10-Math.min(10,index))})).sort((a,b)=>b.score-a.score || b.x.rowid-a.x.rowid).slice(0,limit).map(v=>v.x).sort((a,b)=>a.ts-b.ts || a.rowid-b.rowid).map(({msg_id,label,text,has_image,ts})=>({message_id:msg_id,speaker:label,text,has_image:Boolean(has_image),timestamp:ts}));
    },
    reserve(id,key,text) {
      const digest=createHash('sha256').update(JSON.stringify([id,text])).digest('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved=prior.get(key);
        if (saved) return {status:saved.digest===digest?saved.status:'key_conflict'};
        if (priorEvent.get(id)) return {status:'already_attempted'};
        const row=findEvent.get(id);
        if (!isActive(row) || row.group_id===null) return {status:'invalid_or_expired_event'};
        const now=clock();const exempt=row.sender===owner;
        if (!exempt && count.get(now-WINDOW_MS,'group_'+row.group_id+'_*').n>=2) return {status:'rate_limited'};
        db.prepare("INSERT INTO group_send VALUES (?,?,?,?,?,'unknown')").run(id,key,digest,now,Number(exempt));
        return {status:'reserved',row};
      } finally { db.exec('COMMIT'); }
    },
    replyStatus(id,status,qqId,text) {
      db.prepare('UPDATE group_send SET status=? WHERE event_id=?').run(status,id);
      const row=findEvent.get(id);
      if (row?.group_id && status==='onebot_accepted' && Number.isSafeInteger(qqId)) contextAdd.run(row.group_id,String(qqId),bot,'机器人',text.slice(0,1200),0,clock());
    },
    sub(topic) { const row=getSubscription.get(topic); return row ? JSON.parse(row.data) : null; },
    setSub(topic,sub) { db.prepare('INSERT OR REPLACE INTO chat_subscription VALUES(?,?)').run(topic,JSON.stringify(sub)); },
    delSub(topic) { db.prepare('DELETE FROM chat_subscription WHERE topic=?').run(topic); },
    next(topic) {
      const rows=db.prepare("SELECT * FROM chat_event WHERE topic=? AND delivery='pending' AND ts>? ORDER BY (sender=?) DESC,(trigger='mention') DESC,ts,rowid LIMIT 16").all(topic,clock()-EVENT_MS,owner);
      return rows.find(isActive);
    },
    setDelivery(id,status) { db.prepare('UPDATE chat_event SET delivery=? WHERE id=?').run(status,id); },
    recover() { db.exec("UPDATE chat_event SET delivery='uncertain' WHERE delivery='sending'"); },
    cleanup() {
      const now=clock();
      db.prepare('DELETE FROM group_context WHERE ts<=?').run(now-HISTORY_MS);
      db.prepare('DELETE FROM chat_event WHERE ts<=?').run(now-EVENT_MS);
      db.prepare('DELETE FROM group_send WHERE ts<=?').run(now-REPLY_MS);
      db.prepare('DELETE FROM group_invite_attempt WHERE ts<=?').run(now-REPLY_MS);
    },
  };
}
