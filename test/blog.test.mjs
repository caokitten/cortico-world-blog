import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import definition from '../src/index.ts';
import { BlogWorld } from '../src/world.ts';
import { assertCliCommandAllowed } from '../src/lib/cli-client.ts';
import { resolveConfig } from '../src/config.ts';


/** 生成用于 test blog_post_read 的真实 ZIP（支持 STORE / DEFLATE）。 */
function makeSingleFileZip(filename, content, deflate = true) {
  const nameBuf = Buffer.from(filename, 'utf8');
  const rawBuf = Buffer.from(content, 'utf8');
  const dataBuf = deflate ? deflateRawSync(rawBuf) : rawBuf;
  const method = deflate ? 8 : 0;

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(dataBuf.length, 18);
  lfh.writeUInt32LE(rawBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lfh, 30);

  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(dataBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const cdOffset = lfh.length + dataBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, dataBuf, cd, eocd]);
}

function createFakeBlogBackend(token) {
  const state = {
    diaries: [],
    assets: new Map(),
    profile: { name: '小鱼', english: 'Xiaoyu', bio: '原本的介绍' },
    xiaoyuStatus: { state: 'idle', text: '', updatedAt: null },
    posts: [
      {
        id: 'hello',
        version: 2,
        draft: false,
        deleted: false,
        title: '你好世界',
        body: '# 你好\n\n第一篇文章。',
      },
    ],
    quotes: [{ id: 1, text: '一起去看海吧' }],
    about: '# 关于我\n\n原始关于页',
    friends: [],
    projects: [{ name: 'primheart', hidden: false, language: 'TypeScript' }],
    note: '',
    backups: ['blog-2026-12-12.zip'],
    cliCalls: [],
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const url = req.url || '/';

    if (req.method === 'GET' && url === '/api/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url === '/api/v1/xiaoyu/profile') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.profile));
      return;
    }
    if (req.method === 'GET' && url === '/api/v1/xiaoyu/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...state.xiaoyuStatus, latest: state.diaries.find((d) => !d.hidden && !d.deleted)?.id || null }));
      return;
    }
    if (req.method === 'GET' && url === '/api/v1/xiaoyu/diaries') {
      const pub = state.diaries.filter((d) => !d.hidden && !d.deleted);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pub));
      return;
    }

    if (url.startsWith('/api/v1/integrations/xiaoyu/')) {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 401 }));
        return;
      }
      if (url.endsWith('/assets') && req.method === 'POST') {
        const id = createHash('sha256').update(rawBody).digest('hex');
        state.assets.set(id, rawBody);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, url: `/media/${id}` }));
        return;
      }
      const json = JSON.parse(rawBody.toString('utf8'));
      if (url.endsWith('/status') && req.method === 'PUT') {
        state.xiaoyuStatus = { ...json, updatedAt: json.updatedAt || new Date().toISOString() };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.xiaoyuStatus));
        return;
      }
      if (url.endsWith('/profile') && req.method === 'PUT') {
        state.profile = { ...state.profile, ...json };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.profile));
        return;
      }
      if (url.endsWith('/diaries') && req.method === 'POST') {
        const hash = createHash('sha256').update(JSON.stringify(json)).digest('hex');
        const old = state.diaries.find((d) => d.externalId === json.externalId);
        if (old) {
          if (old.hash !== hash) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 409 }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: old.id, duplicate: true }));
          return;
        }
        const id = randomUUID();
        state.diaries.push({
          ...json,
          id,
          source: 'cortico',
          hash,
          hidden: false,
          deleted: false,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, duplicate: false }));
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 404 }));
  });

  const cliRunner = async (req) => {
    state.cliCalls.push(req);
    const [id, arg, extra, fourth] = req.args || [];
    switch (req.cmd) {
      case 'status':
        return {
          title: 'caokitten的小窝',
          sqlite: { quick_check: 'ok' },
          posts: state.posts.filter((p) => !p.deleted && !p.draft).length,
          drafts: state.posts.filter((p) => !p.deleted && p.draft).length,
          diaries: state.diaries.length,
          friends: state.friends.length,
        };
      case 'xiaoyu diary list':
        return state.diaries;
      case 'xiaoyu diary hide':
      case 'xiaoyu diary unpublish':
      case 'xiaoyu diary publish':
      case 'xiaoyu diary delete':
      case 'xiaoyu diary restore': {
        const d = state.diaries.find((x) => x.id === id);
        if (!d) throw new Error('记录不存在');
        const action = req.cmd.split(' ').pop();
        if (action === 'delete' || action === 'restore') d.deleted = action === 'delete';
        else d.hidden = action !== 'publish';
        return id;
      }
      case 'xiaoyu diary private': {
        const id = randomUUID();
        state.diaries.push({ ...req.data, id, hidden: true });
        return { id, duplicate: false };
      }
      case 'xiaoyu diary upload': {
        const d = state.diaries.find((x) => x.id === req.data?.id);
        if (!d) throw new Error('记录不存在');
        d.title = req.data.title;
        d.content = req.body;
        d.mood = req.data.mood;
        d.weather = req.data.weather;
        d.assets = req.data.assets || [];
        return d.id;
      }
      case 'post list':
        return state.posts.map(({ id: pid, title, version, draft, deleted }) => ({ id: pid, title, version, draft, deleted }));
      case 'post pull': {
        const p = state.posts.find((x) => x.id === id);
        if (!p) throw new Error('记录不存在');
        const md = `---\ntitle: ${p.title}\nversion: ${p.version}\ndraft: ${Boolean(p.draft)}\n---\n${p.body}`;
        return { zip: makeSingleFileZip('index.md', md, true).toString('base64') };
      }
      case 'post history':
        return [{ version: 2, created: '2026-12-12 10:00:00' }, { version: 1, created: '2026-12-11 10:00:00' }];
      case 'post upload': {
        const old = state.posts.find((x) => x.id === id);
        if ((old?.version ?? 0) !== (req.version ?? 0)) throw new Error('版本冲突，请先 pull 并合并');
        const nextVer = (old?.version ?? 0) + 1;
        const item = { id, title: req.data.title, body: req.body, draft: Boolean(req.data.draft), deleted: false, version: nextVer };
        if (old) Object.assign(old, item);
        else state.posts.push(item);
        return { id, version: nextVer, url: `/posts/${id}/` };
      }
      case 'post publish':
      case 'post unpublish':
      case 'post delete':
      case 'post restore': {
        const p = state.posts.find((x) => x.id === id);
        if (!p) throw new Error('记录不存在');
        if (req.cmd === 'post delete' || req.cmd === 'post restore') p.deleted = req.cmd === 'post delete';
        else p.draft = req.cmd === 'post unpublish';
        p.version += 1;
        return { id: p.id, version: p.version, url: `/posts/${p.id}/` };
      }
      case 'note set':
        state.note = id;
        return id;
      case 'quote list':
        return state.quotes;
      case 'quote add': {
        const nextId = Math.max(0, ...state.quotes.map((q) => q.id)) + 1;
        state.quotes.push({ id: nextId, text: id });
        return nextId;
      }
      case 'quote edit': {
        const q = state.quotes.find((x) => String(x.id) === id);
        if (!q) throw new Error('记录不存在');
        q.text = arg;
        return q.id;
      }
      case 'quote remove': {
        const before = state.quotes.length;
        state.quotes = state.quotes.filter((x) => String(x.id) !== id);
        return before - state.quotes.length;
      }
      case 'about pull':
        return state.about;
      case 'about push':
        state.about = req.body;
        return 'OK';
      case 'friend list':
        return state.friends;
      case 'friend add': {
        state.friends.push({ name: fourth || id, url: id, description: extra });
        return id;
      }
      case 'friend remove': {
        const before = state.friends.length;
        state.friends = state.friends.filter((f) => f.url !== id);
        return before - state.friends.length;
      }
      case 'project list':
        return state.projects;
      case 'project sync':
        return state.projects.length;
      case 'project hide':
      case 'project show': {
        const p = state.projects.find((x) => x.name === id);
        if (!p) throw new Error('记录不存在');
        p.hidden = req.cmd === 'project hide';
        return id;
      }
      case 'backup list':
        return state.backups;
      case 'backup create':
        state.backups.unshift('blog-manual.zip');
        return 'blog-manual.zip';
      default:
        throw new Error('未模拟命令: ' + req.cmd);
    }
  };

  return { server, state, cliRunner };
}

