import http from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createMcpHandler, McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import * as z from 'zod/v4';
import { parseCallback, postPinned, signedHeaders, validateSecret, verifyCallback } from './reference/webhook.mjs';
import { GROUP_TOPIC, MEDIA_TOPIC, openChatStore, parseGroups } from './qq-chat.mjs';
import { checkedImageUrl, getQqImageBytes, loadQqImage, normalizeQqImage } from './qq-images.mjs';
import { createFavoriteCatalog, createMediaStore, IMAGE_UPLOAD_PREFIX, MAX_IMAGE_UPLOAD, readImageUpload } from './qq-media-replies.mjs';

const e = process.env;
const port = Number(e.QQ_MCP_PORT || 4181);
const owner = e.QQ_OWNER_ID;
const bot = e.QQ_BOT_ID;
const email = e.BRIDGE_OWNER_EMAIL;
const host = e.BRIDGE_PUBLIC_HOST;
const audience = e.BRIDGE_ACCESS_AUDIENCE;
const state = e.BRIDGE_STATE_DIR;
const onebotToken = e.QQ_ONEBOT_TOKEN;
const issuer = e.BRIDGE_ACCESS_ISSUER ? new URL(e.BRIDGE_ACCESS_ISSUER) : null;
const workerKey = /^[a-f0-9]{64}$/.test(e.QQ_WORKER_SIGNING_KEY ?? '') ? new TextEncoder().encode(e.QQ_WORKER_SIGNING_KEY) : null;
const number = /^[1-9][0-9]{4,14}$/;
const qqConfigured = Boolean(number.test(owner ?? '') && number.test(bot ?? '') && owner !== bot && onebotToken);
const accessConfigured = Boolean(audience && issuer?.protocol === 'https:' && issuer.href === issuer.origin + '/');
const configured = Boolean(qqConfigured && email?.includes('@') && /^[a-z0-9.-]+$/.test(host ?? '') && (accessConfigured || workerKey));
const db = new DatabaseSync(join(state, 'qq-relay.sqlite3'));
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, text TEXT NOT NULL, arrived INTEGER NOT NULL, delivery TEXT NOT NULL DEFAULT 'pending'); CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, digest TEXT NOT NULL, status TEXT NOT NULL); CREATE TABLE IF NOT EXISTS subscription(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL);");
const groups = parseGroups(e.QQ_ALLOWED_GROUPS);
const chat = openChatStore(db,{owner,bot,groups,chance:Number(e.QQ_GROUP_SAMPLE_PPM ?? 10000),randomMode:e.QQ_GROUP_RANDOM_MODE ?? 'all'});
const media = createMediaStore(db,{generationLimit:Number(e.QQ_GROUP_GENERATED_IMAGE_LIMIT ?? 1),signingKey:e.QQ_WORKER_SIGNING_KEY});
const keys = configured && accessConfigured ? createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 5000 }) : null;
const topic = 'qq.owner_text';
function subscriptionId(url,name=topic) {
  try { return createHash('sha256').update(JSON.stringify([email, parseCallback(url).href, name])).digest('hex'); }
  catch { throw new ProtocolError(-32602, 'Invalid callback URL'); }
}
const conversation = 'qq-owner';
const def = { name: topic, description: 'New text in the configured owner QQ private chat.', delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { conversation_id: { const: conversation }, message_id: { type: 'string' }, text: { type: 'string' }, simulation: { const: false } }, required: ['conversation_id', 'message_id', 'text', 'simulation'], additionalProperties: false } };
const imageFields = { event_id:{type:'string'},message_id:{type:'string'},text:{type:'string'},image_count:{type:'integer'},simulation:{const:false} };
const eventDef = (name,description,properties,required) => ({name,description,delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},payloadSchema:{type:'object',properties,required,additionalProperties:false}});
const mediaDef = eventDef(MEDIA_TOPIC,'A private message with an image from the configured owner only. Read image bytes with get_qq_event_image.',{...imageFields,conversation_id:{const:conversation}},[...Object.keys(imageFields),'conversation_id']);
const groupFields = {...imageFields,group_id:{type:'string'},trigger:{enum:['mention','sample']},is_admin:{type:'boolean'}};
const groupDef = eventDef(GROUP_TOPIC,'A real mention or sampled message from an allowlisted QQ group.',groupFields,Object.keys(groupFields));
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const noArgs = z.object({}).strict();
const subInput = z.object({ name: z.enum([topic,MEDIA_TOPIC,GROUP_TOPIC]), arguments: noArgs, delivery: z.object({ mode: z.literal('webhook'), url: z.string().url(), secret: z.string().optional() }).strict(), ttlMs: z.number().int().positive().nullable().optional() }).passthrough();
const anyResult = z.object({}).passthrough();
const localHttp = new URL(e.QQ_ONEBOT_HTTP || 'http://127.0.0.1:3000/');
const localWs = new URL(e.QQ_ONEBOT_WS || 'ws://127.0.0.1:3001/');
if (localHttp.origin !== 'http://127.0.0.1:3000' || localWs.origin !== 'ws://127.0.0.1:3001' || localHttp.username || localWs.username) throw new Error('OneBot endpoints must use dedicated loopback ports');
let socket;
let mediaInFlight=0;

