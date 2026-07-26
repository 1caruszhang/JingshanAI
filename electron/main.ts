import 'dotenv/config';
import {app, BrowserWindow, Menu} from 'electron';
import {join} from 'node:path';
import {setApp} from './utils/paths.ts';
import {registerIpcHandlers, setMainWindow, scanPendingInterrupts} from './ipc/handlers.ts';
import {loadAllSkills} from './services/agent/skillRegistry.ts';
import {getDb} from './db/connection.ts';
import {startReaperScheduler} from './services/agent/reaperScheduler.ts';
import {startChaojimeijiePollerScheduler} from './services/publish/chaojimeijie/chaojimeijiePoller.ts';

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

app.whenReady().then(() => {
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
