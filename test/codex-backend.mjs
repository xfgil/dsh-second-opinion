/**
 * codex 后端的独立测试（2026-12-04）
 *
 * 不测 session 后端——那是 selftest.mjs / host-mock.mjs 的事。
 * 这里只测「ask_advisor 走 codex 时，能不能真的把一次问答跑通」。
 *
 * 做法：伪造一个 codex 可执行文件（一个 node 脚本），让它输出和真 codex
 * 一样的 JSONL 事件流。这样不花钱、不依赖网络、还能精确构造边界情况
 * （空回答、超时、沙箱拒绝但退出码 0）。
 *
 * 判据：把 index.js 里对应的解析逻辑改坏，这个测试必须红。
 */

import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const pluginDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ── 造一个假的 codex ─────────────────────────────────────────────────────
const workDir = mkdtempSync(join(tmpdir(), 'so-codex-test-'));
const fakeBody = join(workDir, 'fake-codex.cjs');
// Windows 上 .cjs 不能直接执行（不像 Linux 有 shebang），必须用 .cmd 包装。
// 2026-12-04 第一版测试就是栽在这里：9 条挂掉，原因全是「程序根本跑不起来」，
// 看着像插件 bug，其实是测试自己的假依赖不全。
const fakeCodex = join(workDir, 'fake-codex.cmd');

/**
 * 假 codex 的行为由环境变量控制，便于同一份脚本测多种情形：
 *   FAKE_MODE=normal  正常回答
 *   FAKE_MODE=empty   跑完但没有 agent_message
 *   FAKE_MODE=slow    睡很久（测超时）
 *   FAKE_MODE=quiet   什么都不输出（status 0）
 *   FAKE_MODE=echo    把收到的 prompt 原样当回答（测 prompt 是否真的传进去了）
 */
writeFileSync(
  fakeBody,
  `
const mode = process.env.FAKE_MODE || 'normal';
let buf = '';
process.stdin.on('data', (d) => { buf += d; });
process.stdin.on('end', () => { run(buf); });
// 真 codex 也不等 stdin 结束就开跑，这里给个兜底，避免 stdin 一直不 end 时挂住。
setTimeout(() => run(buf), 1500);

let started = false;
function run(input) {
  if (started) return;
  started = true;

  if (mode === 'slow') { setTimeout(() => {}, 600000); return; }
  if (mode === 'quiet') { process.exit(0); }

  const threadId = 'fake-thread-0001';
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });

  if (mode === 'empty') {
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 0 } });
    process.exit(0);
  }

  const answer = mode === 'echo' ? ('ECHO:' + input.slice(0, 200)) : '这是 codex 的回答：建议改 B 方案。';
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1234, output_tokens: 56 } });
  process.exit(0);
}
`,
  'utf8',
);

// .cmd 包装：把 node 调起来跑上面那个 .cjs。用 %* 透传参数（stdin 不受影响）。
writeFileSync(
  fakeCodex,
  `@ECHO off\r\n"${process.execPath}" "${fakeBody}" %*\r\n`,
  'utf8',
);

// ── 造一个最小的宿主 ─────────────────────────────────────────────────────
const stateFile = join(workDir, 'state.json');
const registered = new Map();

const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  get(name) {
    if (name === 'sessionController') {
      return {
        inspect: async () => ({ events: [], meta: null }),
        list: async () => ({ items: [] }),
        create: async () => ({ sessionId: 'should-not-be-used' }),
        resolveAgent: async () => ({ error: { message: 'codex 后端不该建会话' } }),
        rename: async () => ({ title: 'x' }),
      };
    }
    if (name === 'agents') return { get: () => undefined };
    if (name === 'sessionTitle') return { get: () => null };
    return undefined;
  },
  inject(_deps, fn) {
    fn({
      tools: {
        register(def) {
          registered.set(def.name, def);
          return () => {};
        },
      },
      effect(fn2) {
        return fn2();
      },
    });
  },
};

const mod = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href);

function applyPlugin(config) {
  registered.clear();
  mod.apply(ctx, { stateFile, ...config });
  return registered.get('ask_advisor');
}

const callerSession = {
  id: 'session-fake-caller',
  header: { cwd: workDir },
  seq: 0,
  snapshotEvents: () => [],
};

function execCtx() {
  return {
    agent: {
      session: callerSession,
    },
  };
}

// ── 用例 ────────────────────────────────────────────────────────────────