async function onebot(action, payload, timeout=8000) {
  const r = await fetch(new URL(action, localHttp), { method:'POST', redirect:'error',
    headers:{authorization:'Bearer '+onebotToken,'content-type':'application/json'},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error('OneBot request failed');
  return await r.json();
}

const favorites = createFavoriteCatalog({validateUrl:checkedImageUrl,listFaces:async()=>{
  const faces=await onebot('fetch_custom_face',{count:100});
  if (faces.retcode!==0) throw new Error('OneBot favorite sticker listing failed');
  return faces.data;
}});

function targetFromArgs(args) {
  if(args.event_id) {
    const row=chat.get(args.event_id);
    if(!row) return null;
    if(row.group_id) return {ref:row.id,groupId:row.group_id,exempt:row.sender===owner};
    return {ref:'private_'+row.msg_id,groupId:null,exempt:true};
  }
  if(args.message_id && db.prepare('SELECT 1 FROM inbox WHERE id=?').get(args.message_id)) return {ref:'private_'+args.message_id,groupId:null,exempt:true};
  return null;
}

async function availableBot() {
  if(socket?.readyState!==WebSocket.OPEN) return 'onebot_offline';
  try {const v=await onebot('get_login_info',{},4000);return v.retcode===0&&String(v.data?.user_id)===bot?null:'bot_identity_unverified';}
  catch{return 'bot_identity_unverified';}
}

async function sendImage(kind,target,anchor,asset,key,image,uploadId) {
  const state=media.reserve(kind,target,anchor,asset,key);
  if(state!=='reserved') return result({status:state});
  let status='unknown';
  try {
    const segments=[{type:'image',data:{file:'base64://'+Buffer.from(image).toString('base64')}}];
    const body=target.groupId?{group_id:Number(target.groupId),message:segments}:{user_id:Number(owner),message:segments};
    const sent=await onebot(target.groupId?'send_group_msg':'send_private_msg',body,10000);
    if(sent.retcode===0&&sent.status==='ok') status='onebot_accepted';
  } catch {}
  media.finish(key,status,uploadId);
  return result({status});
}

async function favoriteBytes(stickerId,mode) {
  const sticker=await favorites.get(stickerId);
  return sticker?await normalizeQqImage(await getQqImageBytes(sticker.url),mode):null;
}

async function receiveUpload(req,res,route) {
  const id=route.slice(IMAGE_UPLOAD_PREFIX.length);
  if(!configured||!workerKey||!/^[a-f0-9]{32}$/.test(id)) {res.writeHead(404).end();return;}
  if(req.method!=='PUT') {res.writeHead(405,{Allow:'PUT'}).end();return;}
  const auth=typeof req.headers.authorization==='string'?req.headers.authorization:'';
  if(!auth.startsWith('Bearer ')||!media.checkUpload(id,auth.slice(7))){res.writeHead(401).end();return;}
  const len=Number(req.headers['content-length']);const digest=req.headers['x-content-sha256'];
  if(!Number.isSafeInteger(len)||len<1||req.headers['content-type']!=='application/octet-stream'||typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)){res.writeHead(400).end();return;}
  if(len>MAX_IMAGE_UPLOAD){res.writeHead(413).end();return;}
  if(mediaInFlight>=1){res.writeHead(503,{'Retry-After':'2'}).end();return;}
  if(!media.claimUpload(id)){res.writeHead(409).end();return;}
  mediaInFlight++;
  res.setHeader('Content-Type','application/json');
  try {
    const img=await normalizeQqImage(await readImageUpload(req,len,digest));
    if(!media.completeUpload(id,img)){res.writeHead(410).end();return;}
    res.writeHead(201).end(JSON.stringify({status:'ready',upload_id:id}));
  } catch {media.completeUpload(id,null);res.writeHead(422).end(JSON.stringify({status:'bad_image_or_checksum'}));}
  finally {mediaInFlight--;}
}

async function groupReply(args) {
  if (!args.text.trim()) return result({status:'empty_message'});
  if (socket?.readyState !== WebSocket.OPEN) return result({status:'onebot_offline'});
  try {
    const login=await onebot('get_login_info',{},4000);
    if (login.retcode!==0 || String(login.data?.user_id)!==bot) return result({status:'bot_identity_unverified'});
  } catch {return result({status:'bot_identity_unverified'});}
  const {status,row}=chat.reserve(args.event_id,args.idempotency_key,args.text);
  if (status!=='reserved') return result({status});
  let outcome='unknown', qqId;
  try {
    const sent=await onebot('send_group_msg',{group_id:Number(row.group_id),message:[{type:'text',data:{text:args.text}}]});
    if (sent.retcode===0 && sent.status==='ok') {outcome='onebot_accepted';qqId=sent.data?.message_id;}
  } catch {}
  chat.replyStatus(row.id,outcome,qqId,args.text);
  return result({status:outcome});
}

async function reply(args) {
  if (!db.prepare('SELECT 1 FROM inbox WHERE id=?').get(args.message_id) && !chat.get('media_'+args.message_id)) return result({ status: 'unknown_message' });
  const digest = createHash('sha256').update(JSON.stringify([args.message_id, args.text])).digest('hex');
  const old = db.prepare('SELECT * FROM outbox WHERE id=?').get(args.idempotency_key);
  if (old) return result({ status: old.digest === digest ? old.status : 'key_conflict' });
  if (socket?.readyState !== WebSocket.OPEN) return result({ status: 'onebot_offline' });
  try {
    const r = await fetch(new URL('get_login_info', localHttp), { redirect: 'error', headers: { authorization: 'Bearer ' + onebotToken }, signal: AbortSignal.timeout(4000) });
    const v = r.ok && await r.json();
    if (!v || v.retcode !== 0 || String(v.data?.user_id) !== bot) return result({ status: 'bot_identity_unverified' });
  } catch { return result({ status: 'bot_identity_unverified' }); }
  const reserved = db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?)').run(args.idempotency_key, digest, 'unknown');
  if (!reserved.changes) {
    const prior = db.prepare('SELECT * FROM outbox WHERE id=?').get(args.idempotency_key);
    return result({ status: prior.digest === digest ? prior.status : 'key_conflict' });
  }
  let status = 'unknown';
  try {
    const r = await fetch(new URL('send_private_msg', localHttp), { method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + onebotToken, 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ user_id: Number(owner), message: [{ type: 'text', data: { text: args.text } }] }) });
    if (r.ok) {
      const v = await r.json();
      if (v.status === 'ok' && v.retcode === 0) status = 'onebot_accepted';
    }
  } catch {}
  db.prepare('UPDATE outbox SET status=? WHERE id=?').run(status, args.idempotency_key);
  return result({ status });
}

