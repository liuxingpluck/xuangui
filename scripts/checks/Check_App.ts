/**
 * 积木 AI 架构与边界自检门禁总入口（纯 Bun 运行时直跑：`bun scripts/checks/Check_App.ts`）：
 * 1. 静态门禁：扫描 `src/` 全部 `.ts`/`.js` 零假桩词、全仓 `ModuleManifest` 合法性、目录隔离与禁裸 `ctx.*` 拦截；
 * 2. 总线对账：核验 `bus.CallFn` / `bus.ReadVal` / `bus.Emit` 仅访问已声明成员/事件且遵守首字母大写命名规范；
 * 3. 运行时校验：实测 20 位 ID、Bus 越权拦截、`first` 短路、按天日志落盘，并驱动 `CheckSuiteRegistry` 全量探针；
 * 4. 核心导出：`runChecks`（返回退出码 `0` 表示全部通过，`1` 表示存在门禁违例）。
 * 上游调用方：`npm run check` / CI 门禁；下游依赖：`CheckSuiteRegistry.ts`、`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as cordis from 'cordis';
import type * as fastify from 'fastify';
import * as busService from '../../src/Bus.ts';
import type * as webApiPlugin from '../../src/plugins/ch_web_api/Index.ts';
import * as modelRunnerPlugin from '../../src/plugins/model-runner/Index.ts';
import * as resourcesPlugin from '../../src/Resources.ts';
import * as tracing from '../../src/trace/Tracer.ts';
import * as sessionsPlugin from '../../src/Sessions.ts';
import * as toolsPlugin from '../../src/Tools.ts';
import type { EventDispatchMode, ModuleManifest, SessionMessage } from '../../src/types/Types.ts';
import * as checkSuiteRegistry from './CheckSuiteRegistry.ts';
import * as h from './ProbeHarness.ts';


// ======================================= 1. 静态门禁常量与源码扫描辅助 =======================================

/** 合法的事件投递语义集合。 */
const VALID_DISPATCH_MODES = new Set<EventDispatchMode>(['serial', 'first', 'emit']);

/** 合法的插件导出成员类别集合。 */
const VALID_EXPORT_KINDS = new Set<string>(['method', 'readonly']);

/** 动态定位应用源码根目录绝对路径。 */
const APP_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..', 'src');

/** 允许直接使用底层 ctx 原语的基础设施文件白名单。 */
const RAW_CTX_EXEMPT_FILES = new Set<string>([
  'Bus.ts', /** 总线显式门面本身封装 Cordis 原语 */
]);

/** 禁止业务源码以小写形式调用的公开 Bus 方法列表。 */
const LOWER_BUS_RE = new RegExp(
  '\\bbus\\.(' + [
    'mount', 'callFn', 'readVal', 'emit', 'on', 'registerManifest',
  ].join('|') + ')\\s*\\(',
  'gu',
);

/** 提取已挂载 HTTP 渠道内部的 Fastify 实例（供无端口路由 inject 自检）。 */
function resolveWebApiFastify(ctx: unknown): fastify.FastifyInstance {
  const rec = ctx as { readonly webApi?: webApiPlugin.WebApiChannel; /** 可选已挂载 HTTP 渠道服务实例 */ };
  if (rec.webApi === undefined) throw new Error('[Check_App] ctx.webApi 尚未挂载');
  return rec.webApi.getFastifyForTest();
}

/** 递归收集指定目录下全部 `.ts` 与 `.js` 源码文件路径（按路径字典序排列）。 */
function collectSourceFiles(dirPath: string): string[] {
  const collected: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) collected.push(...collectSourceFiles(fullPath));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) collected.push(fullPath);
  }
  return collected.sort();
}


/** 检查主要分区标题（建议英文 checkSectionHeaders）。文件开头和刚进入代码块时允许直接写标题。 */
function 检查分区注释(errors: string[]): void {
  const cwd = path.dirname(APP_DIR);
  const exclude = ['**/node_modules/**', '**/dist/**', '**/cache/**'];
  for (const file of fs.globSync('{src,web,scripts}/**/*.{ts,tsx,js}', { cwd, exclude })) {
    const lines = fs.readFileSync(path.join(cwd, file), 'utf8').split(/\r?\n/u);
    lines.forEach((line, i) => {
      if (!/^\s*\/\/\s*={10,}/u.test(line)) return;
      const title = /^\s*\/\/ (={20,}) .*\p{Script=Han}.* \1\s*$/u.test(line);
      const first = i < 2 || lines[i - 1].trim().endsWith('{');
      if (title && (first || (!lines[i - 1].trim() && !lines[i - 2].trim()))) return;
      errors.push('[分区注释] ' + file + ':' + String(i + 1) + ' 请用单行长等号夹中文标题，独立段前留两个空行');
    });
  }
}