async function main() {
  // 1. 正常路径：能把答案拿回来
  {
    process.env.FAKE_MODE = 'normal';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 20000 });
    check('工具已注册', typeof tool === 'object' && typeof tool.execute === 'function');
    const r = await tool.execute({ question: '该选 A 还是 B？' }, execCtx());
    check('正常路径 ok=true', r?.ok === true, JSON.stringify(r).slice(0, 200));
    check('正常路径拿到答案', String(r?.answer ?? '').includes('B 方案'), `answer=${r?.answer}`);
    check('没建顾问会话', r?.advisor?.backend === 'codex');
    check('带上了 usage', r?.detail?.usage?.input_tokens === 1234, JSON.stringify(r?.detail?.usage));
  }

  // 2. prompt 真的传进去了（不是只传了 question）
  {
    process.env.FAKE_MODE = 'echo';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 20000 });
    const r = await tool.execute(
      {
        question: 'QQQ 唯一标记',
        situation: 'SSS 唯一标记',
        tried: 'TTT 唯一标记',
        context: 'CCC 唯一标记',
      },
      execCtx(),
    );
    const a = String(r?.answer ?? '');
    check('prompt 含 question', a.includes('QQQ 唯一标记'), a.slice(0, 300));
    check('prompt 含 situation', a.includes('SSS 唯一标记'), a.slice(0, 300));
    check('prompt 含 tried', a.includes('TTT 唯一标记'), a.slice(0, 300));
    check('prompt 含 context', a.includes('CCC 唯一标记'), a.slice(0, 300));
  }

  // 3. 空回答必须报 ok=false，不能假装成功
  {
    process.env.FAKE_MODE = 'empty';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 20000 });
    const r = await tool.execute({ question: '空答案测试' }, execCtx());
    check('空回答 ok=false', r?.ok === false, JSON.stringify(r).slice(0, 300));
    check('空回答带提醒', typeof r?.note === 'string' && r.note.length > 0);
  }

  // 4. 什么都不输出（退出码 0）——这正是「退出码 0 不代表成功」那个坑
  {
    process.env.FAKE_MODE = 'quiet';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 20000 });
    const r = await tool.execute({ question: '静默测试' }, execCtx());
    check('静默退出 ok=false（不因 exitCode=0 判成功）', r?.ok === false, JSON.stringify(r).slice(0, 300));
    check('静默退出暴露 exitCode', r?.detail?.exitCode === 0, JSON.stringify(r?.detail));
  }

  // 5. 超时必须按时返回，不能挂住
  {
    process.env.FAKE_MODE = 'slow';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 1500 });
    const t0 = Date.now();
    const r = await tool.execute({ question: '超时测试' }, execCtx());
    const spent = Date.now() - t0;
    check('超时能返回', spent < 12000, `spent=${spent}ms`);
    check('超时 ok=false', r?.ok === false);
    check('超时标记 timedOut', r?.timedOut === true, JSON.stringify(r).slice(0, 200));
  }

  // 6. 可执行文件不存在时要报错，而不是挂住或假装成功
  {
    process.env.FAKE_MODE = 'normal';
    const tool = applyPlugin({
      backend: 'codex',
      codexPath: join(workDir, 'definitely-not-here.exe'),
      waitMs: 5000,
    });
    const r = await tool.execute({ question: '找不到程序' }, execCtx());
    check('程序不存在 ok=false', r?.ok === false, JSON.stringify(r).slice(0, 300));
  }

  // 7. 默认后端仍然是 session（不能因为加了 codex 就把老行为改掉）
  {
    const tool = applyPlugin({});
    const r = await tool.execute({ question: '默认后端' }, execCtx());
    check('默认后端不是 codex', r?.advisor?.backend !== 'codex', JSON.stringify(r).slice(0, 300));
  }

  // 8. 咨询次数会被记下来（用于 advisor_status）
  {
    process.env.FAKE_MODE = 'normal';
    const tool = applyPlugin({ backend: 'codex', codexPath: fakeCodex, waitMs: 20000 });
    await tool.execute({ question: '第一次' }, execCtx());
    await tool.execute({ question: '第二次' }, execCtx());

    const status = registered.get('advisor_status');
    const s = await status.execute({}, execCtx());
    const mine = Array.isArray(s?.advisors) ? s.advisors : [];
    check('advisor_status 能看到 codex 槽位', mine.length > 0, JSON.stringify(s).slice(0, 400));
    check('咨询次数累计', Number(mine[0]?.consults) === 2, JSON.stringify(mine[0]));
  }

  // ── 收尾 ──
  console.log(`\nCODEX-BACKEND: ${fail === 0 ? 'PASS' : 'FAIL'}  ${pass}/${pass + fail}`);
  if (fail > 0) {
    for (const f of failures) console.log(`  ✗ ${f}`);
  }
  try {
    if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响结论 */
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('测试崩溃：', error);
  process.exit(1);
});