const getSub = () => {
  const row = db.prepare('SELECT data FROM subscription WHERE slot=1').get();
  return row && JSON.parse(row.data);
};
let subQueue = Promise.resolve();
function serialize(fn) {
  const p = subQueue.then(fn);
  subQueue = p.catch(() => {});
  return p;
}
const handler = createMcpHandler(() => {
  const m = new McpServer({ name: 'qq-mcp-relay', version: '0.3.1' });
  m.server.registerCapabilities({ events: {} });
  m.registerTool('list_recent_qq_messages', { description: 'Read recent incoming owner QQ private text.', inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(20) }).strict(), annotations: { readOnlyHint: true } }, ({limit}) => result({ messages: db.prepare('SELECT id AS message_id, text, arrived, delivery FROM inbox ORDER BY arrived DESC, rowid DESC LIMIT ?').all(limit) }));
  m.registerTool('send_qq_reply', { description: 'Reply in the owner QQ private conversation to an existing message ID. Reuse the same idempotency key when checking an uncertain send.', inputSchema: z.object({ message_id: z.string().max(80), text: z.string().min(1).max(3000), idempotency_key: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/) }).strict() }, reply);
  const eventId=z.string().regex(/^(media_-?[0-9]{1,16}|group_[0-9]{5,15}_-?[0-9]{1,16})$/);
  const assetId=z.string().regex(/^[a-f0-9]{24}$/);
  const uploadId=z.string().regex(/^[a-f0-9]{32}$/);
  const sendKey=z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/);
  const refFields={event_id:eventId.optional(),message_id:z.string().regex(/^-?[0-9]{1,16}$/).optional()};
  const oneRef=args=>Boolean(args.event_id)!==Boolean(args.message_id);
  m.registerTool('list_qq_stickers',{description:'List stickers from the bot account’s QQ favorites without exposing raw image URLs.',inputSchema:z.object({limit:z.number().int().min(1).max(30).default(15),offset:z.number().int().min(0).max(100).default(0)}).strict(),annotations:{readOnlyHint:true}},async({limit,offset})=>{
    try{return result(await favorites.list(offset,limit));}catch{return result({status:'favorite_stickers_unavailable'});}
  });
  m.registerTool('get_qq_sticker_preview',{description:'Return a static image preview of one sticker from the bot’s favorites.',inputSchema:z.object({sticker_id:assetId}).strict(),annotations:{readOnlyHint:true}},async args=>{
    if(mediaInFlight>=1) return result({status:'image_busy'});
    mediaInFlight++;
    try{const img=await favoriteBytes(args.sticker_id,'photo');return img?{content:[{type:'image',mimeType:'image/jpeg',data:img.toString('base64')}]}:result({status:'sticker_not_found'});}
    catch{return result({status:'sticker_unavailable'});}finally{mediaInFlight--;}
  });
  m.registerTool('send_qq_sticker',{description:'Send one favorite sticker to the existing QQ event or admin private message. Each group has its own rolling quota of three stickers per minute, independent of other reply types; admin-triggered replies are exempt.',inputSchema:z.object({...refFields,sticker_id:assetId,idempotency_key:sendKey}).strict().refine(oneRef)},async args=>{
    const anchor=args.event_id??args.message_id;
    const seen=media.prior('sticker',anchor,args.sticker_id,args.idempotency_key);
    if(seen) return result({status:seen});
    const target=targetFromArgs(args);if(!target) return result({status:'invalid_or_expired_event'});
    const offline=await availableBot();if(offline)return result({status:offline});
    if(mediaInFlight>=1)return result({status:'image_busy'});
    mediaInFlight++;
    try{const img=await favoriteBytes(args.sticker_id,'sticker');if(!img)return result({status:'sticker_not_found'});return await sendImage('sticker',target,anchor,args.sticker_id,args.idempotency_key,img);}
    catch{return result({status:'sticker_unavailable'});}finally{mediaInFlight--;}
  });
  m.registerTool('begin_qq_image_upload',{description:'Reserve a short-lived upload for one image generated outside the relay. Use the returned HTTPS URL with PUT, octet-stream, Bearer token and x-content-sha256. Takes one live group event or existing admin private message ID.',inputSchema:z.object(refFields).strict().refine(oneRef)},args=>{
    if(!workerKey) return result({status:'upload_not_configured'});
    const target=targetFromArgs(args);if(!target) return result({status:'invalid_or_expired_event'});
    const record=media.begin(target);if(record.status!=='upload_ready')return result({status:record.status});
    return result({status:record.status,upload_id:record.id,upload_url:'https://'+host+IMAGE_UPLOAD_PREFIX+record.id,upload_token:record.token,max_bytes:MAX_IMAGE_UPLOAD,expires_at:new Date(record.expires).toISOString()});
  });
  m.registerTool('get_qq_image_upload_status',{description:'Read the status of a generated image upload.',inputSchema:z.object({upload_id:uploadId}).strict(),annotations:{readOnlyHint:true}},args=>result({status:media.upload(args.upload_id)?.status??'upload_not_found_or_expired'}));
  m.registerTool('send_qq_generated_image',{description:'Send one uploaded generated image to the bound group or admin private target. Generated image quotas are independent per group and separate from text and stickers.',inputSchema:z.object({upload_id:uploadId,idempotency_key:sendKey}).strict()},async args=>{
    const seen=media.prior('generated',args.upload_id,args.upload_id,args.idempotency_key);
    if(seen) return result({status:seen});
    const uploaded=media.upload(args.upload_id,true);
    if(!uploaded)return result({status:'upload_not_found_or_expired'});
    if(uploaded.status!=='ready'||!uploaded.image)return result({status:'upload_not_ready'});
    if(uploaded.target.groupId&&!groups.has(uploaded.target.groupId))return result({status:'invalid_or_expired_event'});
    const offline=await availableBot();if(offline)return result({status:offline});
    return await sendImage('generated',uploaded.target,args.upload_id,args.upload_id,args.idempotency_key,uploaded.image,args.upload_id);
  });
  m.registerTool('get_qq_event_image',{description:'Return one QQ image from a current owner-private or allowlisted group event as MCP image content.',inputSchema:z.object({event_id:eventId,image_index:z.number().int().min(1).max(3).default(1)}).strict(),annotations:{readOnlyHint:true}},async args=>{
    const image=chat.get(args.event_id)?.images[args.image_index-1];
    if (!image) return result({status:'image_not_found_or_expired'});
    if (mediaInFlight>=1) return result({status:'image_busy'});
    mediaInFlight++;
    try {const bytes=await loadQqImage(image,onebot);return {content:[{type:'image',mimeType:'image/jpeg',data:bytes.toString('base64')}]};}
    catch {return result({status:'image_unavailable'});}
    finally {mediaInFlight--;}
  });
  m.registerTool('get_qq_group_context',{description:'Read relevant messages from the same allowlisted group as this active event.',inputSchema:z.object({event_id:eventId,limit:z.number().int().min(1).max(12).default(10)}).strict(),annotations:{readOnlyHint:true}},args=>{
    const row=chat.get(args.event_id);
    return row?.group_id?result({messages:chat.context(row,args.limit)}):result({status:'invalid_or_expired_event'});
  });
  m.registerTool('send_qq_group_reply',{description:'Send one plain-text reply to the allowlisted group attached to a live event. Within each group, mention and sampled text replies share a rolling quota of two per minute, except the configured admin.',inputSchema:z.object({event_id:eventId,text:z.string().min(1).max(600),idempotency_key:z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/)}).strict()},groupReply);
  m.server.setRequestHandler('events/list', { params: z.object({}).passthrough(), result: anyResult }, async () => ({ events: [def,mediaDef,groupDef] }));
  m.server.setRequestHandler('events/subscribe', { params: subInput, result: anyResult }, p => serialize(async () => {
    const { url, secret } = p.delivery;
    const now = Date.now();
    const old = p.name===topic ? getSub() : chat.sub(p.name);
    const sub = { id: subscriptionId(url,p.name), url, secret, expiresAt: now + Math.min(p.ttlMs ?? 86400000, 604800000) };
    if (old && old.id !== sub.id && old.expiresAt > now) throw new ProtocolError(-32015, 'One active subscription is allowed');
    try { validateSecret(secret); await verifyCallback(sub, postPinned, { timeoutMs: 10000 }); }
    catch { throw new ProtocolError(-32015, 'CallbackEndpointError'); }
    if (p.name===topic) db.prepare('INSERT OR REPLACE INTO subscription VALUES(1,?)').run(JSON.stringify(sub));
    else chat.setSub(p.name,sub);
    return { id: sub.id, refreshBefore: new Date(sub.expiresAt).toISOString(), cursor: null, truncated: false };
  }));
  m.server.setRequestHandler('events/unsubscribe', { params: subInput, result: anyResult }, p => serialize(async () => {
    const current=p.name===topic?getSub():chat.sub(p.name);
    if (current?.id===subscriptionId(p.delivery.url,p.name)) {
      if (p.name===topic) db.exec('DELETE FROM subscription');
      else chat.delSub(p.name);
    }
    return {};
  }));
  return m;
}, { legacy: 'stateless' });

