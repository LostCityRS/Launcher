const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { app, BrowserWindow, Menu, dialog, session, shell } = require('electron');
const windowStateKeeper = require('electron-window-state');
const { startUpdater, showPendingPrompt } = require('./updater');

const isMac = process.platform === 'darwin';

// keep the pre-rename data folder and user agent so existing installs keep their settings
app.setPath('userData', path.join(app.getPath('appData'), 'lc-launcher'));
app.userAgentFallback = app.userAgentFallback.replace(`${app.getName().replace(/\s/g, '')}/`, 'lc-launcher/');

// WebRTC mDNS triggers the macOS local network prompt
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

const GAMES = new Map([
    ['2005', { label: '2005Scape', url: 'https://2005.lostcity.rs/title' }],
    ['2004', { label: '2004Scape', url: 'https://2004.lostcity.rs/title' }]
]);

const ICON_PATH = path.join(__dirname, '..', 'assets', 'icon.png');
const SHOW_WINDOW_FALLBACK_MS = 2000;

let mainWindow = null;
let onClientPage = false;

const GAME_ONLY_CSS = `
html:has(#gamewin), body:has(#gamewin), html:has(#canvas), body:has(#canvas) {
    overflow: hidden !important;
}
#gamewin {
    position: fixed !important;
    inset: 0 !important;
    width: 100vw !important;
    height: 100vh !important;
    border: 0 !important;
    background: #000 !important;
    z-index: 2147483647 !important;
}
body:has(#canvas) #beta-banner, #controls, #hide-message {
    display: none !important;
}
#game {
    position: fixed !important;
    inset: 0 !important;
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
}
#canvas {
    width: min(100vw, calc(100vh * var(--lc-game-ratio))) !important;
    height: min(100vh, calc(100vw / var(--lc-game-ratio))) !important;
    max-width: none !important;
    max-height: none !important;
}
`;

const settingsPath = path.join(app.getPath('userData'), 'settings.json');

function readSettings() {
    try {
        return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
        return {};
    }
}

function writeSettings(settings) {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings));
    } catch {}
}

function handleSquirrelEvent() {
    const command = process.platform === 'win32' ? process.argv[1] : null;
    const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
    const exeName = path.basename(process.execPath);

    const runUpdateExe = (args) => {
        spawn(updateExe, args, { detached: true })
            .on('error', () => app.quit())
            .on('close', () => app.quit());
    };

    switch (command) {
        case '--squirrel-install':
        case '--squirrel-updated':
            runUpdateExe(['--createShortcut', exeName]);
            return true;
        case '--squirrel-uninstall':
            runUpdateExe(['--removeShortcut', exeName]);
            return true;
        case '--squirrel-obsolete':
            app.quit();
            return true;
        default:
            return false;
    }
}

function isAllowed(url) {
    const { protocol, hostname } = new URL(url);

    return protocol === 'https:' &&
        (hostname === 'lostcity.rs' || hostname.endsWith('.lostcity.rs'));
}

function openExternal(url) {
    if (/^https?:/.test(url)) {
        shell.openExternal(url);
    }
}

function shortcutLabel({ key, mod, ctrl, alt, shift }) {
    return [ctrl && 'Ctrl', mod && 'CmdOrCtrl', alt && 'Alt', shift && 'Shift', key.length === 1 ? key.toUpperCase() : key.replace(/^Arrow/, '')]
        .filter(Boolean)
        .join('+');
}

function matchesShortcut(input, { key, mod, ctrl, alt, shift }) {
    const command = isMac ? input.meta : input.control;
    const control = isMac ? input.control : input.meta;

    return input.key.toLowerCase() === key.toLowerCase() &&
        command === Boolean(mod) &&
        control === Boolean(ctrl) &&
        input.shift === Boolean(shift) &&
        input.alt === Boolean(alt);
}

