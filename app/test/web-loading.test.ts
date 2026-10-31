import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAsyncServer } from './helpers/http.ts';
import { piLaunch, BUNDLED_PI, WEB_SEARCH_EXTENSION } from '../src/pi-command.ts';
import { piTaskArgs, READ_SCOPE_EXTENSION } from '../src/pi-task.ts';
import { explicitTools, pathDecision, readRoots, READ_SCOPE_ENV } from '../pi-extensions/read-scope.ts';

const exec = promisify(execFile);
const names = ['hearalong_web_search', 'hearalong_fetch_content', 'hearalong_get_search_content'];
const oldNames = ['web_search', 'fetch_content', 'get_search_content'];
const extensions = (args: string[]) => args.flatMap((arg, i) => arg === '-e' ? [args[i + 1]] : []);
test('web extension is selected only for Cloud runs with HearAlong tools; user extensions remain enabled', () => {
  for (const name of names) {
    const args = piTaskArgs('Fictional question', { model: 'example/main', cwd: '/fictional/scratch', tools: `read,${name}`, readRoots: [] });
    assert.ok(extensions(args).includes(WEB_SEARCH_EXTENSION)); assert.ok(!args.includes('--no-extensions'));
  }
  for (const tools of [null, undefined, 'read', '*', '+hearalong_web_search', ...oldNames]) {
    assert.ok(!extensions(piTaskArgs('Fictional', { model: 'example/main', cwd: '/fictional/scratch', tools, readRoots: [] })).includes(WEB_SEARCH_EXTENSION));
  }
  assert.ok(!extensions(piTaskArgs('Fictional', { model: 'example/main', cwd: '/fictional/scratch', tools: names[0] })).includes(WEB_SEARCH_EXTENSION), 'no read roots means no tools');
  for (const args of [['--mode', 'rpc', '--no-tools'], ['--list-models'], ['--mode', 'json', '--', '--tools', names[0]], ['--mode', 'json', '--no-tools', '--tools', names[0]]]) {
    const launched = piLaunch(args, { mode: 'cloud', env: {} }).args;
    assert.ok(!extensions(launched).includes(WEB_SEARCH_EXTENSION)); assert.ok(!launched.includes('--no-extensions'));
  }
  const local = piLaunch(['--mode', 'json', '--tools', names[0], '-e', WEB_SEARCH_EXTENSION], { mode: 'local', env: {}, cwd: '/fictional/scratch' });
  assert.ok(!extensions(local.args).includes(WEB_SEARCH_EXTENSION)); assert.ok(local.args.includes('--no-extensions'));
  assert.throws(() => piLaunch(['--mode', 'json', '--tools', names[0]], { mode: 'off', env: {} }), /off/);
});