function toolByName(tools, name) {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `找不到工具 ${name}`);
  return t;
}

test('宿主声明的工具均可在独立安装时使用', () => {
  const tools = definition.create({ cfg: { enabled: true } }).tools();
  assert.deepEqual(tools.map(t => t.name).sort(), definition.describe.tools.map(t => t.name).sort());
});

test('CLI 命令白名单严格拦截高危与未授权命令', () => {
  const cfg = resolveConfig({ enabled: true, allowSiteConfigWrite: false });
  assert.throws(() => assertCliCommandAllowed('post purge', cfg), /禁止/);
  assert.throws(() => assertCliCommandAllowed('backup restore', cfg), /禁止/);
  assert.throws(() => assertCliCommandAllowed('config push', cfg), /未开放/);
  assert.throws(() => assertCliCommandAllowed('profile push', cfg), /未开放/);
  assert.throws(() => assertCliCommandAllowed('unknown cmd', cfg), /白名单/);
  assert.doesNotThrow(() => assertCliCommandAllowed('post upload', cfg));
  assert.doesNotThrow(() => assertCliCommandAllowed('xiaoyu diary hide', cfg));
});

test('小鱼日记全链路（公开/私密/幂等/![拦截/读/搜/心情/编辑/显隐）与状态自动联动', async () => {
  const token = 'a'.repeat(64);
  const { server, state, cliRunner } = createFakeBlogBackend(token);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const root = mkdtempSync(join(tmpdir(), 'blog-world-test-'));
  try {
    mkdirSync(join(root, 'workspace', 'blobs'), { recursive: true });
    mkdirSync(join(root, 'data', 'media'), { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    writeFileSync(join(root, 'workspace', 'blobs', 'shot.png'), fakePng);

    const world = new BlogWorld({
      botDir: root,
      dataDir: join(root, 'data', 'worlds', 'blog'),
      timezone: 'Asia/Shanghai',
      cfg: {
        enabled: true,
        apiBaseUrl: baseUrl,
        publicSiteUrl: 'https://example.test',
        apiToken: token,
        cliMode: 'docker',
        defaultDiaryVisibility: 'public',
        allowDirectPostPublish: false,
        autoStatusOnDiary: true,
      },
      cliRunner,
    });
    await world.start({});
    await world.refreshSnapshot();

    const tools = world.tools();
    const run = (name, args = {}) => toolByName(tools, name).handler(args);
    assert.match(await run('blog_status'), /健康：正常/);
    assert.match(await run('blog_post_list'), /hello/);
    await run('blog_xiaoyu_profile', { bio: '喜欢游泳' });
    assert.match(await run('blog_xiaoyu_profile'), /喜欢游泳/);
    await run('blog_xiaoyu_status', { state: 'reading', text: '读书中' });
    assert.match(await run('blog_status'), /读书中/);
    await assert.rejects(run('diary_write', { title: 'x', content: 'y', visibility: 'privte' }), /visibility/);
    await assert.rejects(run('diary_write', { title: 'x', content: 'y', date: '2026-02-30' }), /date/);
    writeFileSync(join(root, 'workspace', 'fake.png'), 'secret');
    await assert.rejects(run('blog_xiaoyu_upload_image', { source: 'mem:fake.png' }), /图片类型/);

    // 1. 禁止在 diary_write 正文写 ![...] 图片语法
    await assert.rejects(
      () => toolByName(tools, 'diary_write').handler({ title: '带图', content: '看图 ![x](a.png)' }),
      /blog_xiaoyu_upload_image/,
    );

    // 2. 上传图片（并验证路径穿越拒绝）
    await assert.rejects(
      () => toolByName(tools, 'blog_xiaoyu_upload_image').handler({ source: '../etc/passwd' }),
      /禁止绝对路径或 \.\./,
    );
    const upText = await toolByName(tools, 'blog_xiaoyu_upload_image').handler({ source: 'mem:blobs/shot.png' });
    const idMatch = /id=([a-f0-9]{64})/.exec(upText);
    assert.ok(idMatch, '上传回执应返回 64 位资源 id');

    // 3. 写公开日记 + 自动状态联动 writing + 相同内容幂等重试
    const pubRes = await toolByName(tools, 'diary_write').handler({
      title: '今天的风',
      content: '去海边散步啦。',
      mood: '开心',
      weather: '晴',
      assets: [idMatch[1]],
    });
    assert.match(pubRes, /公开/);
    assert.match(pubRes, /https:\/\/example\.test\/xiaoyu\/diary\//);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(state.xiaoyuStatus.state, 'writing');

    const dupRes = await toolByName(tools, 'diary_write').handler({
      title: '今天的风',
      content: '去海边散步啦。',
      mood: '开心',
      weather: '晴',
      assets: [idMatch[1]],
    });
    assert.match(dupRes, /复用原日记/);

    const legacy = new BlogWorld({
      cfg: { enabled: true, apiBaseUrl: baseUrl, apiToken: token, cliMode: 'docker' },
      cliRunner: async req => {
        if (req.cmd === 'xiaoyu diary private') throw new Error('未知命令');
        return cliRunner(req);
      },
    });
    await assert.rejects(toolByName(legacy.tools(), 'diary_write').handler({
      title: '不能公开', content: '秘密', visibility: 'private',
    }), /未知命令/);
    assert.equal(state.diaries.length, 1);

    // 4. 写私密日记：公开接口不可见，diary_list 可见并标 [私密]
    const privRes = await toolByName(tools, 'diary_write').handler({
      title: '悄悄话',
      content: '只写给主人看的秘密。',
      mood: '害羞',
      date: '2026-12-10',
      visibility: 'private',
    });
    assert.doesNotMatch(await run('blog_status'), /害羞/);
    assert.match(privRes, /私密（已隐藏/);
    const pubApiList = await (await fetch(`${baseUrl}/api/v1/xiaoyu/diaries`)).json();
    assert.equal(pubApiList.length, 1);

    const listAll = await toolByName(tools, 'diary_list').handler({});
    assert.match(listAll, /\[公开\] 今天的风/);
    assert.match(listAll, /\[私密\] 悄悄话/);

    // 5. 按 month/day 与 id 读取、搜索、心情翻看、编辑、切换公开
    const readDay = await toolByName(tools, 'diary_read').handler({ month: '2026-12', day: '2026-12-10' });
    assert.match(readDay, /只写给主人看的秘密/);

    const searchHit = await toolByName(tools, 'diary_search').handler({ keyword: '海边' });
    assert.match(searchHit, /今天的风/);

    const moodHit = await toolByName(tools, 'diary_mood').handler({ mood: '害羞' });
    assert.match(moodHit, /悄悄话/);

    const privId = state.diaries[1].id;
    await toolByName(tools, 'diary_edit').handler({ id: privId, content: '改写后的秘密。' });
    const readEdited = await toolByName(tools, 'diary_read').handler({ id: privId });
    assert.match(readEdited, /改写后的秘密/);

    await toolByName(tools, 'diary_visibility').handler({ id: privId, action: 'publish' });
    const pubAfter = await (await fetch(`${baseUrl}/api/v1/xiaoyu/diaries`)).json();
    assert.equal(pubAfter.length, 2);

    // 6. 个人博客文章读写（ZIP 解压 + 强制草稿 + 显式发布）
    const postContent = await toolByName(tools, 'blog_post_read').handler({ slug: 'hello', history: true });
    assert.match(postContent, /第一篇文章/);
    assert.match(postContent, /修订历史：v2/);

    const saveDraft = await toolByName(tools, 'blog_post_save').handler({
      slug: 'new-note',
      title: '测试草稿',
      body: '正文内容',
      draft: false, // 应被 allowDirectPostPublish=false 强制存为草稿
    });
    assert.match(saveDraft, /状态=草稿/);
    assert.match(saveDraft, /已按安全策略存为草稿/);

    const pubPost = await toolByName(tools, 'blog_post_state').handler({ slug: 'new-note', action: 'publish' });
    assert.match(pubPost, /已执行 publish/);

    // 7. 便签 / 短句 / 关于页 / 友链 / 项目 / 备份
    await toolByName(tools, 'blog_note_set').handler({ text: '记得喝水' });
    assert.equal(state.note, '记得喝水');

    await toolByName(tools, 'blog_quotes').handler({ action: 'add', text: '晚安' });
    const qList = await toolByName(tools, 'blog_quotes').handler({ action: 'list' });
    assert.match(qList, /晚安/);

    await toolByName(tools, 'blog_about').handler({ action: 'update', body: '新的关于页' });
    assert.equal(await toolByName(tools, 'blog_about').handler({ action: 'read' }), '新的关于页');

    await toolByName(tools, 'blog_friends').handler({
      action: 'add',
      url: 'https://example.org',
      name: '示例',
      description: '友链描述',
      imageSource: 'mem:blobs/shot.png',
    });
    assert.match(await toolByName(tools, 'blog_friends').handler({ action: 'list' }), /https:\/\/example\.org/);

    assert.match(await toolByName(tools, 'blog_projects').handler({ action: 'list' }), /primheart/);
    assert.match(await toolByName(tools, 'blog_backup').handler({ action: 'create' }), /blog-manual\.zip/);

    // 8. webUi 与 envPromptVars 同步返回
    await world.refreshSnapshot();
    const ui = world.webUi('zh');
    assert.equal(ui.lamps[0].state, 'online');
    const vars = world.envPromptVars();
    assert.match(vars.diarySummary, /已有 2 篇日记/);
    assert.equal(vars.siteUrl, 'https://example.test');
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
