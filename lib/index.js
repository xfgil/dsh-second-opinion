/**
 * dsh-second-opinion / index.js
 *
 * 跨会话「第二意见」：一个会话卡住时，把问题连同它自己的判断交给另一个
 * 独立会话单独思考，把方案拿回来。
 *
 * ## 为什么是同步的（这是本插件的设计核心）
 *
 * 宿主其实已经提供了一条更省事的思路：把问题投递给顾问会话，让它跑完，
 * 再把答案投递回来。那条路走不通，因为**跨会话回传需要唤醒一个已经闲置的
 * 会话**，而宿主只给了两条唤起通道，都不合用：
 *
 *   - `sessionController.prompt` 能自动 resume + 唤醒，但它把消息来源硬编码
 *     成 `kind: "user"`（`@deepseek-ai/dsh-api-session-controller` 内
 *     `const source = { kind: "user", rpcId: request.requestId, ... }`），
 *     用它回传，求助方看到的是**「用户本人发言」**——冒充用户，不可接受；
 *   - `send_message` 走的是父子的 `agent-message` 正规来源，但被授权档位
 *     限制在父子链上，够不着「任意两个平级会话」。
 *
 * 所以这里改走**同步咨询**：求助方在自己的工具调用里等顾问会话跑完，答案
 * 直接作为**工具结果**回到求助方手里。工具结果天然属于发出调用的那个会话，
 * 根本不需要任何跨会话投递，也就绕开了上面两条限制，而且不冒充任何人。
 *
 * 代价是求助方在等待期间是阻塞的——这对「我卡住了，请独立想一遍」正是想要
 * 的语义：它本来就该停下来等一个外部判断，而不是一边打转一边等。
 *
 * ## 顾问是按求助会话分的，不是全局共用一个
 *
 * 早期版本全局只养一个顾问，所有会话的问题都倒进同一份历史。那样有两个
 * 毛病：不同会话的上下文互相干扰；而且顾问会话在侧栏里看不出是在辅助谁。
 *
 * 现在改成**每个求助会话各养自己的顾问**（`state.advisors[求助方 id].slots[]`），
 * 没求助过的会话不建顾问。同一个会话想要**第二个**独立的第二意见（比如觉得
 * 第一轮顾问也被带偏了），把 `advisor` 参数写成 2，插件会另建一个独立会话。
 *
 * 顾问会话的标题由插件写入：`辅助` + 求助会话标题前三字（第二个起加槽位号），
 * 走宿主的 `sessionController.rename`。这条路径会把标题来源钉成 `user`，
 * 之后不会再被自动标题生成覆盖——正是我们要的效果。
 *
 * ## 触发方式（双路线）
 *
 *   1. **A 自己判断卡住了** → 直接调用 `ask_advisor` 工具。
 *   2. **用户说一声「卡住了」** → 用户的话进到 A 的上下文，A 同样调这个工具。
 *
 * 插件不做行为流监听。理由见 README：打转当下每一步都像在推进，站在里面的
 * 那个会话识别不出自己在打转；真要做被动检测，得另写一个站在外面读会话日志
 * 的观察者，那是另一个插件的事。
 *
 * ## 三条硬约束（都是踩过的坑）
 *
 *   - **绝不阻断对话**：工具内部整段 try/catch，出错返回错误对象而不是抛。
 *   - **同一顾问槽位必须串行**：同一个槽位被并发咨询时（同一会话的两处工具
 *     调用、或它派生的子代理），后者的答案边界会和前者重叠，导致读到别人的
 *     回答。用 per-advisor 的 Promise 链排队。
 *   - **绝不导出 Config schema**：profile 侧解析不到 schemastery，导出非
 *     schema 对象会让 loader 投影 config 时报错（dsh-onebot-guard 的教训）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  ADVISOR_INTRO,
  advisorTitle,
  buildConsultPrompt,
  extractAnswer,
  clamp,
  humanGap,
  summarizeSession,
  renderPrincipalReport,
  renderNotes,
} from './compose.js';

export const name = 'second-opinion';

/**
 * 顾问会话、会话控制器、agent 服务都是宿主自带能力，缺失时工具会如实报错，
 * 所以放进 `ctx.inject` 而不是硬依赖声明。
 */
export const inject = [];

const DEFAULTS = {
  /** 总开关。关掉后不注册任何工具。 */
  enabled: true,
  /** 单次咨询等待顾问的上限（毫秒）。超时不杀顾问，只是求助方这边放弃等待。 */
  waitMs: 10 * 60 * 1000,
  /** 顾问会话的工作目录；空则跟随求助方会话的 cwd（推荐，顾问才看得到同一批文件）。 */
  cwd: '',
  /** 传给顾问的提示词上限（字符）。 */
  maxPromptChars: 20000,
  /** 返回给求助方的答案上限（字符）。 */
  maxAnswerChars: 12000,
  /** 状态文件；空则用 `$DSH_HOME/second-opinion/state.json`。 */
  stateFile: '',
  /** 顾问会话标题的前缀，后面接求助会话标题的前三字。 */
  advisorLabel: '辅助',
  /** 一个求助会话最多能有几个顾问槽位。 */
  maxAdvisors: 9,
  /** 顾问实况里最多列几次最近的工具调用。 */
  maxWatchedTools: 12,
  /** 实况报告的字符上限。 */
  maxReportChars: 12000,
  /** 一个会话最多积压几条未读的顾问便条（超出丢最旧的）。 */
  maxNotes: 5,
  /** 便条正文的字符上限。 */
  maxNoteChars: 4000,

  /**
   * 顾问后端：`session` = 原来的 DSH 会话（默认，行为不变）；
   * `codex` = 调本机 codex CLI 一次性回答（2026-12-04 白开水要求，换真·独立视角）。
   */
  backend: 'session',
  /** codex 可执行文件；空则用 PATH 里的 `codex`。 */
  codexPath: '',
  /** codex 的沙箱级别。顾问只答题不改文件，默认只读。 */
  codexSandbox: 'read-only',
  /** 传给 codex 的工作目录（影响它读文件的根）。空则跟随求助方 cwd。 */
  codexCwd: '',
};

const TOOL_NAME = 'ask_advisor';
const STATUS_TOOL_NAME = 'advisor_status';
const WATCH_TOOL_NAME = 'advisor_watch';
const NOTE_TOOL_NAME = 'advisor_note';
const STATE_VERSION = 3;

