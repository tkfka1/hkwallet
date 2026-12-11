#!/usr/bin/env node
// Claude Code를 흉내 낸다: --mcp-config의 hkwallet MCP를 진짜로 불러 답한다(테스트 전용).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const home = process.env.HOME;
const cred = join(home, '.claude', '.credentials.json');
if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  console.log(
    "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&state=abc\nPaste code here if prompted > ",
  );
  process.stdin.once('data', (d) => {
    if (String(d).trim() !== 'good-code') {
      console.error('Invalid code');
      process.exit(1);
    }
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(cred, '{"claudeAiOauth":{}}');
    console.log('Login successful.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 20000);
} else if (args[0] === 'auth' && args[1] === 'logout') {
  rmSync(cred, { force: true });
} else if (args[0] === '-p') {
  // 넘겨받은 환경변수에 서버 비밀이 없어야 한다.
  const leaked = Object.keys(process.env).filter((k) => k.startsWith('HKWALLET_'));
  const prompt = readFileSync(0, 'utf8');
  const i = args.indexOf('--mcp-config');
  const out = (result) => {
    console.log(JSON.stringify({ type: 'result', is_error: false, result }));
    process.exit(0);
  };
  if (leaked.length) out(`leaked ${leaked.join(',')}`);
  if (i < 0) out('연결됐습니다');
  const srv = JSON.parse(args[i + 1]).mcpServers.hkwallet;
  let id = 0;
  const rpc = async (method, params) => {
    const r = await fetch(srv.url, {
      method: 'POST',
      headers: { ...srv.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (r.status !== 200) out(`mcp ${r.status}`);
    return (await r.json()).result;
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } });
  const now = prompt.slice(prompt.lastIndexOf('[지금 메시지]'));
  if (now.includes('[방금 일어난 일]')) out(now.includes('허용해서') ? '계좌를 추가했습니다.' : '추가하지 않았습니다.');
  if (now.includes('순자산')) {
    const r = await rpc('tools/call', { name: 'get_net_worth', arguments: {} });
    out(`순자산은 ${JSON.parse(r.content[0].text).net_worth}원입니다. 이전 대화 ${prompt.includes('[이전 대화]') ? '있음' : '없음'}`);
  }
  if (now.includes('계좌')) {
    const r = await rpc('tools/call', { name: 'add_account', arguments: { name: '새 통장', kind: 'bank' } });
    out(`새 통장 계좌를 추가하려고 합니다. (${JSON.parse(r.content[0].text).status})`);
  }
  out('모르겠습니다');
}
