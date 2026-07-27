import {app, BrowserWindow, Menu} from 'electron';
import {join, resolve} from 'node:path';
import {config as loadDotenv} from 'dotenv';
import {setApp} from './utils/paths.ts';
import {registerIpcHandlers, setMainWindow, scanPendingInterrupts} from './ipc/handlers.ts';
import {loadAllSkills} from './services/agent/skillRegistry.ts';
import {getDb} from './db/connection.ts';
import {startReaperScheduler} from './services/agent/reaperScheduler.ts';
import {startChaojimeijiePollerScheduler} from './services/publish/chaojimeijie/chaojimeijiePoller.ts';

// dotenv 默认从 process.cwd() 找 .env，dev 模式下 Electron 的 CWD 不一定是项目根，
// 找不到就静默跳过 → CHAOJIMEIJIE_APPID 等读不到 → 前端误报"未配置"。
// 这里显式按候选路径列表加载，覆盖 dev / 打包 / 双击三种场景。注意：上面的 import
// 语句虽在文件顶部，但 esbuild bundle 后整文件是一个 CJS 模块，顶层代码按书写顺序
// 执行——这些 service 模块的副作用（如读 env 建客户端）发生在调用时而非 import 时，
// 所以在 registerIpcHandlers 之前完成 dotenv 加载即可。
for (const candidate of [
  join(__dirname, '..', '..', '.env'), // dev：dist-electron/main/main.cjs → 项目根
  join(process.cwd(), '.env'),         // npm run dev / CLI 启动
  join(app?.getPath?.('exe') ?? '', '..', '.env'), // 打包后双击：exe 同级或上级
]) {
  try {
    loadDotenv({path: resolve(candidate)});
  } catch {
    /* 单个候选路径缺失不致命，继续试下一个 */
  }
}

declare const __dirname: string;

setApp(app);

let mainWindow: BrowserWindow | null;

const isMac = process.platform === 'darwin';

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    // macOS keeps traffic lights; Windows/Linux use frameless custom title bar
    ...(isMac
      ? {titleBarStyle: 'hiddenInset'}
      : {frame: false, titleBarStyle: 'hidden'}),
  });

  setMainWindow(mainWindow);

  // Remove the default File/Edit/View/Window/Help menu
  Menu.setApplicationMenu(null);

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(join(__dirname, '../../dist/index.html'));
  }

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-change', true);
  });

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-change', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    setMainWindow(null);
  });
}

// #124/T4: reaper scheduler handle——app 退出时清 interval 避免 phantom。
let stopReaper: (() => void) | null = null;
// T7/#130: chaojimeijie 订单轮询 scheduler handle——同理退出时清 interval。
let stopChaojimeijiePoller: (() => void) | null = null;