function createWindow() {
    const settings = readSettings();
    let game = GAMES.has(settings.game) ? settings.game : '2005';
    let gameOnly = false;
    let canvasRatio = null;
    onClientPage = false;

    const mainWindowState = windowStateKeeper({
        defaultWidth: 1024,
        defaultHeight: 768
    });

    const win = new BrowserWindow({
        backgroundColor: '#000000',
        icon: ICON_PATH,
        x: mainWindowState.x,
        y: mainWindowState.y,
        width: mainWindowState.width,
        height: mainWindowState.height,
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
            pageVisibility: true,
            backgroundThrottling: false
        }
    });
    mainWindowState.manage(win);
    mainWindow = win;

    const load = (url) => win.loadURL(url).catch(() => {});

    const zoom = (delta) => {
        const factor = Math.round((win.webContents.zoomFactor + delta) * 10) / 10;
        win.webContents.zoomFactor = Math.min(5.0, Math.max(0.6, factor));
    };

    let menu = null;

    const updateLayout = () => {
        const active = gameOnly && onClientPage && canvasRatio !== null;
        win.setAspectRatio(active ? canvasRatio : 0);

        if (active && !win.isMaximized() && !win.isFullScreen()) {
            const [width] = win.getContentSize();
            win.setContentSize(width, Math.round(width / canvasRatio));
        }
    };

    const applyGameOnly = async () => {
        const script = `(() => {
            const root = document.documentElement;
            const canvas = document.getElementById('canvas');
            let style = document.getElementById('lc-game-only');

            if (${!gameOnly}) {
                style?.remove();
                root.style.removeProperty('--lc-game-ratio');
                return null;
            }

            if (!style) {
                style = document.createElement('style');
                style.id = 'lc-game-only';
                style.textContent = ${JSON.stringify(GAME_ONLY_CSS)};
                document.head.appendChild(style);
            }

            if (!canvas || !canvas.width || !canvas.height) {
                return null;
            }

            const ratio = canvas.width / canvas.height;
            root.style.setProperty('--lc-game-ratio', ratio);
            return ratio;
        })()`;

        const ratios = await Promise.all(win.webContents.mainFrame.framesInSubtree
            .map((frame) => frame.executeJavaScript(script).catch(() => null)));
        const ratio = ratios.find((r) => r);

        if (ratio && ratio !== canvasRatio) {
            canvasRatio = ratio;
            updateLayout();
        }
    };

    const setGameOnly = (enabled) => {
        gameOnly = enabled;
        menu.getMenuItemById('game-only').checked = enabled;
        updateLayout();
        applyGameOnly();
    };

    const setGame = (id) => {
        game = id;
        writeSettings({ ...readSettings(), game });
        menu.getMenuItemById(`game-${id}`).checked = true;
    };

    const confirmLeaveGame = () => !onClientPage || dialog.showMessageBoxSync(win, {
        type: 'warning',
        title: 'Lost City Launcher',
        message: 'Leave the game?',
        buttons: ['Leave', 'Stay'],
        defaultId: 1,
        cancelId: 1
    }) === 0;

    const commands = [
        ...[...GAMES.keys()].map((id, i) => ({
            id: `game-${id}`,
            menu: 'game',
            label: GAMES.get(id).label,
            type: 'radio',
            checked: () => id === game,
            shortcuts: [{ key: String(i + 1), mod: true }],
            run: () => {
                if (!confirmLeaveGame()) {
                    menu.getMenuItemById(`game-${game}`).checked = true;
                    return;
                }

                setGame(id);
                load(GAMES.get(id).url);
            }
        })),
        {
            menu: 'game',
            separator: true,
            label: 'Back',
            shortcuts: isMac ? [{ key: '[', mod: true }] : [{ key: 'ArrowLeft', alt: true }],
            run: () => {
                const history = win.webContents.navigationHistory;
                if (history.canGoBack() && confirmLeaveGame()) {
                    history.goBack();
                }
            }
        },
        {
            menu: 'game',
            label: 'Forward',
            shortcuts: isMac ? [{ key: ']', mod: true }] : [{ key: 'ArrowRight', alt: true }],
            run: () => {
                const history = win.webContents.navigationHistory;
                if (history.canGoForward() && confirmLeaveGame()) {
                    history.goForward();
                }
            }
        },
        {
            menu: 'game',
            label: 'Home',
            shortcuts: isMac ? [{ key: 'h', mod: true, shift: true }] : [{ key: 'h', mod: true }],
            run: () => confirmLeaveGame() && load(GAMES.get(game).url)
        },
        {
            menu: 'view',
            label: 'Reload',
            shortcuts: isMac ? [{ key: 'r', mod: true }] : [{ key: 'F5' }, { key: 'r', mod: true }],
            run: () => confirmLeaveGame() && win.reload()
        },
        {
            menu: 'view',
            label: 'Force Reload',
            shortcuts: isMac
                ? [{ key: 'r', mod: true, shift: true }]
                : [{ key: 'F5', mod: true }, { key: 'r', mod: true, shift: true }],
            run: () => confirmLeaveGame() && win.webContents.reloadIgnoringCache()
        },
        {
            menu: 'view',
            separator: true,
            label: 'Actual Size',
            shortcuts: [{ key: '0', mod: true }],
            run: () => {
                win.webContents.zoomFactor = 1.0;
            }
        },
        {
            menu: 'view',
            label: 'Zoom In',
            shortcuts: [{ key: '=', mod: true }, { key: '+', mod: true }, { key: '+', mod: true, shift: true }],
            run: () => zoom(0.1)
        },
        {
            menu: 'view',
            label: 'Zoom Out',
            shortcuts: [{ key: '-', mod: true }],
            run: () => zoom(-0.1)
        },
        {
            menu: 'view',
            separator: true,
            label: 'Toggle Full Screen',
            shortcuts: isMac ? [{ key: 'f', mod: true, ctrl: true }, { key: 'F11' }] : [{ key: 'F11' }],
            run: () => win.setFullScreen(!win.isFullScreen())
        },
        {
            available: () => win.isFullScreen(),
            shortcuts: [{ key: 'Escape' }],
            run: () => win.setFullScreen(false)
        },
        {
            id: 'game-only',
            menu: 'view',
            label: 'Game Only',
            type: 'checkbox',
            checked: () => gameOnly,
            available: () => onClientPage,
            shortcuts: [{ key: 'f', mod: true, shift: true }],
            run: () => setGameOnly(!gameOnly)
        },
        {
            available: () => gameOnly && onClientPage,
            shortcuts: [{ key: 'Escape' }],
            run: () => setGameOnly(false)
        },
        {
            menu: 'help',
            label: 'Keyboard Shortcuts',
            shortcuts: [{ key: 'F1' }],
            run: () => showShortcuts()
        }
    ];

    const showShortcuts = () => dialog.showMessageBox(win, {
        type: 'info',
        title: 'Lost City Launcher',
        message: 'Keyboard Shortcuts',
        detail: [
            'Menu: Alt',
            ...commands
                .filter((command) => command.label && command.menu !== 'help')
                .map((command) => `${command.label}: ${command.shortcuts.map(shortcutLabel).join(', ').replace(/CmdOrCtrl/g, 'Ctrl')}`),
            'Exit Game Only: Escape'
        ].join('\n')
    });

    const isAvailable = (command) => !command.available || command.available();

    const menuItems = (menu) => commands
        .filter((command) => command.menu === menu)
        .flatMap((command) => [
            ...(command.separator ? [{ type: 'separator' }] : []),
            {
                id: command.id,
                label: command.label,
                type: command.type,
                checked: command.checked ? command.checked() : false,
                enabled: isAvailable(command),
                accelerator: shortcutLabel(command.shortcuts[0]),
                registerAccelerator: false,
                click: command.run
            }
        ]);

    menu = Menu.buildFromTemplate([
        ...(isMac ? [{ role: 'appMenu' }, { role: 'editMenu' }] : []),
        { label: 'Game', submenu: menuItems('game') },
        { label: 'View', submenu: menuItems('view') },
        ...(isMac ? [{ role: 'windowMenu' }] : [{ label: 'Help', submenu: menuItems('help') }])
    ]);
    Menu.setApplicationMenu(menu);

    win.webContents.on('did-frame-finish-load', () => {
        if (gameOnly && onClientPage) {
            applyGameOnly();
        }
    });

    load(GAMES.get(game).url);

    win.once('ready-to-show', () => {
        win.show();
    });

    setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) {
            win.show();
        }
    }, SHOW_WINDOW_FALLBACK_MS);

    win.on('enter-full-screen', updateLayout);
    win.on('leave-full-screen', updateLayout);

    win.on('closed', () => {
        for (const other of BrowserWindow.getAllWindows()) {
            other.close();
        }
    });

    // -3 is ERR_ABORTED, raised when a navigation is replaced or cancelled
    win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3 || !/^https?:/.test(validatedURL)) {
            return;
        }

        win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: validatedURL } }).catch(() => {});
        win.show();
    });

    win.webContents.on('did-navigate', (event, url) => {
        const { protocol, hostname, pathname } = new URL(url);
        const id = [...GAMES.keys()].find((key) => new URL(GAMES.get(key).url).hostname === hostname);

        if (id && id !== game) {
            setGame(id);
        }

        onClientPage = protocol === 'https:' && pathname === '/client';
        canvasRatio = null;
        menu.getMenuItemById('game-only').enabled = onClientPage;
        updateLayout();

        if (!onClientPage) {
            showPendingPrompt();
        }
    });

    win.webContents.on('zoom-changed', (event, zoomDirection) => {
        zoom(zoomDirection === 'in' ? 0.1 : -0.1);
    });

    win.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') {
            return;
        }

        const command = commands.find((c) => isAvailable(c) && c.shortcuts.some((shortcut) => matchesShortcut(input, shortcut)));

        if (command) {
            event.preventDefault();
            command.run();
        }
    });
}

const isSquirrelEvent = handleSquirrelEvent();

app.whenReady().then(() => {
    if (isSquirrelEvent) {
        return;
    }

    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
        callback(isAllowed(contents.getURL()) &&
            ['fullscreen', 'pointerLock', 'clipboard-sanitized-write'].includes(permission));
    });

    createWindow();
    startUpdater({
        parent: () => (mainWindow?.isDestroyed() === false ? mainWindow : null),
        canPrompt: () => !onClientPage
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (!isMac) {
        app.quit();
    }
});

app.on('web-contents-created', (event, contents) => {
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

    contents.on('will-navigate', (event, url) => {
        if (!isAllowed(url)) {
            event.preventDefault();
            openExternal(url);
        }
    });

    contents.on('will-redirect', (event, url) => {
        if (!isAllowed(url)) {
            event.preventDefault();
            openExternal(url);
        }
    });

    contents.on('did-create-window', (child) => {
        if (!isMac) {
            child.removeMenu();
        }
    });

    contents.setWindowOpenHandler(({ url }) => {
        if (isAllowed(url)) {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: { backgroundColor: '#000000', icon: ICON_PATH }
            };
        }

        openExternal(url);
        return { action: 'deny' };
    });
});
