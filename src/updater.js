const { app, autoUpdater, dialog, net, shell } = require('electron');
const { updateElectronApp } = require('update-electron-app');

const RELEASES_API = 'https://api.github.com/repos/LostCityRS/Launcher/releases/latest';
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SQUIRREL_FIRST_RUN_DELAY_MS = 60 * 1000;
const SUMMARY_LENGTH = 200;

let options = { parent: () => null, canPrompt: () => true };
let pendingPrompt = null;

function showPendingPrompt() {
    if (!pendingPrompt || !options.canPrompt()) {
        return;
    }

    const prompt = pendingPrompt;
    pendingPrompt = null;
    prompt();
}

function isNewer(tag, current) {
    const latest = tag.replace(/^v/, '').split('.').map(Number);
    const installed = current.split('.').map(Number);

    for (let i = 0; i < 3; i++) {
        if ((latest[i] || 0) !== (installed[i] || 0)) {
            return (latest[i] || 0) > (installed[i] || 0);
        }
    }

    return false;
}

async function fetchLatestRelease() {
    const res = await net.fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) {
        throw new Error(`GitHub releases returned ${res.status}`);
    }

    const { tag_name: tag, html_url: url, body } = await res.json();

    const summary = (body || '')
        .split(/\r?\n/)
        .filter((line) => !/^\s*#/.test(line))
        .map((line) => line
            .replace(/^\s*([-*+]|\d+\.)\s+/, '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/[*_`]/g, '')
            .trim())
        .find(Boolean) || '';

    return {
        tag,
        url,
        summary: summary.length > SUMMARY_LENGTH ? `${summary.slice(0, SUMMARY_LENGTH - 3)}...` : summary
    };
}

function startSquirrelUpdater() {
    let prompted = false;

    updateElectronApp({
        updateInterval: '1 hour',
        onNotifyUser: ({ releaseName }) => {
            if (prompted) {
                return;
            }
            prompted = true;

            pendingPrompt = async () => {
                let summary = '';
                try {
                    ({ summary } = await fetchLatestRelease());
                } catch {}

                const { response } = await dialog.showMessageBox(options.parent(), {
                    type: 'info',
                    title: 'Lost City Launcher',
                    message: releaseName ? `Update ready: ${releaseName}` : 'Update ready',
                    detail: summary,
                    buttons: ['Restart now', 'Later'],
                    defaultId: 1,
                    cancelId: 1
                });

                if (response === 0) {
                    autoUpdater.quitAndInstall();
                }
            };
            showPendingPrompt();
        }
    });
}

function startReleaseNotifier() {
    let notifiedTag = null;

    const check = async () => {
        try {
            const { tag, url, summary } = await fetchLatestRelease();
            if (tag === notifiedTag || !isNewer(tag, app.getVersion())) {
                return;
            }
            notifiedTag = tag;

            pendingPrompt = async () => {
                const { response } = await dialog.showMessageBox(options.parent(), {
                    type: 'info',
                    title: 'Lost City Launcher',
                    message: `Update available: ${tag}`,
                    detail: summary,
                    buttons: ['Download', 'Later'],
                    defaultId: 1,
                    cancelId: 1
                });

                if (response === 0) {
                    shell.openExternal(url);
                }
            };
            showPendingPrompt();
        } catch {}
    };

    check();
    setInterval(check, CHECK_INTERVAL_MS);
}

function startUpdater(updaterOptions) {
    options = { ...options, ...updaterOptions };

    if (!app.isPackaged) {
        return;
    }

    if (process.platform !== 'win32') {
        startReleaseNotifier();
    } else if (process.argv.includes('--squirrel-firstrun')) {
        // Squirrel holds its update lock briefly after install
        setTimeout(startSquirrelUpdater, SQUIRREL_FIRST_RUN_DELAY_MS);
    } else {
        startSquirrelUpdater();
    }
}

module.exports = { startUpdater, showPendingPrompt };