app.whenReady().then(async () => {
  // Validate all Skill definitions at startup — throws if any SKILL.md is malformed
  try {
    const skills = loadAllSkills();
    console.log(`[skillRegistry] ✓ ${skills.length} skills loaded`);
  } catch (err) {
    console.error('[skillRegistry] Startup validation failed:', (err as Error).message);
  }
  registerIpcHandlers();
  createWindow();

  // #77: 启动时扫描未完成任务中的 pending interrupt（HITL 中断恢复 UI 提示路径）
  if (mainWindow) {
    scanPendingInterrupts(getDb(), mainWindow);
  }

  // #124/T4: reaper scheduler——启动时立刻跑一次（崩溃恢复）+ 每 60s 兜底 stuck
  // 与 scanPendingInterrupts 正交：scanPendingInterrupts 只发 event 不 recovery，
  // reaper 负责 stuck task 回收（按 origin 分流）。
  stopReaper = startReaperScheduler();

  // T7/#130: chaojimeijie 订单轮询——每 5 分钟扫 status='publishing' 的 chaojimeijie
  // 记录，批量查 /media/order/query，命中 status=4 转 published + 触发 visibility。
  // 与 reaper 正交：reaper 扫 agent_tasks，本 scheduler 扫 publish_records。
  stopChaojimeijiePoller = startChaojimeijiePollerScheduler();

  // E2E 测试模式（NODE_ENV=e2e + E2E_MOCK_PUBLISHER=1）：注入 mock publisher +
  // mock poller，避免 E2E 触发真实付费订单/OSS 上传。生产构建（NODE_ENV 未设或
  // production）此块不执行。mock publisher 走 pending→publishing 写假 order_sn，
  // mock poller pass 立即把所有 publishing 的 chaojimeijie 记录转 published。
  if (process.env.NODE_ENV === 'e2e' && process.env.E2E_MOCK_PUBLISHER === '1') {
    const {overrideRegistry} = await import('./services/publish/publisherRegistry.ts');
    const {transitionPublish, safeTransitionPublish} = await import(
      './services/publish/publishWorkflowService.ts'
    );
    const db = getDb();
    overrideRegistry(
      new Map([
        [
          'chaojimeijie',
          {
            channelType: 'chaojimeijie',
            publish: async (input: {publishRecordId: number; artifactId: number; projectId: number; title: string}) => {
              const orderSn = `e2e-mock-${input.publishRecordId}-${Date.now()}`;
              const previewUrl = 'https://oss.jingshanai.com/e2e-mock-preview.html';
              transitionPublish(input.publishRecordId, 'publishing', {trigger: 'e2e_mock'}, db);
              db.prepare(
                `UPDATE publish_records SET order_sn = ?, resource_id = ?, preview_url = ? WHERE id = ?`,
              ).run(orderSn, 999, previewUrl, input.publishRecordId);
              return {partnerSn: 'E2E-MOCK', orderSn, previewUrl, resourceId: 999};
            },
          },
        ],
      ]),
    );
    // 替换真实 poller 为 mock：5s 一次扫 publishing 的 chaojimeijie 记录 → 立即转 published
    stopChaojimeijiePoller();
    stopChaojimeijiePoller = startChaojimeijiePollerScheduler({
      intervalMs: 5_000,
      passRunner: async () => {
        const rows = db
          .prepare(
            `SELECT id, order_sn FROM publish_records WHERE status = 'publishing' AND channel_type = 'chaojimeijie'`,
          )
          .all() as {id: number; order_sn: string}[];
        for (const r of rows) {
          safeTransitionPublish(
            r.id,
            'published',
            {
              trigger: 'e2e_mock_poll',
              publishedUrl: 'https://e2e-mock.example.com/published',
              externalId: r.order_sn,
            },
            db,
          );
        }
        return {
          scanned: rows.length,
          processed: rows.length,
          published: rows.length,
          failed: 0,
          errors: 0,
        };
      },
    });
    console.log('[e2e] mock publisher + poller injected (E2E_MOCK_PUBLISHER=1)');

    // E2E 资源 mock：T3 分发广场 spec（#156）需要「选 2 媒体」UI 流程，
    // 但 CI / 测试机无超级媒介凭据，listResources 会返回空 → 广场不可选。
    // 这里 override chaojimeijie:listResources IPC，返回 2 个假资源让广场渲染。
    // 生产构建（NODE_ENV 未设）此块不执行——零生产影响。
    const {ipcMain} = await import('electron');
    ipcMain.removeHandler('chaojimeijie:listResources');
    ipcMain.handle('chaojimeijie:listResources', () => ({
      total: 2,
      items: [
        {
          id: 9001,
          name: 'E2E 测试媒体 A（汽车网站）',
          price: 50,
          channelType: 6, // 6=汽车网站（CHANNEL_TYPE_LABEL）
          publishedRate: 95,
          newsSource: 2, // 2=百度新闻源
          recordSituation: 2, // 2=百度包收录
          status: 1,
        },
        {
          id: 9002,
          name: 'E2E 测试媒体 B（IT 科技）',
          price: 80,
          channelType: 1, // 1=IT科技
          publishedRate: 90,
          newsSource: 2,
          recordSituation: 2,
          status: 1,
        },
      ],
    }));
    console.log('[e2e] mock chaojimeijie:listResources injected (2 fake resources)');
  }
});

app.on('before-quit', (e) => {
  // #124/T4: 清 reaper interval，避免 phantom 阻止 quit
  if (stopReaper) {
    stopReaper();
    stopReaper = null;
  }
  // T7/#130: 清 chaojimeijie poller interval
  if (stopChaojimeijiePoller) {
    stopChaojimeijiePoller();
    stopChaojimeijiePoller = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
