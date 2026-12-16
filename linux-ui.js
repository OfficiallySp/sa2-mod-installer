// Linux / Steam Deck UI for the SA2 Mod Installer.
//
// Loaded before renderer.js. On Windows it does nothing and sets
// window.linuxUI = null, so the existing wizard is unchanged. On Linux it adds
// the `platform-linux` body class (which reveals `.linux-only` elements) and
// drives the Proton / Protontricks setup panel on the final step.
(function () {
    'use strict';

    const api = window.api;
    if (!api || api.platform !== 'linux' || !api.linux) {
        window.linuxUI = null;
        return;
    }

    document.body.classList.add('platform-linux');

    const FLAVOR_LABELS = {
        native: 'Steam',
        flatpak: 'Steam (Flatpak)',
        snap: 'Steam (Snap)',
        unknown: 'Steam library'
    };

    let gamePath = null;
    let lastStatus = null;
    let busy = false;
    let pendingAutoLaunch = false;

    const $ = (id) => document.getElementById(id);

    function make(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // ------------------------------------------------------------------
    // Detection step
    // ------------------------------------------------------------------

    function renderDetectInfo(result) {
        const box = $('linux-detect-info');
        if (!box) return;
        box.textContent = '';

        const steam = (result && result.steam) || {};
        const unmounted = steam.unmountedLibraries || [];

        if (result && result.found) {
            box.appendChild(make('p', null, `Found in ${FLAVOR_LABELS[steam.flavor] || 'Steam'} library: ${steam.library || 'unknown'}`));
            box.appendChild(make('p', null, steam.prefixExists
                ? `Proton prefix (app 213610): ${steam.prefixPath}`
                : 'Proton prefix not created yet. Before opening SA Mod Manager, launch Sonic Adventure 2 once from Steam and then close it.'));
            const others = (result.candidates || []).slice(1);
            if (others.length) {
                box.appendChild(make('p', null, `Also found: ${others.map((c) => c.path).join(', ')}. Use Browse... to pick a different copy.`));
            }
        } else if (unmounted.length) {
            box.appendChild(make('p', null, `These Steam libraries are not mounted (SD card or drive removed?): ${unmounted.join(', ')}`));
        } else {
            box.textContent = '';
        }
        box.classList.toggle('hidden', box.childNodes.length === 0);
    }

    function onDetectResult(result) {
        if (result && result.found) gamePath = result.path;
        renderDetectInfo(result);
    }

    function onGamePathSelected(selectedPath) {
        gamePath = selectedPath;
        const box = $('linux-detect-info');
        if (box) {
            box.textContent = '';
            box.classList.add('hidden');
        }
    }

    // ------------------------------------------------------------------
    // Setup panel (final step)
    // ------------------------------------------------------------------

    function setBusy(isBusy, message) {
        busy = isBusy;
        ['linux-refresh-btn', 'linux-grant-btn', 'linux-prereq-btn', 'linux-launch-btn'].forEach((id) => {
            const btn = $(id);
            if (btn) btn.disabled = isBusy || btn.dataset.blocked === 'true';
        });
        const note = $('linux-busy');
        if (note) {
            note.textContent = message || '';
            note.classList.toggle('hidden', !isBusy || !message);
        }
        // Don't let the user close the wizard mid-task.
        const onComplete = document.getElementById('step-complete').classList.contains('active');
        if (onComplete) {
            ['next-btn', 'cancel-btn'].forEach((id) => {
                const btn = $(id);
                if (btn) btn.disabled = isBusy;
            });
        }
    }

    function setBlocked(id, blocked) {
        const btn = $(id);
        if (!btn) return;
        btn.dataset.blocked = blocked ? 'true' : 'false';
        btn.disabled = busy || blocked;
    }

    function addCheck(list, state, label, detail) {
        const li = make('li', `linux-check linux-check-${state}`);
        const icon = { ok: '✅', bad: '❌', warn: '⚠️', info: 'ℹ️' }[state] || '•';
        li.appendChild(make('span', 'linux-check-icon', icon));
        const text = make('span', 'linux-check-text');
        text.appendChild(make('strong', null, label));
        if (detail) text.appendChild(make('span', 'linux-check-detail', ` — ${detail}`));
        li.appendChild(text);
        list.appendChild(li);
    }

    function isStatus(status) {
        return Boolean(status && status.platform === 'linux');
    }

    function renderStatus(status) {
        const list = $('linux-checklist');
        const issuesBox = $('linux-issues');
        const commands = $('linux-commands');
        if (!list || !isStatus(status)) return;
        lastStatus = status;

        list.textContent = '';
        const pt = status.protontricks || {};
        addCheck(list, pt.available ? 'ok' : 'bad', 'Protontricks',
            pt.available ? (pt.kind === 'flatpak' ? `Flatpak (${pt.scope || 'user'})` : 'native') : 'not installed');

        const wt = status.winetricks;
        if (wt) {
            let state = 'ok';
            let detail = wt.version ? `version ${wt.version}` : 'found';
            if (!wt.found) {
                state = 'bad';
                detail = 'not found';
            } else if ((wt.unsupportedVerbs || []).length) {
                state = 'bad';
                detail = `too old: no ${wt.unsupportedVerbs.join(', ')}`;
            } else if (!wt.verified) {
                state = 'warn';
                detail = 'could not check which verbs it supports';
            } else {
                detail += `, supports ${(status.verbs || []).join(' + ')}`;
            }
            addCheck(list, state, 'winetricks', detail);
        }

        const fa = status.flatpakAccess;
        if (fa) {
            const describe = (items) => items.map((g) => `${g.path}${g.mode === 'ro' ? ' (read-only)' : ''}`).join(', ');
            addCheck(list, fa.ok ? 'ok' : 'bad', 'Flatpak access to Steam libraries',
                fa.ok ? 'OK' : `missing: ${describe([...(fa.grants || []), ...(fa.refused || [])])}`);
        }

        const prefix = status.prefix || {};
        addCheck(list, prefix.exists ? 'ok' : 'bad', `SA2 Proton prefix (app ${status.appId})`,
            prefix.exists ? prefix.path : 'not created yet');

        if (prefix.exists) {
            const found = (prefix.dotnetVersions || []).join(', ');
            addCheck(list, prefix.dotnetDesktop ? 'ok' : 'bad', `.NET ${status.dotnetMajor} Desktop Runtime (x64)`,
                prefix.dotnetDesktop
                    ? `installed (${found})`
                    : `not installed (needed by SA Mod Manager)${found ? `; found other versions: ${found}` : ''}`);
            addCheck(list, prefix.vcRedist ? 'ok' : 'info', 'Visual C++ 2015-2022 runtime',
                prefix.vcRedist ? 'installed' : 'not verified (needed by the SA2 Mod Loader)');
        }

        addCheck(list, status.manager && status.manager.exists ? 'ok' : 'bad', 'SA Mod Manager',
            status.manager && status.manager.exists ? status.manager.path : 'not found in the game folder');

        if (status.isSteamDeck) {
            addCheck(list, 'info', 'Steam Deck', 'use Desktop Mode for this setup; mods then work in Game Mode too');
        }

        // Issues
        issuesBox.textContent = '';
        (status.issues || []).forEach((issue) => issuesBox.appendChild(make('p', null, issue.message)));
        issuesBox.classList.toggle('hidden', !(status.issues || []).length);

        // Buttons
        const grantBtn = $('linux-grant-btn');
        const needsGrant = Boolean(fa && (fa.grants || []).length);
        grantBtn.classList.toggle('hidden', !needsGrant);
        setBlocked('linux-grant-btn', !needsGrant);

        const prereqBtn = $('linux-prereq-btn');
        prereqBtn.textContent = prefix.dotnetDesktop
            ? '1. Re-check / repair .NET + VC++'
            : '1. Install .NET + VC++ into SA2 prefix';
        setBlocked('linux-prereq-btn', !status.canInstallPrerequisites);
        setBlocked('linux-launch-btn', !status.canLaunchManager);

        // Manual commands
        const c = status.commands || {};
        const lines = [];
        if (c.install) lines.push('# Install Protontricks (Flatpak)', c.install, '');
        if (fa && fa.command) {
            lines.push('# Let the Protontricks Flatpak access the Steam libraries SA2 uses', fa.command,
                '# To undo, remove these folders from Protontricks in Flatseal.', '');
        }
        lines.push(`# Install ${(status.verbs || []).join(' + ')} into SA2's Proton prefix`, c.prerequisites || '', '');
        lines.push('# Open SA Mod Manager inside SA2\'s Proton prefix', c.launch || '');
        commands.textContent = lines.join('\n');
    }

    function showMessage(kind, text) {
        const box = $('linux-result');
        if (!box) return;
        box.className = kind === 'ok' ? 'success-box' : kind === 'warn' ? 'warning-box' : 'error-box';
        box.textContent = text;
        box.classList.toggle('hidden', !text);
    }

    function appendLog(line) {
        const log = $('linux-log');
        if (!log) return;
        log.classList.remove('hidden');
        log.textContent += line + '\n';
        // Keep the log bounded.
        if (log.textContent.length > 60000) log.textContent = log.textContent.slice(-50000);
        log.scrollTop = log.scrollHeight;
    }

    async function refresh() {
        if (!gamePath || busy) return;
        setBusy(true, 'Checking Proton setup...');
        let status = null;
        try {
            status = await api.linux.getStatus(gamePath);
            if (isStatus(status)) renderStatus(status);
            else showMessage('error', (status && status.message) || 'Could not check the Proton setup.');
        } catch (error) {
            showMessage('error', `Could not check the Proton setup: ${error.message}`);
        } finally {
            setBusy(false);
        }
        if (pendingAutoLaunch && isStatus(status)) {
            pendingAutoLaunch = false;
            // Only open it automatically when it can actually start.
            if (status.canLaunchManager && status.prefix && status.prefix.dotnetDesktop) await launchManager();
        }
    }

    async function installPrerequisites() {
        if (!gamePath || busy || !lastStatus) return;
        const verbs = (lastStatus.verbs || []).join(' and ');
        if (!confirm(`Install ${verbs} into Sonic Adventure 2's Proton prefix with Protontricks?\n\n` +
            'This downloads about 100 MB from Microsoft and can take 5-15 minutes. Installer windows may appear; ' +
            'keep this window open until it finishes.')) {
            return;
        }
        showMessage(null, '');
        const log = $('linux-log');
        if (log) log.textContent = '';
        setBusy(true, 'Installing prerequisites with Protontricks... this can take a while.');
        try {
            const result = await api.linux.installPrerequisites(gamePath);
            if (result.status) renderStatus(result.status);
            if (result.ok) {
                const warn = (result.warnings || []).join(' ');
                showMessage(warn ? 'warn' : 'ok', `.NET ${result.status.dotnetMajor} Desktop Runtime is installed in SA2's prefix. You can now open SA Mod Manager.${warn ? ` Note: ${warn}` : ''}`);
            } else {
                showMessage('error', result.message || 'Installing prerequisites failed.');
            }
        } catch (error) {
            showMessage('error', error.message);
        } finally {
            setBusy(false);
        }
    }

    async function launchManager() {
        if (!gamePath || busy) return;
        showMessage(null, '');
        setBusy(true, 'Starting SA Mod Manager through Protontricks...');
        try {
            let result = await api.launchModManager({ gamePath });
            if (!result.ok && result.code === 'dotnet-missing') {
                setBusy(false);
                if (confirm(`${result.message}\n\nOpen it anyway?`)) {
                    setBusy(true, 'Starting SA Mod Manager through Protontricks...');
                    result = await api.launchModManager({ gamePath, force: true });
                }
            }
            if (result.status) renderStatus(result.status);
            if (result.ok) {
                showMessage('ok', 'SA Mod Manager is starting (the first start under Proton can take a minute). ' +
                    'Check the game path, install the loader if prompted, enable your mods and click Save.');
            } else {
                showMessage('error', result.message || 'SA Mod Manager could not be started.');
                if (result.output) appendLog(result.output);
            }
        } catch (error) {
            showMessage('error', error.message);
        } finally {
            setBusy(false);
        }
    }

    async function grantAccess() {
        if (!gamePath || busy || !lastStatus || !lastStatus.flatpakAccess) return;
        const fa = lastStatus.flatpakAccess;
        const list = (fa.grants || []).map((g) => `  ${g.path} (${g.mode === 'ro' ? 'read-only' : 'read/write'})`).join('\n');
        if (!confirm('Allow the Protontricks Flatpak to access these folders?\n\n' + list + '\n\n' +
            `This runs (for your user only):\n${fa.command}\n\n` +
            'To undo, remove just these folder permissions in Flatseal under Protontricks.')) {
            return;
        }
        setBusy(true, 'Updating Flatpak permissions...');
        try {
            const result = await api.linux.grantFlatpakAccess(gamePath, fa.grants);
            if (result.status) renderStatus(result.status);
            showMessage(result.ok ? 'ok' : 'error', result.ok ? 'Protontricks can now access the Steam libraries SA2 uses.' : result.message);
        } catch (error) {
            showMessage('error', error.message);
        } finally {
            setBusy(false);
        }
    }

    function onCompleteStep(currentGamePath, { autoLaunch = false } = {}) {
        if (currentGamePath) gamePath = currentGamePath;
        pendingAutoLaunch = Boolean(autoLaunch);
        refresh();
    }

    api.linux.onTaskOutput((data) => {
        if (data && typeof data.line === 'string') appendLog(data.line);
    });

    document.addEventListener('DOMContentLoaded', () => {
        const bind = (id, fn) => {
            const btn = $(id);
            if (btn) btn.addEventListener('click', fn);
        };
        bind('linux-refresh-btn', refresh);
        bind('linux-grant-btn', grantAccess);
        bind('linux-prereq-btn', installPrerequisites);
        bind('linux-launch-btn', launchManager);
    });

    window.linuxUI = { onDetectResult, onGamePathSelected, onCompleteStep, refresh };
})();
