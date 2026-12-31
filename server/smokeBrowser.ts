import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function findBrowserExecutable(): string {
  const fromEnv = process.env.ERS_BROWSER_PATH?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    '未找到本机 Chrome/Edge/Chromium 浏览器，可通过环境变量 ERS_BROWSER_PATH 指定可执行文件路径'
  );
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public exceptions: string[] = [];
  public consoleErrors: string[] = [];
  public badResponses: { url: string; status: number }[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        const desc = d?.exception?.description || d?.text || JSON.stringify(d);
        this.exceptions.push(String(desc));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
        if (txt) this.consoleErrors.push(txt);
      } else if (msg.method === 'Network.responseReceived') {
        const resp = msg.params?.response;
        const status = Number(resp?.status || 0);
        const url = String(resp?.url || '');
        if (status >= 500 || (url.includes('/api/') && status >= 400)) {
          this.badResponses.push({ url, status });
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket 连接失败: ${String((err as any)?.message || err)}`));
      });
    });
    const client = new SimpleCdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    return client;
  }

  send(method: string, params?: Record<string, any>): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        `页面脚本异常: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res?.result?.value as T;
  }

  async waitFor<T>(fnExpr: string, desc: string, timeoutMs = 12000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(fnExpr);
      if (val) return val;
      await new Promise((r) => setTimeout(r, 120));
    }
    const mainPreview = await this.eval<string>(
      `(document.querySelector('main')?.innerText || document.body?.innerText || '').slice(0, 500)`
    );
    throw new Error(`等待超时 [${desc}]。当前主视图文本片段: ${mainPreview}`);
  }

  async waitForMainText(substr: string, desc: string, timeoutMs = 12000): Promise<void> {
    await this.waitFor<boolean>(
      `(document.querySelector('main')?.innerText || '').includes(${JSON.stringify(substr)})`,
      desc,
      timeoutMs
    );
  }

  async clickButtonByText(textSubstr: string, exact = false): Promise<void> {
    const ok = await this.eval<boolean>(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const target = ${JSON.stringify(textSubstr)};
      const exact = ${JSON.stringify(exact)};
      const btns = Array.from(document.querySelectorAll('button')).filter((b) => {
        const style = window.getComputedStyle(b);
        return style.display !== 'none' && style.visibility !== 'hidden' && b.offsetParent !== null && !b.disabled;
      });
      const hit = btns.find((b) => {
        const t = norm(b.innerText || b.textContent);
        return exact ? t === target : t.includes(target);
      });
      if (!hit) return false;
      hit.scrollIntoView({ block: 'center' });
      hit.click();
      return true;
    })()`);
    assert.ok(ok, `未找到可点击按钮：「${textSubstr}」`);
  }

  async setReactInputValue(selector: string, value: string): Promise<void> {
    const ok = await this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'SELECT'
        ? window.HTMLSelectElement.prototype
        : el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)});
      else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.ok(ok, `未找到输入控件：${selector}`);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessBrowser(userDataDir: string): Promise<{
  proc: ChildProcess;
  debugHttpOrigin: string;
}> {
  const exe = findBrowserExecutable();
  const proc = spawn(
    exe,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`启动无头浏览器超时，stderr: ${stderrBuf.slice(-500)}`));
    }, 15000);
    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/.exec(stderrBuf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`无头浏览器异常退出 (code=${code})，stderr: ${stderrBuf.slice(-500)}`));
    });
  });

  const parsed = new URL(wsUrl);
  return { proc, debugHttpOrigin: `http://127.0.0.1:${parsed.port}` };
}

async function assertNoPageCrash(cdp: SimpleCdpClient, label: string) {
  const text = await cdp.eval<string>(`document.body?.innerText || ''`);
  assert.ok(!text.includes('页面渲染异常'), `[${label}] 触发了 ErrorBoundary 页面渲染异常`);
  assert.ok(!text.includes('Something went wrong'), `[${label}] 触发了页面异常兜底`);
}