if (qqConfigured) {
  localWs.searchParams.set('access_token', onebotToken);
  function connect() {
    socket = new WebSocket(localWs);
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => setTimeout(connect, 5000), { once: true });
    socket.addEventListener('message', ({data}) => {
      if (typeof data !== 'string' || data.length > 262144) return;
      try {
        const v = JSON.parse(data);
        if (v?.post_type==='request') {
          const invite=chat.takeInvite(v);
          if (invite) void onebot('set_group_add_request',{flag:invite,sub_type:'invite',approve:true}).catch(()=>{});
          return;
        }
        chat.keep(v,name=>(chat.sub(name)?.expiresAt ?? 0)>Date.now());
        if (v.post_type !== 'message' || v.message_type !== 'private' || v.sub_type !== 'friend' || String(v.user_id) !== owner || String(v.self_id) !== bot || !Number.isSafeInteger(v.message_id) || !Array.isArray(v.message)) return;
        if (!v.message.length || !v.message.every(x => x?.type === 'text' && typeof x?.data?.text === 'string')) return;
        const text = v.message.map(x => x.data.text).join('');
        if (!text.trim() || text.length > 12000) return;
        db.prepare('INSERT OR IGNORE INTO inbox(id,text,arrived) VALUES(?,?,?)').run(String(v.message_id), text, Date.now());
      } catch {}
    });
  }
  connect();
  chat.recover();
  chat.cleanup();
  media.cleanup();
  setInterval(()=>{chat.cleanup();media.cleanup();},60_000);
  for (const name of [GROUP_TOPIC,MEDIA_TOPIC]) {
    let busy=false,retry=0;
    setInterval(async()=>{
      if (busy || Date.now()<retry) return;
      const sub=chat.sub(name);
      if (!sub || sub.expiresAt<=Date.now()) return;
      const row=chat.next(name);
      if (!row) return;
      busy=true;
      let started=false;
      try {
        const data={event_id:row.id,message_id:row.msg_id,text:row.text,image_count:JSON.parse(row.images).length,simulation:false};
        if (row.group_id!==null) Object.assign(data,{group_id:row.group_id,trigger:row.trigger,is_admin:row.sender===owner});
        else Object.assign(data,{conversation_id:conversation});
        const id='qq_'+bot+'_'+row.id;
        const body=JSON.stringify({eventId:id,name,timestamp:new Date(row.ts).toISOString(),data,cursor:null});
        const r=await postPinned(sub.url,signedHeaders(sub.secret,sub.id,id,body,new Date()),body,{signal:AbortSignal.timeout(12_000),
          onStage(stage){if(stage==='request_started'){chat.setDelivery(row.id,'sending');started=true;}}});
        chat.setDelivery(row.id,r.status>=200&&r.status<300?'webhook_accepted':'uncertain');
      } catch {if (started) chat.setDelivery(row.id,'uncertain'); else retry=Date.now()+15_000;}
      finally {busy=false;}
    },1000);
  }
  let deliveryInProgress = false;
  let retryAfter = 0;
  db.exec("UPDATE inbox SET delivery='uncertain' WHERE delivery='sending'");
  setInterval(async () => {
    if (deliveryInProgress || Date.now() < retryAfter) return;
    const sub = getSub();
    if (!sub || sub.expiresAt <= Date.now()) return;
    const msg = db.prepare("SELECT id,text,arrived FROM inbox WHERE delivery='pending' ORDER BY arrived,rowid LIMIT 1").get();
    if (!msg) return;
    deliveryInProgress = true;
    const id = 'qq_' + bot + '_' + msg.id;
    const body = JSON.stringify({ eventId: id, name: topic, timestamp: new Date(msg.arrived).toISOString(), data: { conversation_id: conversation, message_id: msg.id, text: msg.text, simulation: false }, cursor: null });
    const change = status => db.prepare('UPDATE inbox SET delivery=? WHERE id=?').run(status, msg.id);
    let started = false;
    try {
      const r = await postPinned(sub.url, signedHeaders(sub.secret, sub.id, id, body, new Date()), body, {
        onStage(stage) { if (stage === 'request_started') { change('sending'); started = true; } }
      });
      change(r.status >= 200 && r.status < 300 ? 'webhook_accepted' : 'uncertain');
    } catch { if (started) change('uncertain'); else retryAfter = Date.now() + 15000; }
    finally { deliveryInProgress = false; }
  }, 1000);
}

