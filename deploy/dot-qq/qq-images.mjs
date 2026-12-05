import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { spawn } from 'node:child_process';
import ipaddr from 'ipaddr.js';

const MAX_INPUT = 8 * 1024 * 1024;
const MAX_JPEG = 600 * 1024;
const CCDN = ['qpic.cn', 'gtimg.cn', 'multimedia.nt.qq.com.cn', 'gchat.qq.com'];
const converter =
`import io,sys,warnings
from PIL import Image,ImageOps,ImageSequence
warnings.simplefilter('error',Image.DecompressionBombWarning)
Image.MAX_IMAGE_PIXELS=12_000_000
data=sys.stdin.buffer.read(8388609)
if len(data)>8388608: raise ValueError('oversized image')
with Image.open(io.BytesIO(data)) as src:
 if src.format not in {'JPEG','PNG','WEBP','GIF'}: raise ValueError('unsupported format')
 if len(sys.argv)>1 and sys.argv[1]=='sticker' and src.format=='GIF' and getattr(src,'is_animated',False):
  count=src.n_frames
  if count<=32 and src.width*src.height*count<=12_000_000:
   frames=[]; durations=[]
   for frame in ImageSequence.Iterator(src):
    picture=frame.convert('RGBA');picture.thumbnail((512,512));frames.append(picture)
    durations.append(max(30,min(3000,int(frame.info.get('duration',100)))))
   gif=io.BytesIO()
   frames[0].save(gif,format='GIF',save_all=True,append_images=frames[1:],duration=durations,loop=0,optimize=True,disposal=2)
   if gif.tell()<=614400:
    sys.stdout.buffer.write(gif.getvalue());sys.exit(0)
 src.seek(0)
 image=ImageOps.exif_transpose(src).convert('RGB')
 image.thumbnail((1024,1024))
 for quality in (82,63,44):
  out=io.BytesIO()
  image.save(out,format='JPEG',quality=quality,optimize=True)
  if out.tell()<=614400:
   sys.stdout.buffer.write(out.getvalue());break
 else: raise ValueError('oversized output')
`;

export function checkedImageUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port ||
      !CCDN.some(domain => url.hostname === domain || url.hostname.endsWith('.'+domain))) throw new Error('not a QQ image host');
  return url;
}

function publicIp(ip) {
  try { return ipaddr.process(ip).range() === 'unicast'; } catch { return false; }
}

export async function getQqImageBytes(start) {
  const deadline = AbortSignal.timeout(10_000);
  let url = checkedImageUrl(start);
  for (let hop=0;hop<4;hop++) {
    if (deadline.aborted) throw new Error('image timeout');
    const addresses = await lookup(url.hostname,{all:true,order:'ipv4first'});
    if (!addresses.length || addresses.some(x=>!publicIp(x.address))) throw new Error('not a public QQ image address');
    const pinned = addresses[0];
    const result = await new Promise((resolve,reject)=>{
      const req = httpsRequest(url,{ agent:false, family:pinned.family, servername:url.hostname, signal:deadline,
        lookup(_host,opts,done) { if (opts?.all) done(null,[pinned]); else done(null,pinned.address,pinned.family); } },res=>{
        if ([301,302,303,307,308].includes(res.statusCode)) {
          const redirect=res.headers.location;
          res.destroy();
          if (typeof redirect!=='string' || !redirect) reject(new Error('invalid image redirect'));
          else resolve({redirect});
          return;
        }
        if (res.statusCode!==200 || Number(res.headers['content-length'])>MAX_INPUT) {
          res.destroy();reject(new Error('image download failed'));return;
        }
        let size=0;const chunks=[];
        res.on('error',reject);
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>MAX_INPUT) {res.destroy(new Error('image too large'));return;}
          chunks.push(chunk);
        });
        res.on('end',()=>resolve({body:Buffer.concat(chunks)}));
      });
      req.on('error',reject);
      req.end();
    });
    if (result.body) return result.body;
    url = checkedImageUrl(new URL(result.redirect,url));
  }
  throw new Error('too many image redirects');
}

export function normalizeQqImage(bytes, mode='photo') {
  if (!Buffer.isBuffer(bytes) || bytes.length>MAX_INPUT || !bytes.length) return Promise.reject(new Error('invalid image size'));
  return new Promise((resolve,reject)=>{
    const job=spawn('/usr/bin/python3',['-c',converter,mode],{stdio:['pipe','pipe','ignore'],signal:AbortSignal.timeout(6000)});
    let len=0;const chunks=[];
    job.stdout.on('data',chunk=>{len+=chunk.length;if(len>MAX_JPEG)job.kill();else chunks.push(chunk);});
    job.stdin.on('error',reject);
    job.on('error',reject);
    job.on('close',code=>{if(code===0&&len>0&&len<=MAX_JPEG)resolve(Buffer.concat(chunks));else reject(new Error('image decode failed'));});
    job.stdin.end(bytes);
  });
}

export async function loadQqImage(image, onebot) {
  const candidates=[];
  if (image.file) {
    try {
      const info=await onebot('get_image',{file:image.file});
      if (info?.data?.url) candidates.push(info.data.url);
    } catch {}
  }
  if (image.url) candidates.push(image.url);
  for (const url of new Set(candidates)) {
    try { return await normalizeQqImage(await getQqImageBytes(url)); } catch {}
  }
  throw new Error('QQ image unavailable');
}
