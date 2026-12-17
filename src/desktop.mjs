import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, safeStorage } from 'electron';
import { fileURLToPath } from 'node:url';
import { openInterface } from './interface.mjs';

const appIcon = fileURLToPath(new URL('../assets/lotus-icon.png', import.meta.url));
const windowsTrayIcon = fileURLToPath(new URL('../assets/lotus-tray.ico', import.meta.url));
const trayTemplate = fileURLToPath(new URL('../assets/lotus-trayTemplate.png', import.meta.url));

let window;
let tray;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => {});
  app.whenReady().then(start);
}

async function start() {
  try {
    const appUrl = await openInterface({
      directory: app.getPath('userData'),
      encrypt: code => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Системное хранилище ключей недоступно');
        return safeStorage.encryptString(code).toString('base64');
      },
      decrypt: code => safeStorage.decryptString(Buffer.from(code, 'base64')),
      chooseFolder: async () => {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
        return result.canceled ? '' : result.filePaths[0];
      }
    });
    window = new BrowserWindow({
      title: 'Lotus Transfer',
      icon: appIcon,
      width: 860,
      height: 720,
      backgroundColor: '#0a0a0a',
      minWidth: 450,
      minHeight: 420,
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    window.on('close', event => {
      if (quitting) return;
      event.preventDefault();
      window.hide();
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => {
      if (url !== appUrl + '/') event.preventDefault();
    });

    const icon = process.platform === 'darwin' ? nativeImage.createFromPath(trayTemplate) : windowsTrayIcon;
    if (process.platform === 'darwin') icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip('Lotus Transfer');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть', click: showWindow },
      { type: 'separator' },
      { label: 'Выйти', click: () => app.quit() }
    ]));
    tray.on('click', showWindow);
    await window.loadURL(appUrl);
  } catch (error) {
    dialog.showErrorBox('Не удалось запустить приложение', error.message);
    app.quit();
  }
}

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