/** 剥离单行与块级注释但保留换行符（保证静态扫描报错行号精确对齐）。 */
function stripCommentsKeepLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, ' '))
    .replace(/\/\/[^\n]*/gu, '');
}

/** 根据零基字符偏移计算 1 基源码行号字符串。 */
function lineAt(text: string, index: number | undefined): string {
  return String(text.slice(0, index ?? 0).split('\n').length);
}

/** 校验单份 ModuleManifest 的字段完整性与枚举合法性。 */
function validateManifest(manifest: ModuleManifest, errors: string[]): void {
  if (manifest.name.trim().length === 0) errors.push('存在空 name 的 ModuleManifest');
  if (manifest.summary.trim().length === 0) errors.push(`插件 ${manifest.name} 缺少 summary`);
  if (manifest.emits.length + manifest.listens.length + manifest.exports.length === 0) {
    errors.push(`插件 ${manifest.name} 的 emits / listens / exports 不能全为空`);
  }
  for (const e of manifest.emits) {
    if (!VALID_DISPATCH_MODES.has(e.mode)) {
      errors.push(`插件 ${manifest.name} 事件 ${e.event} 的 mode 非法：${String(e.mode)}`);
    }
  }
  for (const x of manifest.exports) {
    if (!VALID_EXPORT_KINDS.has(x.kind)) {
      errors.push(`插件 ${manifest.name} 导出 ${x.name} 的 kind 非法：${String(x.kind)}`);
    }
  }
}

