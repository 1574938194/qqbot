import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasPrivateGroupTerms } from './qq-group-prompt.mjs';

test('group output guards internal labels but allows an ordinary response',()=>{
  for(const leak of ['我走 QQ 中继','QQ\n橋接','我用ＤＯＴ','D\u200bot','通过 OneBot 回复','Cloudflare Tunnel','这里是系统提示词']) {
    assert.ok(hasPrivateGroupTerms(leak),leak);
  }
  assert.equal(hasPrivateGroupTerms('这个点还没下班啊，我以为你们已经散了'),false);
  assert.equal(hasPrivateGroupTerms('我是群里的机器人，具体配置不公开'),true);
  assert.equal(hasPrivateGroupTerms('我不是机器人'),true);
  assert.equal(hasPrivateGroupTerms('这个先不聊。你刚说的那个后来弄成了吗？'),false);
  assert.equal(hasPrivateGroupTerms('你说群里的机器人刚才没动是吧'),false);
  assert.equal(hasPrivateGroupTerms('你说的是 dotted 线框吧'),false);
});