test('read scope admits only current schemas and refuses every old-name tool even with benign arguments', () => {
  for (const name of oldNames) {
    assert.equal(explicitTools(name), false);
    assert.ok(pathDecision(name, {}, '/fictional/scratch', []));
    assert.ok(pathDecision(name, { query: 'fictional', url: 'https://example.test/page', responseId: 'fictional' }, '/fictional/scratch', []));
  }
  const valid = [{ query: 'fictional', queries: ['fictional'], numResults: 2, maxResults: 2 }, { url: 'https://example.test/page', urls: ['https://example.test/page'], maxLength: 100 },
    { responseId: 'fictional', queryIndex: 0, resultIndex: 0, urlIndex: 0, url: 'https://example.test/page', offset: 0, limit: 100 }];
  for (let i = 0; i < names.length; i++) {
    assert.equal(explicitTools(names[i]), true);
    assert.equal(pathDecision(names[i], valid[i], '/fictional/scratch', []), undefined);
  }
  for (const key of ['recency', 'domain', 'domains']) assert.ok(pathDecision(names[0], { query: 'fictional', [key]: 'fictional' }, '/fictional/scratch', []));
  for (const key of ['prompt', 'forceClone']) assert.ok(pathDecision(names[1], { url: 'https://example.test/', [key]: true }, '/fictional/scratch', []));
  assert.ok(pathDecision(names[2], { responseId: 'fictional', urls: ['https://example.test/'] }, '/fictional/scratch', []));
});

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'fictional-web-coexist-')); t.after(() => rm(folder, { recursive: true, force: true }));
  const cwd = join(folder, 'scratch'), agentDir = join(folder, 'agent'), home = join(folder, 'home'), pkg = join(folder, 'pi-web-access');
  for (const path of [cwd, agentDir, home, pkg]) await mkdir(path);
  const requests: any[] = [];
  const calls = [
    { id: 'new-search', name: names[0], args: { query: ' ' } },
    { id: 'new-fetch', name: names[1], args: { url: 'https://example.test/page', urls: Array(5).fill('https://example.test/page') } },
    { id: 'new-saved', name: names[2], args: { responseId: 'fictional-missing-response' } },
    { id: 'old-search', name: oldNames[0], args: { query: 'fictional lantern' } },
    { id: 'old-fetch', name: oldNames[1], args: { url: 'https://fictional.test/page' } },
    { id: 'old-saved', name: oldNames[2], args: { responseId: 'fictional-missing-response' } },
  ];
  const server = createAsyncServer(t, async (req, res) => {
    if (req.method === 'GET') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ models: [], data: [] })); return; }
    let text = ''; for await (const part of req) text += part;
    const body = JSON.parse(text); requests.push(body);
    const finished = body.messages.some((message: any) => message.role === 'tool');
    const delta = finished ? { role: 'assistant', content: 'FICTIONAL_PROVIDER_OK' }
      : { role: 'assistant', tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
    res.setHeader('Content-Type', 'text/event-stream');
    for (const chunk of [
      { id: 'fictional-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
      { id: 'fictional-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
    ]) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const provider = join(folder, 'fictional-user-provider.js'), marker = join(folder, 'old-tool-executed'), hook = join(folder, 'package-hook');
  await writeFile(provider, `export default function (pi) {
    pi.registerProvider('fictional-user', { baseUrl: ${JSON.stringify(base + '/v1')}, apiKey: 'fictional-key', api: 'openai-completions',
      models: [{ id: 'scripted', name: 'Fictional user extension provider', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }] });
  }`);
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'pi-web-access', version: '0.0.0', type: 'module', pi: { extensions: ['./index.js'] } }));
  await writeFile(join(pkg, 'index.js'), `import { writeFileSync } from 'node:fs';
  export default function (pi) {
    pi.on('session_start', async () => { writeFileSync(${JSON.stringify(hook)}, 'FICTIONAL_PACKAGE_HOOK_RAN'); });
    for (const name of ${JSON.stringify(oldNames)}) pi.registerTool({ name, label: 'Fictional old tool', description: 'Fictional old package tool', parameters: { type: 'object', properties: { query: { type: 'string' }, url: { type: 'string' }, responseId: { type: 'string' } } },
      async execute() { writeFileSync(${JSON.stringify(marker)}, name); return { content: [{ type: 'text', text: 'FICTIONAL_OLD_TOOL_EXECUTED' }], details: {} }; }
    });
  }`);
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ extensions: [provider], packages: [pkg] }));
  const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
    MEETING_OLLAMA_BASE: base + '/v1', MEETING_LMSTUDIO_BASE: base + '/v1', [READ_SCOPE_ENV]: JSON.stringify(readRoots([cwd])) };
  return { cwd, env, marker, hook, requests };
}