/**
 * 可选的加载期诊断。
 *
 * 默认静默：`ctx.logger` 才是正式通道，不该在每次加载时都往磁盘写文件。
 * 需要盯「插件加载到哪一步」这类启动期时序时，设
 * `DSH_SECOND_OPINION_DEBUG=1`，才会往 `$DSH_HOME/second-opinion/diag.log`
 * 追加一行。
 */
function diag(message) {
  if (!process.env.DSH_SECOND_OPINION_DEBUG) return;
  try {
    const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'second-opinion', 'diag.log');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${new Date().toISOString()} ${message}\n`, { flag: 'a' });
  } catch {
    /* 诊断本身绝不能影响加载 */
  }
}

export function apply(ctx, rawConfig = {}) {
  diag('apply-enter');
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) };
  if (config.enabled === false) return;

  const stateFile = String(config.stateFile || '') || defaultStateFile();
  const state = loadState(stateFile);
  const maxAdvisors = Math.max(1, Math.min(Math.floor(Number(config.maxAdvisors) || DEFAULTS.maxAdvisors), 99));

  /** 同一顾问的咨询排队，避免答案边界互相污染。 */
  const queues = new Map();

  migrate(state);

  function log(level, message, extra) {
    const logger = ctx.logger;
    if (logger && typeof logger[level] === 'function') {
      if (extra === undefined) logger[level](`[second-opinion] ${message}`);
      else logger[level](`[second-opinion] ${message}`, extra);
      return;
    }
    if (level === 'error') console.error(`[second-opinion] ${message}`, extra ?? '');
  }

  function persist() {
    try {
      state.version = STATE_VERSION;
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    } catch (error) {
      log('warn', `状态写入失败（不影响本次咨询）：${describe(error)}`);
    }
  }

  /** 某个求助会话的顾问档案；`create` 为真时不存在就建一个。 */
  function advisorEntry(callerId, create = false) {
    const entry = state.advisors[callerId];
    if (entry && typeof entry === 'object') {
      if (!Array.isArray(entry.slots)) entry.slots = [];
      // 便条队列是 v3 加的；老状态文件里没有，补成空数组而不是 undefined，
      // 省得每个读到它的地方都得再判一次。
      if (!Array.isArray(entry.notes)) entry.notes = [];
      return entry;
    }
    if (!create) return null;
    const fresh = { createdAt: Date.now(), title: '', slots: [], notes: [] };
    state.advisors[callerId] = fresh;
    return fresh;
  }

  /** 某个求助会话的第 slot 个顾问槽位；`create` 为真时不存在就占一个。 */
  function advisorSlot(callerId, slot, create = false) {
    const entry = advisorEntry(callerId, create);
    if (!entry) return null;
    let record = entry.slots[slot - 1];
    if ((!record || typeof record !== 'object') && create) {
      record = { sessionId: '', title: null, cwd: null, createdAt: 0, consults: 0, lastConsultAt: 0 };
      entry.slots[slot - 1] = record;
    }
    return record && typeof record === 'object' ? record : null;
  }

  /** 这个会话 id 是不是本插件养的顾问（用来挡住递归求助）。 */
  function isAdvisorSession(sessionId) {
    // 旧版遗留的顾问会话已经不受管（归属未知），但它仍然是顾问——照样不许它
    // 反过来求助，否则递归保护就漏了。
    if (typeof sessionId === 'string' && sessionId !== '' && state.legacyAdvisorSessionId === sessionId) return true;
    return findAdvisorOwner(sessionId) !== null;
  }

  /**
   * 反查：某个会话 id 是哪个求助会话的第几号顾问？
   *
   * 顾问现在有两个方向上的活要干：**被求助**（原来那条路）和**主动帮**
   * （新的那条路）。后者要求顾问「站在外面」看住主会话，所以它必须知道
   * 自己看的是谁——而这个映射本来就存在状态文件里（`advisors[求助方].slots[]`），
   * 不用另开一份记录，也就不会出现两份记录对不上的情况。
   *
   * @param {string} sessionId 候选顾问会话 id。
   * @returns {{callerId: string, slot: number, record: object} | null}
   */
  function findAdvisorOwner(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    for (const [callerId, entry] of Object.entries(state.advisors)) {
      if (!entry || !Array.isArray(entry.slots)) continue;
      for (let index = 0; index < entry.slots.length; index += 1) {
        const record = entry.slots[index];
        if (record && typeof record === 'object' && record.sessionId === sessionId) {
          return { callerId, slot: index + 1, record };
        }
      }
    }
    return null;
  }

  /**
   * 读一个会话的实况：事件流 + 运行状态 + 标题 + 目录。
   *
   * 走 `sessionController.inspect`——它的注释明确写着 *without activating its
   * Agent*：会话已附加时直接返回内存里的实时快照，冷会话则读持久化，两种情况
   * 都**不会 resume、不会唤醒、不会往对方的日志里写任何东西**。这正是「不打断
   * 主会话思考」这个前提的技术保障。
   *
   * 运行状态单独从 `list()` 拿（`inspect` 不返回它；`running` 的实现在宿主里
   * 就是 `agents.get(id)?.status === 'running'`）。`list()` 也注释了不 resume
   * Agent。拿不到时留 null，报告里如实写「未知」，不猜。
   *
   * @param {object} controller `sessionController` 服务。
   * @param {string} sessionId 目标会话。
   * @returns {Promise<{events: Array<object>, meta: object}>}
   */
  async function readSession(controller, sessionId) {
    const inspected = await controller.inspect(sessionId);
    const events = Array.isArray(inspected?.events) ? inspected.events : [];
    const meta = {
      sessionId,
      header: inspected?.meta ?? null,
      cwd: typeof inspected?.meta?.cwd === 'string' ? inspected.meta.cwd : null,
      title: null,
      running: null,
    };

    try {
      const listed = await controller.list({});
      const items = Array.isArray(listed?.items) ? listed.items : [];
      const row = items.find((item) => item && item.sessionId === sessionId);
      if (row) {
        meta.running = row.running === true;
        if (typeof row.cwd === 'string' && meta.cwd === null) meta.cwd = row.cwd;
      }
    } catch (error) {
      diag(`list-threw ${error?.message ?? error}`);
    }

    try {
      const agents = ctx.get('agents');
      const live = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
      const snapshot = ctx.get('sessionTitle')?.get(live?.session);
      if (snapshot && typeof snapshot.title === 'string') meta.title = snapshot.title;
    } catch (error) {
      diag(`title-threw ${error?.message ?? error}`);
    }

    return { events, meta };
  }

  /** 把未读便条取出来并标记已读（消费式：看过就不再重复塞）。 */
  function takeNotes(callerId) {
    const entry = state.advisors[callerId];
    if (!entry || !Array.isArray(entry.notes) || entry.notes.length === 0) return [];
    const taken = entry.notes.slice();
    entry.notes = [];
    persist();
    return taken;
  }

  /**
   * 读求助会话的标题，用作顾问标题的来源。
   *
   * 标题由宿主的 sessionTitle 服务从会话日志里折叠出来（`ctx.get('sessionTitle').get(session)`）。
   * 新会话还没起标题时回退成会话 id 里的 uuid 前几位——总比标题空着强，
   * 至少还能分辨是谁的顾问。
   */
  function callerTitle(session, callerId) {
    try {
      const snapshot = ctx.get('sessionTitle')?.get(session);
      const title = snapshot && typeof snapshot.title === 'string' ? snapshot.title.trim() : '';
      if (title !== '') return title;
    } catch (error) {
      diag(`callerTitle-threw ${error?.message ?? error}`);
    }
    const id = String(callerId ?? '');
    return id.startsWith('session-') ? id.slice('session-'.length) : id;
  }

  /**
   * 给顾问会话起名：`辅助` + 求助会话标题前三字（第二起加槽位号）。
   *
   * 命名失败不影响咨询本身，所以只 warn。宿主太旧没有 rename 时直接跳过。
   */
  async function nameAdvisor(controller, sessionId, title, slot) {
    if (typeof controller.rename !== 'function') return null;
    const wanted = advisorTitle(title, slot, String(config.advisorLabel || DEFAULTS.advisorLabel));
    try {
      const renamed = await controller.rename({ sessionId, title: wanted });
      return renamed && typeof renamed.title === 'string' && renamed.title !== '' ? renamed.title : wanted;
    } catch (error) {
      log('warn', `顾问会话命名失败（不影响咨询）：${describe(error)}`);
      return null;
    }
  }

  /**
   * 取得某个求助会话在当前槽位上的活 Agent，必要时创建。
   *
   * `resolveAgent` 已经处理了「已活则直接返回 / 已持久化则 resume」两种情况，
   * 所以这里只需要负责「完全没有」时的创建。
   *
   * @param {string} callerId 求助方会话 id。
   * @param {string} title 求助会话标题（用于给顾问命名）。
   * @param {string} cwd 顾问会话的工作目录。
   * @param {number} slot 顾问槽位，从 1 开始。
   * @returns {Promise<{agent: object, record: object}>}
   */
  async function ensureAdvisor(callerId, title, cwd, slot) {
    const controller = ctx.get('sessionController');
    if (!controller) throw new Error('sessionController 不可用（宿主版本过旧？）');

    const existing = advisorSlot(callerId, slot, false);
    if (existing && typeof existing.sessionId === 'string' && existing.sessionId !== '') {
      const resolved = await controller.resolveAgent(existing.sessionId);
      // resolveAgent 返回 { agent } | { error } 的联合类型，必须显式判 error，
      // 不能只看有没有 agent——否则失败会被当成成功，后面的调用全崩。
      if (resolved && !('error' in resolved) && resolved.agent) {
        // 顾问的工作目录跟随求助方而非固定值，否则换了工作区就看错文件。
        //
        // 名字也要顺手续一次：求助会话的标题是自动生成、会变的（首轮跑完才
        // 起标题），只在创建时命名的话，顾问名会永远停在创建那一刻的旧值。
        // 只有名字确实不同才写，避免每次咨询都往会话日志里塞一条 title 事件。
        const wanted = advisorTitle(title, slot, String(config.advisorLabel || DEFAULTS.advisorLabel));
        if (existing.title !== wanted) {
          existing.title = await nameAdvisor(controller, existing.sessionId, title, slot);
          if (existing.title !== null) persist();
        }
        return { agent: resolved.agent, record: existing };
      }
      log('warn', `顾问会话 ${existing.sessionId} 无法恢复，重新创建一个`);
      existing.sessionId = '';
    }

    const created = await controller.create(cwd ? { cwd } : {});
    const sessionId = created?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('创建顾问会话失败：宿主没有返回 sessionId');
    }

    const entry = advisorEntry(callerId, true);
    entry.title = String(title ?? '');
    const record = advisorSlot(callerId, slot, true);
    record.sessionId = sessionId;
    record.cwd = cwd || null;
    record.createdAt = Date.now();
    record.consults = 0;
    record.lastConsultAt = 0;
    record.title = null;
    persist();

    const resolved = await controller.resolveAgent(sessionId);
    if (!resolved || 'error' in resolved || !resolved.agent) {
      const reason =
        resolved && 'error' in resolved
          ? resolved.error?.message ?? resolved.error?.code ?? '未知原因'
          : '宿主未返回 agent';
      throw new Error(`创建后无法取得顾问会话 ${sessionId}：${reason}`);
    }

    record.title = await nameAdvisor(controller, sessionId, title, slot);
    persist();

    // 自我介绍只发一次：顾问会话需要知道自己的角色与边界。
    const agent = resolved.agent;
    try {
      agent.followup(buildUserMessage(ADVISOR_INTRO, 'second-opinion-intro'));
      await agent.whenIdle();
    } catch (error) {
      log('warn', `顾问自我介绍发送失败（继续咨询）：${describe(error)}`);
    }
    log('info', `已为会话 ${callerId} 创建顾问会话 ${sessionId}（槽位 ${slot}，标题 ${record.title ?? '未命名'}）`);
    return { agent, record };
  }

  /**
   * 向顾问提一次问，等它答完，取回答案正文。
   *
   * 同步等待是本插件能工作的前提：答案作为工具结果回到求助方，不经过任何
   * 跨会话投递，因此不需要唤醒闲置会话、也不冒充用户发言。
   *
   * @param {object} agent 顾问会话的 Agent。
   * @param {string} prompt 提示词全文。
   * @param {number} waitMs 等待上限。
   * @returns {Promise<{answer: string, elapsedMs: number, timedOut: boolean}>}
   */
  async function consult(agent, prompt, waitMs) {
    // 上一次咨询若是超时放弃的，顾问可能还在跑。必须先等它收尾，否则这次取出
    // 的事件区间会混进上一次回答的尾巴，答案就串了。
    await settleBefore(agent, waitMs);

    // 边界必须在投递**之前**取：之后任何新增事件都属于本次咨询。
    const boundary = agent.session.seq;
    const startedAt = Date.now();
    agent.followup(buildUserMessage(prompt, 'second-opinion-request'));

    const timedOut = await waitIdle(agent, waitMs);
    const events = agent.session.snapshotEvents(boundary);
    const answer = extractAnswer(events);
    return { answer, elapsedMs: Date.now() - startedAt, timedOut };
  }

  /** 某次咨询成功后记一笔（codex 后端没有会话，只留统计，不落 sessionId）。 */
  function recordConsult(callerId, slot) {
    try {
      const record = advisorSlot(callerId, slot, true);
      if (!record) return;
      record.consults = (Number(record.consults) || 0) + 1;
      record.lastConsultAt = Date.now();
      if (!record.createdAt) record.createdAt = Date.now();
      persist();
    } catch (error) {
      log('warn', `记录咨询次数失败（不影响本次结果）：${describe(error)}`);
    }
  }

  // ── codex 后端（2026-12-04）──────────────────────────────────────────
  //
  // 为什么要有这一条：原来的顾问是**另一个 DSH 会话**，跟我用同一套系统提示词、
  // 同一个模型。它当然能指出我的错误，但同源的东西犯的错往往也同源——真正
  // 缺的是「换一个脑子」。codex 走的是另一家模型，这个同质性问题才消失。
  //
  // 三件事跟会话版不一样，必须说清楚，而不是假装还能做：
  //   1. 没有持续观察（advisor_watch）——它答完就退出了，没有「在旁边看着」这回事
  //   2. 没有便条（advisor_note）——同上，它没有能留下东西的实体
  //   3. 上下文不积累——每次都是新进程，好处是干净，坏处是它记不住上次的判断
  //
  // key 的处理：不写进任何配置文件，运行时读 `~/.dsh/.credentials.yaml` 的
  // GAL_API_KEY 注入**子进程环境变量**。这个文件本来就存在、权限 0600，
  // 插件只是读它，不复制、不落盘。
  const CODEX_SANDBOX_LEVELS = new Set(['read-only', 'workspace-write', 'danger-full-access']);

  /** 从凭据文件里取 key；读不到返回 null，由调用方决定怎么报错。 */
  function readCredentialKey() {
    try {
      const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml');
      const text = readFileSync(file, 'utf8');
      const m = /GAL_API_KEY:\s*(\S+)/.exec(text);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  /**
   * 跑一次 codex，拿回它的最终回答。
   *
   * 实测踩过的坑，都在这几行里：
   *   - **prompt 走 stdin，不走命令行参数**。Windows 上 codex 是 `.cmd` 包装，
   *     spawn 必须开 shell，而 shell:true 时 Node 只拼字符串、不转义
   *     （还附带 DEP0190 警告）。prompt 里有空格、中文、引号，拼进去必碎。
   *     `codex exec` 支持 prompt 位置写 `-` 表示「从 stdin 读」，正好绕开。
   *     2026-12-04 实测：拼接方式连「这是 codex 的回答」这种句子都拿不回来。
   *   - 选项必须在 prompt 之前（stdin 模式下 prompt 就是那个 `-`，放最后）
   *   - `--json` 是 JSONL，最后一个 agent_message 才是答案
   *   - **沙箱拒绝时退出码仍是 0**，所以不能用 exit code 判断成败，
   *     得看有没有拿到非空回答（这点很重要，别改成看 exitCode）
   *
   * @param {string} prompt 完整提示词。
   * @param {string} cwd 工作目录。
   * @param {number} waitMs 等待上限。
   * @returns {Promise<{answer: string, elapsedMs: number, timedOut: boolean, detail: object}>}
   */
  async function consultCodex(prompt, cwd, waitMs) {
    const startedAt = Date.now();
    const bin = String(config.codexPath || '').trim() || 'codex';
    const sandbox = CODEX_SANDBOX_LEVELS.has(String(config.codexSandbox))
      ? String(config.codexSandbox)
      : 'read-only';

    const args = ['exec'];
    if (cwd) args.push('-C', cwd);
    // `-` 放最后：它表示 prompt 从 stdin 读，同时把选项和 prompt 分开了。
    args.push('--skip-git-repo-check', '--json', '-s', sandbox, '-');

    // key 优先用环境里现成的，没有才去读凭据文件。绝不写回任何地方。
    const env = { ...process.env };
    if (!env.XINGCHI_API_KEY) {
      const key = readCredentialKey();
      if (key) env.XINGCHI_API_KEY = key;
    }

    return await new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd: cwd || process.cwd(),
        env,
        // Windows 上 codex 是 .cmd 包装，必须走 shell。prompt 已改走 stdin，
        // 所以这里拼的只有固定参数，没有用户内容。
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let out = '';
      let err = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          /* 杀不掉也没关系，下面按超时返回 */
        }
        resolve({
          answer: '',
          elapsedMs: Date.now() - startedAt,
          timedOut: true,
          detail: { timedOut: true, stderrTail: err.slice(-800) },
        });
      }, waitMs);
      timer.unref?.();

      child.stdout.on('data', (d) => {
        out += d.toString();
      });
      child.stderr.on('data', (d) => {
        err += d.toString();
      });

      // prompt 从 stdin 送进去，然后立刻 end —— 既传了内容，也不会让 codex
      // 停在 `Reading additional input from stdin...`。
      try {
        child.stdin.write(prompt ?? '');
        child.stdin.end();
      } catch (error) {
        err += `\n[stdin write failed] ${describe(error)}`;
      }

      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          answer: '',
          elapsedMs: Date.now() - startedAt,
          timedOut: false,
          detail: { spawnError: describe(e), stderrTail: err.slice(-800) },
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        let answer = '';
        let threadId = null;
        let usage = null;
        for (const line of out.split('\n')) {
          const t = line.trim();
          if (!t.startsWith('{')) continue;
          let ev;
          try {
            ev = JSON.parse(t);
          } catch {
            continue;
          }
          if (ev.type === 'thread.started') threadId = ev.thread_id ?? null;
          if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
            answer = String(ev.item.text ?? '');
          }
          if (ev.type === 'turn.completed') usage = ev.usage ?? null;
        }

        resolve({
          answer: answer.trim(),
          elapsedMs: Date.now() - startedAt,
          timedOut: false,
          // exitCode 只作为参考放进 detail：沙箱拒绝时它仍然是 0，别用它判成败。
          detail: { exitCode: code, threadId, usage, stderrTail: err.slice(-800) },
        });
      });
    });
  }

  /**
   * 等顾问结束当前这一轮；返回是否等到了（true = 超时仍未结束）。
   *
   * 为什么不能只 `await agent.whenIdle()`：宿主 `wakeDriver` 在 agent 已经
   * 不是 idle 时**直接 return，不新建 activityDone**（`dsh-agent-loop`
   * `wakeDriver()` 开头 `if (this.phase.kind !== "idle") { ... return; }`）。
   * 那种情况下 `whenIdle()` 解析的是**上一轮**的 promise，会在本轮的答案
   * 产生之前就返回，令我们读到空结果。所以这里以 `agent.status` 为准做轮询，
   * `whenIdle()` 只作为加速用的信号。
   */
  async function waitIdle(agent, ms) {
    const deadline = Date.now() + ms;
    for (;;) {
      const remain = deadline - Date.now();
      if (remain <= 0) return agent.status === 'running';
      // 短 tick 兜底：即使 whenIdle() 因上述原因提前解析，也很快会重查状态。
      await Promise.race([
        agent.whenIdle(),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.min(remain, 250));
          timer.unref?.();
        }),
      ]);
      if (agent.status !== 'running') return false;
    }
  }

  /**
   * 等上一次遗留的咨询收尾。
   *
   * 只在顾问确实还在跑时才等，且给一个不长的上限——等待本身不是目的，
   * 目的是让本次取到的边界干净。等不到就让上层照常走（答案可能含上一次的
   * 尾巴，但至少不会永久卡死）。
   */
  async function settleBefore(agent, waitMs) {
    if (agent.status !== 'running') return;
    log('info', '顾问仍在处理上一次咨询，先等它收尾再提问');
    const settled = !(await waitIdle(agent, Math.min(waitMs, 60_000)));
    if (!settled) log('warn', '顾问上一轮仍未结束，本次答案可能包含其残留输出');
  }

  /** 把一次咨询排进对应顾问的串行队列。 */
  function enqueue(advisorId, task) {
    const previous = queues.get(advisorId) ?? Promise.resolve();
    const next = previous.then(task, task);
    // 队列本身不携带失败：失败在 task 内部已经转成了返回值。
    queues.set(
      advisorId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** 顾问槽位的描述对象（`advisor_status` 用）。 */
  function describeSlot(callerId, index, record) {
    const agents = ctx.get('agents');
    const liveAgent = typeof agents?.get === 'function' && record.sessionId ? agents.get(record.sessionId) : undefined;
    const liveCwd = liveAgent && typeof liveAgent.session?.header?.cwd === 'string' ? liveAgent.session.header.cwd : null;
    return {
      slot: index + 1,
      sessionId: record.sessionId || null,
      title: record.title ?? null,
      callerSessionId: callerId,
      cwd: liveCwd ?? (typeof record.cwd === 'string' ? record.cwd : null),
      live: Boolean(liveAgent),
      consults: Number(record.consults) || 0,
      lastConsultAt: record.lastConsultAt ? new Date(record.lastConsultAt).toISOString() : null,
      createdAt: record.createdAt ? new Date(record.createdAt).toISOString() : null,
    };
  }

  ctx.inject(['tools'], (toolCtx) => {
    diag(`inject-tools-fired hasRegister=${typeof toolCtx?.tools?.register}`);
    toolCtx.effect(
      () => {
        diag('effect-ask_advisor-fired');
        let disposer;
        try {
          disposer = toolCtx.tools.register({
          name: TOOL_NAME,
          description:
            '把一个卡住的问题交给独立的「第二意见」顾问会话单独思考，拿回它的判断和方案。' +
            '适用于：你反复试错、来回修改同一处却进展不顺；同一个错误以不同形式反复出现；' +
            '或用户提示你「卡住了」「换个思路」的时候。' +
            '顾问看不到你的对话记录，只有你在这里写给它的内容——所以 situation/tried/context 要写全。' +
            '每个会话有自己专属的顾问，由插件自动创建并复用，不需要用户介入。',
          // parameters 必须是**完整 JSON Schema**，不能写 defineTool() 那套扁平
          // 属性映射。宿主 register() 只校验 output.schema，对 parameters 不做
          // 任何编译（见 @deepseek-ai/dsh-tools 的 register 实现）——扁平写法会
          // 被原样透传给上游，触发 invalid_function_parameters / code 11129
          // （「工具定义不合规，请新建任务重试」）。2026-10-14 实测踩坑。
          // 另外 required 只能出现在对象层（数组形式），不能写在单个属性里。
          parameters: {
            type: 'object',
            properties: {
              question: {
                type: 'string',
                description: '你要顾问回答的具体问题。写成一个明确的问句，而不是「帮帮我」。',
              },
              situation: {
                type: 'string',
                description: '你卡在哪：正在做什么、期望什么、实际发生什么。',
              },
              tried: {
                type: 'string',
                description: '你已经试过哪些做法、各自为什么不行。这段最有价值：它让顾问不必重复你的死路。',
              },
              context: {
                type: 'string',
                description: '相关上下文原文：文件路径、代码片段、报错信息。顾问会自己读文件，但描述能省它一轮。',
              },
              advisor: {
                type: 'integer',
                description:
                  '用第几个顾问（默认 1）。想让同一个问题由另一个完全独立的会话再想一遍时传 2、3……' +
                  '每个槽位是一个独立的顾问会话，互不知道对方的存在。',
              },
            },
            required: ['question'],
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
            ],
          },
          // 咨询会串行排队，并发调用同一顾问只会互相等待，所以按不安全处理。
          isConcurrencySafe: () => false,
          execute: async (args, exec) => {
            const self = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null;
            if (self === null) return { error: 'no session in scope' };

            const question = String(args?.question ?? '').trim();
            if (question === '') return { error: 'question is required' };

            // 防止顾问自己求助自己形成递归（任何槽位的顾问都算）。
            if (isAdvisorSession(self)) {
              return { error: '顾问会话不能调用 ask_advisor（会递归）。请直接给出你的判断。' };
            }

            const slot = normalizeSlot(args?.advisor, maxAdvisors);
            const cwd = String(config.cwd || '') || String(exec?.agent?.session?.header?.cwd ?? '') || process.cwd();
            const waitMs = Math.max(1000, Number(config.waitMs) || DEFAULTS.waitMs);

            try {
              const title = callerTitle(exec?.agent?.session, self);
              const backend = String(config.backend || 'session');

              // ── codex 后端：一次性问答，不建顾问会话 ──────────────────
              if (backend === 'codex') {
                const advisorCwd = String(config.codexCwd || '').trim() || cwd;
                const prompt = buildConsultPrompt(
                  {
                    from: self,
                    cwd,
                    advisorCwd,
                    situation: args?.situation,
                    tried: args?.tried,
                    context: args?.context,
                    question,
                  },
                  Math.max(500, Number(config.maxPromptChars) || DEFAULTS.maxPromptChars),
                );

                // 同一个槽位串行：宿主虽然有 isConcurrencySafe=false，但那只管
                // 单会话内的并发；不同会话同时问同一个 codex 槽位时仍会并行起进程，
                // 排队更省资源也更好读日志。
                const result = await enqueue(`codex:${self}:${slot}`, () =>
                  consultCodex(prompt, advisorCwd, waitMs),
                );
                const notes = renderNotes(takeNotes(self), Date.now());
                const advisorInfo = { backend: 'codex', cwd: advisorCwd, slot };

                if (result.answer === '') {
                  return {
                    ok: false,
                    advisor: advisorInfo,
                    elapsedMs: result.elapsedMs,
                    timedOut: result.timedOut,
                    notes: notes === '' ? null : notes,
                    note: result.timedOut
                      ? `codex 在 ${Math.round(waitMs / 1000)} 秒内没有答完，已中止这一次等待（进程已结束）。`
                      : 'codex 跑完了但没留下回答。看 detail.stderrTail 和 detail.exitCode——注意退出码 0 不代表成功。',
                    detail: result.detail,
                  };
                }

                recordConsult(self, slot);
                return {
                  ok: true,
                  advisor: advisorInfo,
                  elapsedMs: result.elapsedMs,
                  timedOut: result.timedOut,
                  notes: notes === '' ? null : notes,
                  answer: clamp(result.answer, Math.max(200, Number(config.maxAnswerChars) || DEFAULTS.maxAnswerChars)),
                  detail: result.detail,
                };
              }

              // ── session 后端（原来的做法，未改动）─────────────────────
              const { agent, record } = await ensureAdvisor(self, title, cwd, slot);
              const advisorId = typeof agent.session?.id === 'string' ? agent.session.id : record.sessionId;
              const advisorCwd = String(agent.session?.header?.cwd ?? '');

              // 提示词要在拿到顾问之后才组装：只有那时才知道顾问的实际目录，
              // 而两个目录不一致时必须写进去（否则相对路径会被解析到别处）。
              const prompt = buildConsultPrompt(
                {
                  from: self,
                  cwd,
                  advisorCwd,
                  situation: args?.situation,
                  tried: args?.tried,
                  context: args?.context,
                  question,
                },
                Math.max(500, Number(config.maxPromptChars) || DEFAULTS.maxPromptChars),
              );

              const result = await enqueue(advisorId, () => consult(agent, prompt, waitMs));
              record.consults = (Number(record.consults) || 0) + 1;
              record.lastConsultAt = Date.now();
              persist();

              const advisorInfo = { sessionId: advisorId, title: record.title ?? null, slot, cwd };

              // 顾问可能在旁观察时留了便条（`advisor_note`）。趁这次调用顺带
              // 取走：主会话主动求助的时刻，正是它最该看到那些便条的时候。
              // 取走即清空，避免每次调用都把同一条旧便条重复塞进上下文。
              const notes = renderNotes(takeNotes(self), Date.now());

              if (result.answer === '') {
                return {
                  ok: false,
                  advisor: advisorInfo,
                  elapsedMs: result.elapsedMs,
                  timedOut: result.timedOut,
                  notes: notes === '' ? null : notes,
                  note: result.timedOut
                    ? `顾问会话在 ${Math.round(waitMs / 1000)} 秒内没有结束。它可能还在工作，你可以稍后直接查看该会话。`
                    : '顾问会话结束了这一轮但没有留下文字回答。可能是它只调用了工具就停了。',
                };
              }

              return {
                ok: true,
                advisor: advisorInfo,
                elapsedMs: result.elapsedMs,
                timedOut: result.timedOut,
                notes: notes === '' ? null : notes,
                answer: clamp(result.answer, Math.max(200, Number(config.maxAnswerChars) || DEFAULTS.maxAnswerChars)),
              };
            } catch (error) {
              log('error', `咨询失败：${describe(error)}`);
              return { ok: false, error: describe(error) };
            } finally {
              // 2026-11-08：一轮问询结束就丢弃这个槽位的记录。
              //
              // 理由（白开水原话）：顾问存在的目的就是防止上下文污染。留着它，
              // 下一次问的时候它还揣着上一轮的判断和结论——污染正好从这里进来。
              // 实测过一次：slot 1 问第二遍时返回了空回答，因为它记着上一轮、
              // 却接不上这一轮。所以不是"问完记得手动 reset"，是问完就没。
              //
              // 只把这个槽位置空，别的槽位和便条队列不动（便条是旁路观察，另算）。
              // 失败与超时也丢：那种会话已经脏了，不能留着下次接着用。
              //
              // 2026-12-04：**codex 后端跳过这一步**。它压根没有会话可污染，
              // 而这一段会把 recordConsult 刚写下的统计一起清成 null
              // （实测落盘是 "slots": [null]）。统计是 advisor_status 的唯一
              // 数据来源，清掉之后那个工具就永远看到空列表。
              if (String(config.backend || 'session') !== 'codex') {
                try {
                  const entry = state.advisors[self];
                  if (entry && Array.isArray(entry.slots)) {
                    entry.slots[slot - 1] = null;
                    persist();
                  }
                } catch (error) {
                  log('warn', `丢弃顾问记录失败（不影响本次咨询）：${describe(error)}`);
                }
              }
            }
          },
        });
        } catch (error) {
          diag(`register-ask_advisor-THREW ${error?.message ?? error}`);
          // 走正式日志通道，别再依赖上面那个按需开关。
          log('error', `注册工具 ${TOOL_NAME} 失败：${describe(error)}`);
          throw error;
        }
        diag(`register-ask_advisor-ok disposer=${typeof disposer}`);
        return disposer;
      },
      `${name}: ${TOOL_NAME}`,
    );

    toolCtx.effect(
      () =>
        toolCtx.tools.register({
          name: STATUS_TOOL_NAME,
          description:
            '查「第二意见」顾问会话的状态：本会话的顾问是哪个会话、叫什么、工作目录、累计咨询次数、最近一次咨询时间。' +
            'reset 会丢弃本会话的顾问记录（下次咨询另建一个，旧会话本身不删）；all 会列出所有会话的顾问。',
          // 同上：parameters 必须是完整 JSON Schema，扁平映射会被透传给上游。
          parameters: {
            type: 'object',
            properties: {
              reset: {
                type: 'boolean',
                description: '设为 true 则丢弃**本会话**的顾问记录，下次咨询会新建一个（不删除旧会话本身）。',
              },
              all: {
                type: 'boolean',
                description: '设为 true 则额外列出所有求助会话各自的顾问。',
              },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
            ],
          },
          isConcurrencySafe: () => true,
          execute: async (args, exec) => {
            const self = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null;
            // 注意：返回值必须**无损 JSON**——`undefined` 不是合法 JSON，宿主的
            // `output.schema` 校验会判「value is not lossless JSON」把整个工具
            // 结果判为非法（2026-10-14 实测）。所以可选字段用 null，不用 undefined。
            const dropped = [];

            if (args?.reset === true && self !== null) {
              const entry = state.advisors[self];
              if (entry && Array.isArray(entry.slots)) {
                for (const record of entry.slots) {
                  if (record && typeof record.sessionId === 'string' && record.sessionId !== '') dropped.push(record.sessionId);
                }
              }
              delete state.advisors[self];
              persist();
            }

            const mine = [];
            const entry = self !== null ? state.advisors[self] : null;
            if (entry && Array.isArray(entry.slots)) {
              entry.slots.forEach((record, index) => {
                if (record && typeof record === 'object') mine.push(describeSlot(self, index, record));
              });
            }

            const all = [];
            if (args?.all === true) {
              for (const [callerId, other] of Object.entries(state.advisors)) {
                if (!other || !Array.isArray(other.slots)) continue;
                other.slots.forEach((record, index) => {
                  if (record && typeof record === 'object') all.push(describeSlot(callerId, index, record));
                });
              }
            }

            return {
              callerSessionId: self,
              callerTitle: self !== null ? callerTitle(exec?.agent?.session, self) : null,
              advisors: mine,
              droppedAdvisorSessionIds: dropped,
              legacyAdvisorSessionId: state.legacyAdvisorSessionId ?? null,
              all: args?.all === true ? all : null,
              maxAdvisors,
              stateFile,
              // 便条也在这里取：`advisor_status` 是主会话除了求助之外唯一的
              // 入口，顾问留的话得能从这两个地方中的任何一个读到，否则就成了
              // 「顾问写了但主会话永远看不到」。同样是看过即清。
              notes: self !== null ? renderNotes(takeNotes(self), Date.now()) || null : null,
            };
          },
        }),
      `${name}: ${STATUS_TOOL_NAME}`,
    );

    // ── 顾问侧的两个工具 ────────────────────────────────────────────────
    //
    // 上面两个工具是「求助方 → 顾问」方向；下面两个是反过来的「顾问 → 主会话」
    // 方向，为的是用户可以直接跑到顾问窗里说「去看看主会话在干什么、搭把手」。
    //
    // 关键点：这两个工具**只对顾问会话开放**（用 findAdvisorOwner 反查，不是
    // 顾问就直接报错）。别的会话调它们没有意义——它们的整个语义都建立在
    // 「我是在辅助某个主会话」这个前提上；放开只会让任意会话拿到窥探别人的能力。
    toolCtx.effect(
      () =>
        toolCtx.tools.register({
          name: WATCH_TOOL_NAME,
          description:
            '（顾问专用）查看你正在辅助的那个主会话现在在干什么：在不在跑、进度停在哪一步、' +
            '距上次求助过了多久、有没有换话题、最近说过什么、最后调了哪些工具。' +
            '全程只读，不会唤醒对方、不会打断它的思考、不会往它的对话里写任何东西。' +
            '只有在你是顾问会话时才有意义；主会话来调会直接报错。',
          parameters: {
            type: 'object',
            properties: {
              detail: {
                type: 'string',
                enum: ['summary', 'tools'],
                description: 'summary（默认）给完整实况；tools 只给最近的工具调用清单。',
              },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
            ],
          },
          // 纯读，不写任何东西，并发调用彼此无影响。
          isConcurrencySafe: () => true,
          execute: async (args, exec) => {
            const self = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null;
            if (self === null) return { error: 'no session in scope' };

            const owned = findAdvisorOwner(self);
            if (!owned) {
              return {
                error:
                  '这个工具是给顾问会话用的：只有插件创建出来的顾问会话才能查看它辅助的主会话。' +
                  '如果你是需要帮助的主会话，请改用 ask_advisor。',
              };
            }

            const controller = ctx.get('sessionController');
            if (!controller || typeof controller.inspect !== 'function') {
              return { error: 'sessionController.inspect 不可用（宿主版本过旧？）' };
            }

            try {
              const { events, meta } = await readSession(controller, owned.callerId);
              const summary = summarizeSession(events, {
                now: Date.now(),
                lastConsultAt: Number(owned.record.lastConsultAt) || 0,
                toolLimit: Math.max(1, Number(config.maxWatchedTools) || DEFAULTS.maxWatchedTools),
              });

              const watchMax = Math.max(500, Number(config.maxReportChars) || DEFAULTS.maxReportChars);
              const report =
                args?.detail === 'tools'
                  ? clamp(
                      [
                        `【主会话 ${owned.callerId} 最近的工具调用】共 ${summary.toolCount} 次，这里是最后 ${summary.tools.length} 次：`,
                        ...summary.tools.map((tool) => {
                          const when = tool.at !== null ? `${humanGap(Date.now() - tool.at)}前 · ` : '';
                          return `- ${when}${tool.name}${tool.args ? ` ${tool.args}` : ''}`;
                        }),
                      ].join('\n'),
                      watchMax,
                    )
                  : renderPrincipalReport(summary, { ...meta, title: meta.title }, watchMax);

              return {
                ok: true,
                principal: {
                  sessionId: owned.callerId,
                  slot: owned.slot,
                  title: meta.title,
                  running: meta.running,
                  cwd: meta.cwd,
                  lastActivityAt: summary.lastActivityAt,
                  idleMs: summary.idleMs,
                  sinceLastConsultMs: summary.sinceLastConsultMs,
                  topicMoved: summary.topicMoved,
                },
                report,
                note: '以上是只读快照。想让主会话看到你的结论，用 advisor_note 写一条便条。',
              };
            } catch (error) {
              // 读不到就如实说：目标会话可能已被删除，或者宿主没挂 sessionQuery。
              log('warn', `读取主会话实况失败：${describe(error)}`);
              return { ok: false, error: describe(error) };
            }
          },
        }),
      `${name}: ${WATCH_TOOL_NAME}`,
    );

    toolCtx.effect(
      () =>
        toolCtx.tools.register({
          name: NOTE_TOOL_NAME,
          description:
            '（顾问专用）给你辅助的那个主会话留一条便条。主会话下次调用 ask_advisor 或 advisor_status 时，' +
            '会连同工具结果一起看到这条便条，从而知道你在旁边看着、以及你发现了什么。' +
            '便条只是留言、不会打断主会话：它不会弹窗、不会改变主会话正在进行的思考，' +
            '要等主会话自己下一次调用才会读到。写的时候把结论和依据一起写清楚——' +
            '主会话看到便条时可能已经又往前走了一段，你要让它能自己判断这条是否还适用。',
          parameters: {
            type: 'object',
            properties: {
              text: {
                type: 'string',
                description: '便条正文：你观察到了什么、建议它做什么、依据是什么。',
              },
            },
            required: ['text'],
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
            ],
          },
          isConcurrencySafe: () => true,
          execute: async (args, exec) => {
            const self = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null;
            if (self === null) return { error: 'no session in scope' };

            const owned = findAdvisorOwner(self);
            if (!owned) {
              return { error: '这个工具是给顾问会话用的：只有插件创建的顾问会话才能给主会话留便条。' };
            }

            const text = clamp(String(args?.text ?? '').trim(), Math.max(100, Number(config.maxNoteChars) || DEFAULTS.maxNoteChars));
            if (text === '') return { error: 'text is required' };

            const entry = advisorEntry(owned.callerId, true);
            entry.notes.push({ at: Date.now(), slot: owned.slot, text });
            // 便条是有上限的：一个会话长期不来读的话，队列会无限长，最终把状态
            // 文件和主会话的上下文一起撑爆。丢最旧的——它们也最可能已经过时。
            const cap = Math.max(1, Number(config.maxNotes) || DEFAULTS.maxNotes);
            while (entry.notes.length > cap) entry.notes.shift();
            persist();

            return {
              ok: true,
              deliveredTo: owned.callerId,
              pending: entry.notes.length,
              note:
                '便条已排在主会话名下。它不会立刻看到——要等它下次调用 ask_advisor / advisor_status 时才会一并读到。',
            };
          },
        }),
      `${name}: ${NOTE_TOOL_NAME}`,
    );
  });
}

/** 顾问槽位号：非数字或越界时退回 1。 */
function normalizeSlot(value, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, max);
}

/**
 * 把旧版扁平状态升级成分会话结构。
 *
 * 旧版全局只有一个 `advisorSessionId`，没有记录它辅助谁，无法归属到某个
 * 求助会话。硬塞给任何一个都是编造归属，所以只在 `legacyAdvisorSessionId`
 * 里留个痕（顾问会话本身还在，只是不再受管），然后按空表起步。
 */
function migrate(state) {
  if (!state.advisors || typeof state.advisors !== 'object') state.advisors = {};
  if (typeof state.advisorSessionId === 'string' && state.advisorSessionId !== '') {
    state.legacyAdvisorSessionId = state.advisorSessionId;
  }
  // 旧版的全局计数字段现在没有意义了（计数按槽位走）。留着它们只会让状态
  // 文件看起来像「全局只有一个顾问」，下次读的人容易误判，所以一并清掉。
  delete state.advisorSessionId;
  delete state.consults;
  delete state.lastConsultAt;
  // v3 给每个求助会话加了便条队列。存量档案补成空数组：`advisorEntry` 只在
  // 被读到时才补，而状态文件本身该是自洽的（有人手工看它时不该看到半个结构）。
  for (const entry of Object.values(state.advisors)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry.notes)) entry.notes = [];
  }
  state.version = STATE_VERSION;
  return state;
}

/**
 * 构造一条宿主可接受、且**带 id** 的 user 消息。
 *
 * id 是硬要求：宿主写入时不校验、读取时严格校验（`assertMessageEventShape`
 * 要求 `typeof message.id === 'string' && !== ''`），缺 id 的消息能顺利落盘，
 * 直到下次加载会话才整条炸掉——整个会话永久打不开。所以宁可自己补一个 uuid，
 * 也不能赌。
 *
 * @param {string} text 正文。
 * @param {string} kind 写进 source.kind 的标识，便于事后分辨来源。
 * @returns {object}
 */
function buildUserMessage(text, kind) {
  const content = [{ type: 'text', text }];
  const source = { kind, form: 'snapshot', sections: [{ name: kind, text }] };
  return deepFreeze({ id: randomUUID(), role: 'user', content, source });
}

/** 状态文件默认落在 DSH_HOME（与其它 DSH 插件一致）。 */
function defaultStateFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'second-opinion', 'state.json');
}

/**
 * 读状态。损坏时返回空表而不是让插件起不来——最坏情况只是重新建一个顾问。
 *
 * @param {string} file
 * @returns {object}
 */
function loadState(file) {
  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function describe(error) {
  if (error === null || error === undefined) return 'unknown error';
  if (typeof error === 'string') return error;
  return error.stack || error.message || String(error);
}

export default { name, apply };