http.createServer({ requestTimeout: 15000 }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.headers.host !== host && req.headers.host !== '127.0.0.1:' + port) { res.writeHead(403).end(); return; }
    if (req.headers.origin && req.headers.origin !== 'https://' + host) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && req.url === '/healthz' && req.headers.host === '127.0.0.1:' + port) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ configured, qq_configured: qqConfigured, onebot_ws_connected: socket?.readyState === WebSocket.OPEN, enabled_qq_groups:groups.size })); return;
    }
    if (req.url?.startsWith(IMAGE_UPLOAD_PREFIX)) {await receiveUpload(req,res,req.url);return;}
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (!configured) { res.writeHead(403).end(); return; }
    try {
      const worker = req.headers['x-qq-worker-assertion'];
      const token = req.headers['cf-access-jwt-assertion'];
      if (workerKey && typeof worker === 'string' && worker.length <= 2048) {
        await jwtVerify(worker, workerKey, { issuer: 'https://' + host, audience: 'qq-mcp-relay', subject: email, algorithms: ['HS256'], maxTokenAge: '30s', requiredClaims: ['iat', 'exp'] });
      } else if (keys && typeof token === 'string' && token.length <= 16384) {
        const { payload } = await jwtVerify(token, keys, { issuer: issuer.origin, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'email'] });
        if (payload.email !== email) throw new Error('Email is not authorized');
      } else throw new Error('Authentication required');
    } catch { res.writeHead(403).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
    const parts = []; let size = 0;
    for await (const chunk of req) { if ((size += chunk.length) > 65536) { res.writeHead(413).end(); return; } parts.push(chunk); }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string' && (['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name'].includes(key) || key.startsWith('mcp-param-'))) headers.set(key, value);
    const r = await handler.fetch(new Request('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers, body: Buffer.concat(parts) }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body) for await (const chunk of r.body) res.write(chunk);
    res.end();
  } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
}).listen(port, '127.0.0.1');