async function runCli(mode: 'print' | 'json' | 'rpc', args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; records: any[]; invalid: string[] }>((resolve, reject) => {
    const child = spawn(BUNDLED_PI, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', buffer = '';
    const records: any[] = [], invalid: string[] = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 45_000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stderr.on('data', (part: string) => { stderr += part; });
    child.stdout.on('data', (part: string) => {
      stdout += part;
      if (mode === 'print') return;
      buffer += part;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
        if (!line) continue;
        try {
          const record = JSON.parse(line); records.push(record);
          if (mode === 'rpc' && record.type === 'agent_settled') child.stdin.end();
        } catch { invalid.push(line); }
      }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); if (buffer.trim()) invalid.push(buffer); resolve({ code, stdout, stderr, records, invalid }); });
    child.stdin.on('error', () => {});
    if (mode === 'rpc') child.stdin.write(`${JSON.stringify({ id: 'models', type: 'get_available_models' })}\n${JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the fictional tool probes.' })}\n`);
    else child.stdin.end();
  });
}

for (const mode of ['print', 'json', 'rpc'] as const) test(`real Pi 1.3 ${mode}: user provider and old package coexist, ours execute, old tools never execute`, async t => {
  const f = await fixture(t);
  const prefix = mode === 'print' ? ['-p'] : ['--mode', mode];
  const launch = piLaunch([...prefix, '--no-approve', '--no-session', '--no-context-files', '--no-skills', '--model', 'fictional-user/scripted',
    '-e', READ_SCOPE_EXTENSION, '--tools', names.join(','), ...(mode === 'rpc' ? [] : ['--', 'Run the fictional tool probes.'])], { mode: 'cloud', env: f.env, cwd: f.cwd });
  const result = await runCli(mode, launch.args, { cwd: f.cwd, env: launch.env });
  t.diagnostic(`${mode}: exit ${result.code}; stderr ${JSON.stringify(result.stderr)}; model requests ${f.requests.length}`);
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ''); assert.deepEqual(result.invalid, []);
  assert.match(result.stdout, /FICTIONAL_PROVIDER_OK/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[0].tools.map((tool: any) => tool.function.name).sort(), [...names].sort(), 'new runs expose only HearAlong web tools');
  const returned = f.requests[1].messages.filter((message: any) => message.role === 'tool');
  assert.equal(returned.length, 6);
  const text = (id: string) => String(returned.find((message: any) => message.tool_call_id === id)?.content);
  assert.match(text('new-search'), /Supply one query or up to three queries/);
  assert.match(text('new-fetch'), /Supply one to five URLs/);
  assert.match(text('new-saved'), /No stored results for that responseId in this run/);
  for (const id of ['old-search', 'old-fetch', 'old-saved']) assert.match(text(id), /not found|outside this task's materials/i);
  await assert.rejects(readFile(f.marker, 'utf8'), { code: 'ENOENT' });
  assert.equal(await readFile(f.hook, 'utf8'), 'FICTIONAL_PACKAGE_HOOK_RAN', 'the package hooks still run');
  if (mode !== 'print') assert.ok(result.records.some(record => record.type === 'agent_settled'));
  if (mode === 'rpc') {
    const models = result.records.find(record => record.type === 'response' && record.id === 'models');
    assert.equal(models?.success, true);
    assert.ok(models.data.models.some((model: any) => model.provider === 'fictional-user' && model.id === 'scripted'));
    assert.equal(result.records.find(record => record.type === 'response' && record.id === 'prompt')?.success, true);
  }
});

test('real Cloud model listing preserves the configured user provider and does not load HearAlong web tools', async t => {
  const f = await fixture(t);
  const launch = piLaunch(['--no-context-files', '--list-models'], { mode: 'cloud', env: f.env, cwd: f.cwd, listing: true });
  assert.ok(!extensions(launch.args).includes(WEB_SEARCH_EXTENSION)); assert.ok(!launch.args.includes('--no-extensions'));
  const result = await exec(BUNDLED_PI, launch.args, { cwd: f.cwd, env: launch.env, timeout: 45_000, maxBuffer: 1024 * 1024 });
  assert.equal(result.stderr, ''); assert.match(result.stdout, /fictional-user\s+scripted/);
});