async function loginAs(
  cdp: SimpleCdpClient,
  username: string,
  password: string,
  expectedSidebarText: string
) {
  await cdp.waitFor(`Boolean(document.querySelector('#login-username'))`, `登录表单加载 (${username})`);
  await cdp.setReactInputValue('#login-username', username);
  await cdp.setReactInputValue('#login-password', password);
  const clicked = await cdp.eval<boolean>(`(() => {
    const btn = document.querySelector('.login-holo-submit-btn');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.ok(clicked, `未能点击登录按钮 (${username})`);
  await cdp.waitFor(
    `(document.querySelector('aside')?.innerText || '').includes('工作台总览') && (document.body?.innerText || '').includes(${JSON.stringify(expectedSidebarText)})`,
    `${username} 登录成功`
  );
}

async function main() {
  const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    throw new Error('未检测到前端构建产物 dist/index.html，请先执行 npm run build');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ers-smoke-'));
  const tmpDbPath = path.join(tmpRoot, 'smoke.sqlite');
  const tmpProfileDir = path.join(tmpRoot, 'chrome-profile');
  fs.mkdirSync(tmpProfileDir, { recursive: true });

  process.env.ERS_DB_PATH = tmpDbPath;
  process.env.ERS_BACKUP_DIR = path.join(tmpRoot, 'backups');
  process.env.ERS_DISABLE_BACKUP_SCHEDULER = '1';
  process.env.ERS_DISABLE_WECOM_SCHEDULER = '1';
  process.env.ERS_DEMO_MODE = 'true';

  const { db } = await import('./db.js');
  const { seedDatabase } = await import('./seed.js');
  const { createApp } = await import('./index.js');

  seedDatabase(true);
  const app = createApp();
  let server: Server | null = null;
  let browserProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    console.log(`[Smoke] 隔离临时库与本地服务已就绪: ${baseUrl} (DB: ${tmpDbPath})`);

    const launched = await launchHeadlessBrowser(tmpProfileDir);
    browserProc = launched.proc;

    const targets = (await (await fetch(`${launched.debugHttpOrigin}/json/list`)).json()) as any[];
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, '未找到浏览器 Page DevTools target');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);

    // 1. 打开登录页并登录 admin
    console.log('1. [Smoke] 验证登录页渲染与管理员登录 -> 工作台总览...');
    await cdp.send('Page.navigate', { url: baseUrl });
    await cdp.waitFor(`Boolean(document.querySelector('#login-username'))`, '登录表单加载');
    await cdp.setReactInputValue('#login-username', 'admin');
    await cdp.setReactInputValue('#login-password', 'Erp@2026');
    const clickedAdminLogin = await cdp.eval<boolean>(`(() => {
      const btn = document.querySelector('.login-holo-submit-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.ok(clickedAdminLogin, '未能点击管理员登录按钮');
    await cdp.waitFor(
      `(document.querySelector('aside')?.innerText || '').includes('工作台总览') && (document.querySelector('aside')?.innerText || '').includes('项目与项目组')`,
      '管理员登录后导航栏渲染'
    );
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('运营管控总览') && t.includes('工程师资源池') && t.includes('正式在研 / 售前项目'); })()`,
      '工作台 KPI 内容渲染'
    );
    await assertNoPageCrash(cdp, 'Dashboard');

    // 2. 项目与项目组：列表渲染 -> UI 立项弹窗创建售前项目 -> 打开项目详情抽屉
    console.log('2. [Smoke] 验证项目列表、UI立项登记与项目详情抽屉...');
    await cdp.clickButtonByText('项目与项目组');
    await cdp.waitForMainText('项目全生命周期与项目组管理', '项目页标题渲染');
    await assertNoPageCrash(cdp, 'Projects List');

    await cdp.clickButtonByText('项目立项登记');
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('项目立项登记（立项即同步建立项目组）')`,
      '立项弹窗打开'
    );
    await cdp.clickButtonByText('售前项目登记', true);
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('确认登记售前项目')`,
      '切换到售前立项模式'
    );
    const smokeProjName = '前端冒烟测试售前项目-AUTO';
    await cdp.setReactInputValue('input[placeholder*="极片视觉检测"]', smokeProjName);
    const pickedBiz = await cdp.eval<boolean>(`(() => {
      const selects = Array.from(document.querySelectorAll('form select'));
      const bizSel = selects.find((s) => Array.from(s.options).some((o) => o.textContent.includes('请选择业务线')));
      if (!bizSel || bizSel.options.length < 2) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(bizSel, bizSel.options[1].value);
      else bizSel.value = bizSel.options[1].value;
      bizSel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.ok(pickedBiz, '立项弹窗未找到业务线选择框或无可选业务线');
    await cdp.clickButtonByText('确认登记售前项目', true);
    await cdp.waitFor(
      `!(document.body?.innerText || '').includes('项目立项登记（立项即同步建立项目组）')`,
      '立项提交后弹窗关闭'
    );

    // 验证新建的售前项目出现在售前标签中
    await cdp.clickButtonByText('售前项目 (');
    await cdp.waitForMainText(smokeProjName, '新建售前项目出现在列表中');

    // 切回正式项目并打开首个项目详情抽屉
    await cdp.clickButtonByText('正式项目 (');
    await cdp.waitForMainText('项目组 / 阶段 / 需求明细', '正式项目列表卡片');
    await cdp.clickButtonByText('项目组 / 阶段 / 需求明细');
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('项目组成员') && (document.body?.innerText || '').includes('岗位等级需求')`,
      '项目详情抽屉渲染'
    );
    await cdp.clickButtonByText('阶段流转管控');
    await cdp.clickButtonByText('岗位等级需求');
    await assertNoPageCrash(cdp, 'Project Detail');
    // 关闭详情抽屉（点击遮罩关闭）
    await cdp.eval(`(() => {
      const backdrop = document.querySelector('div.fixed.inset-0');
      if (backdrop) backdrop.click();
    })()`);
    await cdp.waitFor(
      `!(document.body?.innerText || '').includes('阶段流转管控')`,
      '项目详情抽屉关闭'
    );

    // 3. 人力资源主计划 & 周派工与借用审批（真实 UI 提交一条周派工单并校验落库回显）
    console.log('3. [Smoke] 验证人力资源主计划与周派工页（真实 UI 创建派工单并校验落表）...');
    await cdp.clickButtonByText('人力资源主计划');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('需求') && (t.includes('供给') || t.includes('缺口') || t.includes('甘特')); })()`,
      '主计划页主视图渲染'
    );
    await assertNoPageCrash(cdp, 'MasterPlan');

    await cdp.clickButtonByText('周派工与借用审批');
    await cdp.waitForMainText('周派工调度、跨项目冲突与借用审批', '周派工页渲染');
    await cdp.clickButtonByText('新增周派工');
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('form select')).some((s) => Array.from(s.options).some((o) => o.textContent.includes('请选择项目')))`,
      '新增周派工弹窗打开'
    );
    // 选择首个正式项目（不含 [售前]）并等待自动加载项目成员行
    const pickedDispProj = await cdp.eval<boolean>(`(() => {
      const selects = Array.from(document.querySelectorAll('form select'));
      const projSel = selects.find((s) => Array.from(s.options).some((o) => o.textContent.includes('请选择项目')));
      if (!projSel) return false;
      const opt = Array.from(projSel.options).find((o) => o.value && !o.textContent.includes('[售前]')) || projSel.options[1];
      if (!opt || !opt.value) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(projSel, opt.value);
      else projSel.value = opt.value;
      projSel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.ok(pickedDispProj, '新增周派工弹窗未找到可选正式项目');
    await cdp.waitFor(
      `document.querySelectorAll('form tbody tr').length > 0`,
      '选择项目后自动载入派工明细行'
    );
    const smokeDispNote = 'SMOKE-DISP-AUTO';
    const filledDispRow = await cdp.eval<boolean>(`(() => {
      const tr = document.querySelector('form tbody tr');
      if (!tr) return false;
      const engSel = tr.querySelector('select');
      if (engSel) {
        const linOpt = Array.from(engSel.options).find((o) => o.textContent.includes('林致远'));
        if (linOpt) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
          if (setter) setter.call(engSel, linOpt.value);
          else engSel.value = linOpt.value;
          engSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      const hoursInput = tr.querySelector('input[type="number"]');
      if (hoursInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(hoursInput, '4');
        else hoursInput.value = '4';
        hoursInput.dispatchEvent(new Event('input', { bubbles: true }));
        hoursInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const noteInput = tr.querySelector('input[placeholder="选填"]');
      if (noteInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(noteInput, ${JSON.stringify(smokeDispNote)});
        else noteInput.value = ${JSON.stringify(smokeDispNote)};
        noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        noteInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    })()`);
    assert.ok(filledDispRow, '未能填写派工明细行');
    await cdp.clickButtonByText('确认批量派工');
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('批量派工成功')`,
      '批量派工提交成功反馈'
    );
    await cdp.waitForMainText('已派工', '派工列表刷新显示有效派工');
    await assertNoPageCrash(cdp, 'Dispatch');

    // 4. 工时报工与审核（管理员视图）
    console.log('4. [Smoke] 验证工时报工与审核页（管理员视图）...');
    await cdp.clickButtonByText('工时报工与审核');
    await cdp.waitForMainText('可报工时视图', '工时页主视图渲染');
    await assertNoPageCrash(cdp, 'Timesheets');

    // 5. 考勤与月度结算（切换子标签 + 触发重算并等待真实接口完成反馈）
    console.log('5. [Smoke] 验证考勤与月度结算页（结算/快照/钉钉子标签 + 真实重算反馈）...');
    await cdp.clickButtonByText('考勤与月度结算');
    await cdp.waitForMainText('月度考勤快照与个人盈亏绩效结算', '结算页渲染');
    await cdp.clickButtonByText('月度考勤快照台账');
    await cdp.waitForMainText('考勤可用工时', '考勤快照子标签真实表头渲染');
    await cdp.clickButtonByText('钉钉考勤核对');
    await cdp.waitForMainText('钉钉', '钉钉考勤核对子标签渲染');
    await cdp.clickButtonByText('月度盈亏与绩效结算');
    await cdp.clickButtonByText('重算本月盈亏');
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('月度结算重算')`,
      '月度结算重算真实完成 Toast 反馈'
    );
    await assertNoPageCrash(cdp, 'Settlement');

    // 6. 资源档案、维保质量、四段差异与 RBAC 系统配置（校验 <main> 真实内容）
    console.log('6. [Smoke] 验证资源档案、维保质量、四段差异与 RBAC 系统配置...');
    await cdp.clickButtonByText('资源档案与画像');
    await cdp.waitForMainText('林致远', '资源档案页渲染');
    await assertNoPageCrash(cdp, 'Engineers');

    await cdp.clickButtonByText('维保与质量归档');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('维保') && (t.includes('质量') || t.includes('DCN') || t.includes('投诉')); })()`,
      '维保质量页主视图渲染'
    );
    await assertNoPageCrash(cdp, 'Maintenance');

    await cdp.clickButtonByText('四段差异与异常');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('四段') || t.includes('异常预警'); })()`,
      '四段差异页主视图渲染'
    );
    await assertNoPageCrash(cdp, 'Reports');

    await cdp.clickButtonByText('RBAC 与系统配置');
    await cdp.waitForMainText('等级工价与利用率基准', '系统配置页渲染');
    const adminTabs: [string, string][] = [
      ['等级工价与利用率基准', '保存基准配置'],
      ['岗位模板库', '新建整套模板'],
      ['异常与拦截日志', '清理历史日志'],
      ['数据库备份', '立即创建备份'],
    ];
    for (const [subTab, expectedMainKeyword] of adminTabs) {
      await cdp.clickButtonByText(subTab);
      await cdp.waitForMainText(expectedMainKeyword, `系统配置子标签 ${subTab} 内容渲染`);
      await assertNoPageCrash(cdp, `Admin/${subTab}`);
    }

    // 7. 帮助与手册 + 退出并依次验证 PM / Dispatcher / HR / Engineer 全 5 角色前端 RBAC 隔离与核心页面
    console.log('7. [Smoke] 验证帮助与手册及 PM / Dispatcher / HR / Engineer 全 5 角色前端 RBAC 与页面实机...');
    await cdp.clickButtonByText('帮助与手册');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('操作手册') || t.includes('快速开始') || t.includes('下载'); })()`,
      '手册页主视图渲染'
    );
    await assertNoPageCrash(cdp, 'Manuals');

    // 7a. PM 角色（重点回归 H1：打开工时报工与审核零 403/500）
    await cdp.clickButtonByText('退出');
    await loginAs(cdp, 'pm_chen', 'Erp@2026', '项目经理·陈峰');
    const pmNavLabels = await cdp.eval<string[]>(
      `Array.from(document.querySelectorAll('aside nav button')).map((b) => (b.innerText || '').trim())`
    );
    assert.ok(!pmNavLabels.some((t) => t.includes('RBAC 与系统配置')), 'PM 不得看到系统配置菜单');
    await assertNoPageCrash(cdp, 'PM Dashboard');

    await cdp.clickButtonByText('项目与项目组');
    await cdp.waitForMainText('项目全生命周期与项目组管理', 'PM 项目页渲染');
    await assertNoPageCrash(cdp, 'PM Projects');

    await cdp.clickButtonByText('周派工与借用审批');
    await cdp.waitForMainText('周派工调度、跨项目冲突与借用审批', 'PM 周派工页渲染');
    await assertNoPageCrash(cdp, 'PM Dispatch');

    await cdp.clickButtonByText('工时报工与审核');
    await cdp.waitForMainText('可报工时视图', 'PM 工时报工与审核页渲染（零 403）');
    await cdp.waitForMainText('代报：', 'PM 可报工时异步加载完成且零 403');
    await assertNoPageCrash(cdp, 'PM Timesheets');

    await cdp.clickButtonByText('考勤与月度结算');
    await cdp.waitForMainText('月度考勤快照与个人盈亏绩效结算', 'PM 考勤与月结页渲染');
    await assertNoPageCrash(cdp, 'PM Settlement');

    // 7b. Dispatcher 角色
    await cdp.clickButtonByText('退出');
    await loginAs(cdp, 'dispatcher', 'Erp@2026', '资源调度·王敏');
    const dispNavLabels = await cdp.eval<string[]>(
      `Array.from(document.querySelectorAll('aside nav button')).map((b) => (b.innerText || '').trim())`
    );
    assert.ok(!dispNavLabels.some((t) => t.includes('RBAC 与系统配置')), '调度岗不得看到系统配置菜单');
    assert.ok(!dispNavLabels.some((t) => t.includes('考勤与月度结算')), '调度岗不得看到考勤与月结菜单');
    await assertNoPageCrash(cdp, 'Dispatcher Dashboard');

    await cdp.clickButtonByText('人力资源主计划');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('需求') && (t.includes('供给') || t.includes('缺口') || t.includes('甘特')); })()`,
      '调度岗主计划页渲染'
    );
    await assertNoPageCrash(cdp, 'Dispatcher MasterPlan');

    await cdp.clickButtonByText('周派工与借用审批');
    await cdp.waitForMainText('周派工调度、跨项目冲突与借用审批', '调度岗周派工页渲染');
    await assertNoPageCrash(cdp, 'Dispatcher Dispatch');

    await cdp.clickButtonByText('工时报工与审核');
    await cdp.waitForMainText('可报工时视图', '调度岗工时页渲染');
    await cdp.waitForMainText('代报：', '调度岗可报工时异步加载完成');
    await assertNoPageCrash(cdp, 'Dispatcher Timesheets');

    await cdp.clickButtonByText('资源档案与画像');
    await cdp.waitForMainText('林致远', '调度岗资源档案页渲染');
    await assertNoPageCrash(cdp, 'Dispatcher Engineers');

    // 7c. HR 角色
    await cdp.clickButtonByText('退出');
    await loginAs(cdp, 'hr', 'Erp@2026', 'HR·人事绩效');
    const hrNavLabels = await cdp.eval<string[]>(
      `Array.from(document.querySelectorAll('aside nav button')).map((b) => (b.innerText || '').trim())`
    );
    assert.ok(!hrNavLabels.some((t) => t.includes('RBAC 与系统配置')), 'HR 不得看到系统配置菜单');
    assert.ok(!hrNavLabels.some((t) => t.includes('周派工与借用审批')), 'HR 不得看到周派工菜单');
    await assertNoPageCrash(cdp, 'HR Dashboard');

    await cdp.clickButtonByText('资源档案与画像');
    await cdp.waitForMainText('林致远', 'HR 资源档案页渲染');
    await assertNoPageCrash(cdp, 'HR Engineers');

    await cdp.clickButtonByText('考勤与月度结算');
    await cdp.waitForMainText('月度考勤快照与个人盈亏绩效结算', 'HR 结算页渲染');
    await assertNoPageCrash(cdp, 'HR Settlement');

    await cdp.clickButtonByText('四段差异与异常');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('四段') || t.includes('异常预警'); })()`,
      'HR 四段差异页渲染'
    );
    await assertNoPageCrash(cdp, 'HR Reports');

    await cdp.clickButtonByText('人力资源主计划');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('main')?.innerText || ''; return t.includes('需求') && (t.includes('供给') || t.includes('缺口') || t.includes('甘特')); })()`,
      'HR 主计划页渲染'
    );
    await assertNoPageCrash(cdp, 'HR MasterPlan');

    // 7d. Engineer 角色（含真实 UI 提交工时）
    await cdp.clickButtonByText('退出');
    await loginAs(cdp, 'eng_lin', 'Erp@2026', '林致远');
    const engNavLabels = await cdp.eval<string[]>(
      `Array.from(document.querySelectorAll('aside nav button')).map((b) => (b.innerText || '').trim())`
    );
    assert.ok(!engNavLabels.some((t) => t.includes('RBAC 与系统配置')), '工程师不得看到系统配置菜单');
    assert.ok(!engNavLabels.some((t) => t.includes('人力资源主计划')), '工程师不得看到主计划菜单');
    assert.ok(!engNavLabels.some((t) => t.includes('四段差异与异常')), '工程师不得看到四段差异菜单');
    assert.ok(engNavLabels.some((t) => t.includes('工时报工与审核')), '工程师应看到工时报工菜单');
    await assertNoPageCrash(cdp, 'Engineer Dashboard');

    await cdp.clickButtonByText('工时报工与审核');
    await cdp.waitForMainText('填写工时报工单', '工程师报工表单渲染');
    // 真实 UI 提交一条工时报工（若当前周有可报项目派工则优先报项目有效工时，否则报内部支持）
    const smokeTsContent = 'SMOKE-TS-AUTO-端到端报工验证';
    const preparedTs = await cdp.eval<boolean>(`(() => {
      const main = document.querySelector('main');
      if (!main) return false;
      const form = main.querySelector('form');
      if (!form) return false;
      const selects = Array.from(form.querySelectorAll('select'));
      const catSel = selects.find((s) => Array.from(s.options).some((o) => o.value === '项目有效工时'));
      const dispSel = selects.find((s) => Array.from(s.options).some((o) => o.textContent.includes('请选择派工记录')));
      const hasValidDispatch = Boolean(dispSel && dispSel.value && Array.from(dispSel.options).some((o) => o.value === dispSel.value && !o.textContent.includes('超派工待协调')));
      if (!hasValidDispatch && catSel) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
        if (setter) setter.call(catSel, '内部支持');
        else catSel.value = '内部支持';
        catSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const hoursInput = form.querySelector('input[type="number"]');
      if (hoursInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(hoursInput, '2');
        else hoursInput.value = '2';
        hoursInput.dispatchEvent(new Event('input', { bubbles: true }));
        hoursInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const ta = form.querySelector('textarea');
      if (!ta) return false;
      const taSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      if (taSetter) taSetter.call(ta, ${JSON.stringify(smokeTsContent)});
      else ta.value = ${JSON.stringify(smokeTsContent)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.ok(preparedTs, '未能填写工程师报工表单');
    const submittedTs = await cdp.eval<boolean>(`(() => {
      const btn = document.querySelector('main form button[type="submit"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert.ok(submittedTs, '未能点击工程师报工提交按钮');
    await cdp.waitFor(
      `(document.body?.innerText || '').includes('报工单 TS-')`,
      '工程师报工提交成功反馈'
    );
    await cdp.waitForMainText(smokeTsContent, '新提交报工单回显在台账列表中');
    await assertNoPageCrash(cdp, 'Engineer Timesheets');

    await cdp.clickButtonByText('考勤与月度结算');
    await cdp.waitForMainText('月度考勤快照与个人盈亏绩效结算', '工程师结算页渲染');
    await assertNoPageCrash(cdp, 'Engineer Settlement');

    // 8. 校验零前端异常、零 console.error、零 API 4xx/5xx 失败
    assert.equal(
      cdp.exceptions.length,
      0,
      `浏览器出现未捕获 JS 异常:\n${cdp.exceptions.join('\n')}`
    );
    assert.equal(
      cdp.consoleErrors.length,
      0,
      `浏览器出现 console.error:\n${cdp.consoleErrors.join('\n')}`
    );
    assert.equal(
      cdp.badResponses.length,
      0,
      `浏览器出现失败 HTTP/API 响应:\n${JSON.stringify(cdp.badResponses, null, 2)}`
    );

    console.log('✅ 前端无头浏览器全主流程冒烟测试 100% 通过（0 JS异常 / 0 console.error / 0 API错误）！');
  } finally {
    if (cdp) cdp.close();
    if (browserProc && !browserProc.killed) {
      try {
        browserProc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    // 给 Windows 短暂释放句柄时间再清理临时目录
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows transient lock on browser cache
    }
  }
}

main().catch((err) => {
  console.error('❌ 前端浏览器冒烟测试失败:', err);
  process.exit(1);
});