/** 扫描单个文件中的总线调用（bus.Emit / bus.CallFn / bus.ReadVal）并与 manifest 清单及命名规范静态对账。 */
function scanBusUsages(
  relPath: string,
  cleanText: string,
  serviceExports: ReadonlyMap<string, ReadonlySet<string>>,
  fileEmits: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
): void {
  const declaredEmits = fileEmits.get(relPath) ?? new Set<string>();
  for (const m of cleanText.matchAll(LOWER_BUS_RE)) {
    const ln = lineAt(cleanText, m.index);
    errors.push(`[Bus命名违例] ${relPath}:${ln} 外部 Bus 方法必须首字母大写，禁止 bus.${m[1] ?? ''}`);
  }
  for (const m of cleanText.matchAll(/\bbus\.Emit\(\s*\{([\s\S]*?)\}\s*\)/gu)) {
    const ev = /\bevent:\s*['"]([^'"]+)['"]/u.exec(m[1] ?? '');
    if (ev !== null && !declaredEmits.has(ev[1] ?? '')) {
      errors.push(`[事件未声明] ${relPath}:${lineAt(cleanText, m.index)} bus.Emit ${ev[1] ?? ''}`);
    }
  }
  for (const m of cleanText.matchAll(/\bbus\.(CallFn|ReadVal)\(\s*\{([\s\S]*?)\}\s*\)/gu)) {
    const body = m[2] ?? '';
    const pm = /\bplugin:\s*['"]([\p{L}\p{N}_$-]+)['"]/u.exec(body);
    const key = m[1] === 'CallFn' ? 'fn' : 'key';
    const mm = new RegExp(`\\b${key}:\\s*['"]([\\p{L}\\p{N}_$]+)['"]`, 'u').exec(body);
    if (pm === null || mm === null) continue;
    const pluginName = pm[1] ?? '';
    const memberName = mm[1] ?? '';
    if (!serviceExports.get(pluginName)?.has(memberName)) {
      const ln = lineAt(cleanText, m.index);
      errors.push(`[静态边界违例] ${relPath}:${ln} 通过 bus 访问未导出成员 ${pluginName}.${memberName}`);
    }
  }
}

/** 执行全部静态扫描：零假桩词校验、禁止业务文件裸调 ctx、bus 静态导出与事件对账。 */
function runStaticScans(
  sourceFiles: readonly string[],
  serviceExports: ReadonlyMap<string, ReadonlySet<string>>,
  fileEmits: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
): void {
  const forbiddenWord = new RegExp(`\\b${'mo'}${'ck'}\\b`, 'iu');
  const bareServiceRe = new RegExp(
    `\\bctx\\.(${checkSuiteRegistry.BARE_SERVICE_NAMES.join('|')})\\.([\\p{L}\\p{N}_$]+)`,
    'gu',
  );
  const bareEventRe = /\bctx\.(emit|serial|bail|parallel|on|once)\s*\(/gu;

  for (const filePath of sourceFiles) {
    const relPath = path.relative(APP_DIR, filePath).split(path.sep).join('/');
    const rawText = fs.readFileSync(filePath, 'utf8');
    rawText.split(/\r?\n/u).forEach((line, idx) => {
      if (forbiddenWord.test(line)) errors.push(`[禁区违例] ${relPath}:${String(idx + 1)} 命中禁止词`);
    });
    if (RAW_CTX_EXEMPT_FILES.has(relPath)) continue;

    const cleanText = stripCommentsKeepLines(rawText);
    // 普通插件不得直接创建或唤醒会话。SQL 的 .run() 不属于会话运行。
    if (!relPath.startsWith('flow/')) {
      const entry = /plugin:\s*['"](?:sessions['"],\s*fn:\s*['"]create|bots['"],\s*fn:\s*['"]receiveMessage)['"]/u;
      const run = /\b(?:session|target|mem|memSession|activeSessionRef)\s*\.\s*(?:run|appendMessage)\s*\(/u;
      if (entry.test(cleanText) || run.test(cleanText)) errors.push('[会话入口越界] ' + relPath + ' 请交给 flow/ 处理');
    }
    // 限制关键关口的发起位置，禁止插件通过声明同名事件取得循环推进权。
    const drivesTurn = /\.Emit\(\s*\{[^}]*?event:\s*['"]session\/(before-model|call-model|after-model|after-tool)['"]/u;
    if (relPath !== 'flow/B3_Turn.ts' && drivesTurn.test(cleanText)) {
      errors.push('[会话推进越界] ' + relPath + ' 只能反馈给 flow/B3_Turn');
    }
    if (/\b(?:from\s+|import\s*\(\s*)['"](?:[^'"]*\/)?(?:srcChecks|checks)\//u.test(cleanText)) {
      errors.push(`[目录隔离违例] 运行期源码 ${relPath} 禁止导入离线探针目录 scripts/checks/`);
    }
    cleanText.split(/\r?\n/u).forEach((lineText, idx) => {
      const ln = String(idx + 1);
      for (const m of lineText.matchAll(bareServiceRe)) {
        errors.push(`[硬门禁违例] ${relPath}:${ln} 禁止裸访问 ctx.${m[1] ?? ''}.${m[2] ?? ''}，必须走 bus`);
      }
      for (const m of lineText.matchAll(bareEventRe)) {
        errors.push(`[硬门禁违例] ${relPath}:${ln} 禁止裸调用 ctx.${m[1] ?? ''}，必须走 bus`);
      }
    });
    scanBusUsages(relPath, cleanText, serviceExports, fileEmits, errors);
  }
}


// ======================================= 2. 运行时契约验证与主入口调度 =======================================

/** 断言给定同步动作抛出含期望文本的错误，未抛出或消息不符时记录违例。 */
function assertThrowsExpected(
  label: string,
  expectedFragment: string,
  action: () => unknown,
  errors: string[],
): void {
  try {
    action();
    errors.push(`[越权未拦截] ${label} 预期抛错但实际放行`);
  } catch (caught: unknown) {
    const msg = caught instanceof Error ? caught.message : String(caught);
    if (!msg.includes(expectedFragment)) errors.push(`[拦截文案不符] ${label} 实际错误：${msg}`);
  }
}

/** 实测 bus.emit + bus.on 的 first 短路语义、竖线缩进 [HANDLE] 日志以及按天日志文件落盘。 */
async function checkBusFirstAndLogFile(errors: string[]): Promise<void> {
  await h.withTempDir('jimu-bus-log-', async (tempLogDir) => {
    const probeCtx = new cordis.Context();
    const capturedLogs: string[] = [];
    const probeBus = new busService.Bus({ ctx: probeCtx, trace: new tracing.Tracer({
      logDir: tempLogDir, consoleLog: false, onLog: (line) => capturedLogs.push(line),
    }) });
    try {
      // 1. 挂载临时三大骨架插件并注册竞争监听器验证 first 短路语义
      await probeBus.Mount({
        plugin: resourcesPlugin.Resources, config: { dir: tempLogDir, configYaml: '', bus: probeBus },
        manifest: resourcesPlugin.Resources.manifest, reason: '自检挂载临时 Resources',
      });
      await probeBus.Mount({
        plugin: toolsPlugin.Tools, config: { bus: probeBus },
        manifest: toolsPlugin.Tools.manifest, reason: '自检挂载临时 Tools',
      });
      await probeBus.Mount({
        plugin: sessionsPlugin.Sessions, config: { bus: probeBus },
        manifest: sessionsPlugin.Sessions.manifest, reason: '自检挂载临时 Sessions',
      });

      let secondCalls = 0;
      probeBus.On({
        module: 'probe-a', event: 'session/call-model', handlerName: 'firstReply',
        reason: '首响应返回 true 并立即收口', handler: () => true,
      });
      probeBus.On({
        module: 'probe-b', event: 'session/call-model', handlerName: 'shouldSkip',
        reason: '验证 first 短路后绝不被触发', handler: () => { secondCalls += 1; return true; },
      });


      // 2. 触发 first 事件，断言短路效果、竖线缩进日志及按天文件落盘
      const handled = await probeBus.Emit({
        from: 'sessions', event: 'session/call-model', mode: 'first',
        payload: {} as never, reason: '自检测试 first 短路与竖线日志输出',
      });
      h.check(errors, handled && secondCalls === 0,
        `[first 语义失效] handled=${String(handled)} secondCalls=${String(secondCalls)}`);
      const hasEmit = capturedLogs.some((l) => l.includes('[EMIT]') && l.includes('自检测试 first 短路'));
      const hasHandle = capturedLogs.some(
        (l) => l.includes('│   └─ [HANDLE]') && l.includes('probe-a:0') && l.includes('probe-a.firstReply')
          && l.includes('首响应返回 true 并立即收口') && l.includes('| 响应=session/call-model'),
      );
      h.check(errors, hasEmit && hasHandle, '[竖线日志缺失] bus.emit + bus.on 未输出完整 [EMIT] 或缩进 [HANDLE] 日志');
      const exists = fs.existsSync(probeBus.trace.logFilePath);
      h.check(errors, /jimu-\d{8}\.log$/u.test(probeBus.trace.logFilePath) && exists,
        `[日志落盘失败] 未按天生成日志文件：${probeBus.trace.logFilePath}`);
      if (exists) {
        const disk = fs.readFileSync(probeBus.trace.logFilePath, 'utf8');
        h.check(errors, disk.includes('[EMIT]') && disk.includes('[HANDLE]'),
          '[落盘内容缺失] 按天日志文件未写入 [EMIT] / [HANDLE] 记录');
      }
    } finally {
      await probeCtx.fiber.dispose();
    }
  });
}

/** 验证清单自登记、20 位 ID、Bus 越权拦截、first 短路与 CheckSuiteRegistry 全量运行时探针。 */
async function checkRuntimeContracts(errors: string[]): Promise<void> {
  // 1. 启动探针应用并核验清单自登记、事件绑定、20 位 ID 与 Bus 越权拦截
  await h.withProbeApp({ prefix: 'jimu-check-app-', configYaml: '', withWeb: true }, async ({ app }) => {
    const manifestNames = h.busCall(app, 'resources', 'listModuleManifests', []).map((item) => item.name);
    for (const name of checkSuiteRegistry.EXPECTED_CORE_MANIFEST_NAMES) {
      h.check(errors, manifestNames.includes(name), `[清单缺失] listModuleManifests 未包含插件 ${name}`);
    }
    const bindings = h.busCall(app, 'resources', 'listEventBindings', ['session/call-model']);
    h.check(errors, bindings.some((b) => b.module === 'model-runner' && b.handler === '调用模型并写回回答'),
      '[事件登记缺失] session/call-model 未自动登记 model-runner#调用模型并写回回答');

    const resOn = h.busCall(app, 'resources', 'isPluginOnline', ['resources']);
    const missOn = h.busCall(app, 'resources', 'isPluginOnline', ['nonexistent_plugin']);
    h.check(errors, resOn && !missOn, `[isPluginOnline 契约失效] resources=${String(resOn)} miss=${String(missOn)}`);

    const sess = h.busCall(app, 'sessions', 'create', [{ model: 'xiaomi/mimo-v2.6-flash' }]);
    h.check(errors, /^\d{20}$/u.test(sess.row.id), `[ID 规范违例] 默认会话 ID 必须为 20 位数字，实际：${sess.row.id}`);

    assertThrowsExpected('bus.callFn 调用未导出私有方法', '拒绝访问未导出成员', () => {
      app.bus.CallFn({ from: 'check', plugin: 'sessions', fn: '清理多余空闲会话' as never,
        args: [] as never, reason: '边界负测：调用私有方法应被拒绝' });
    }, errors);
    assertThrowsExpected('bus.readVal 读取未导出私有属性', '拒绝访问未导出成员', () => {
      app.bus.ReadVal({ from: 'check', plugin: 'sessions', key: 'sessionRecords' as never,
        reason: '边界负测：读取私有状态应被拒绝' });
    }, errors);
    assertThrowsExpected('bus.emit 发出未声明事件', '拒绝发出未声明事件', () => {
      app.bus.Emit({ from: 'tools', event: 'app/ready' as never, mode: 'emit',
        payload: { argv: [] } as never, reason: '边界负测：发出未声明事件应被拒绝' });
    }, errors);
  });


  // 2. 运行 Bus first/日志探针、全量运行时探针套件及 tool_calls 序列化回归
  await checkBusFirstAndLogFile(errors);
  await checkSuiteRegistry.runAllProbeSuites({ errors, getFastify: resolveWebApiFastify });

  const history: SessionMessage[] = [
    { role: 'user', text: '查一下状态', timestamp: 1 },
    { role: 'assistant', text: '', toolCalls: [{ id: 'tc_1', name: 'ping', arguments: { host: 'local' } }],
      timestamp: 2 },
    { role: 'toolResult', text: 'ok', toolCallId: 'tc_1', timestamp: 3 },
  ];
  const assistantMsg = modelRunnerPlugin.buildOpenAiMessages({ systemPrompts: [], messages: history })[1];
  h.check(errors, assistantMsg?.role === 'assistant' && assistantMsg.tool_calls !== undefined,
    '[tool_calls 修复失效] buildOpenAiMessages 未保留 assistant.tool_calls');
  h.check(errors, assistantMsg?.tool_calls?.[0]?.function.name === 'ping',
    '[tool_calls 修复失效] buildOpenAiMessages 首条 tool_call 函数名不匹配');
}

/** 串联执行全部静态与运行时校验并输出清晰摘要（供 CLI 入口与外部测试调用）。 */
export async function runChecks(): Promise<number> {
  // 1. 收集全量业务源码并校验全部插件 ModuleManifest 声明合法性
  const errors: string[] = [];
  const sourceFiles = collectSourceFiles(APP_DIR);
  const catalog = checkSuiteRegistry.buildStaticCheckCatalog();
  const serviceExports = new Map<string, ReadonlySet<string>>();
  for (const manifest of catalog.manifests) {
    validateManifest(manifest, errors);
    if (manifest.serviceKey !== undefined) {
      serviceExports.set(manifest.serviceKey, new Set(manifest.exports.map((spec) => spec.name)));
    }
  }


  // 2. 执行静态边界扫描与全量运行时回归探针
  检查分区注释(errors);
  runStaticScans(sourceFiles, serviceExports, catalog.fileEmits, errors);
  await checkRuntimeContracts(errors);


  // 3. 汇总结果并输出门禁通过/失败报告
  if (errors.length > 0) {
    for (const issue of errors) console.error(`FAIL ${issue}`);
    return 1;
  }
  console.log(
    `[Check_App] PASS | files=${String(sourceFiles.length)} | manifests=${String(catalog.manifests.length)}`
      + ' | bus-gate=OK | two-level-log=OK | store-sqlite=OK | ch_web_api=OK | tool_calls=OK'
      + ' | bots=OK | archive=OK | p0=OK | phase1-kb-aobb=OK',
  );
  return 0;
}

if (import.meta.main) {
  runChecks()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(`[Check_App] 运行异常：${String(error)}`);
      process.exit(1);
    });
}
