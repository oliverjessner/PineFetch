import { t, setLabel } from './i18n.js';
import { confirmDialog, toast } from './vendor/oli-designsystem/index.js';
import { formatLocalDateTime } from './formatters.js';
export const createBrowserImportView = ({ els, api, appendLog, appendTextSpans }) => {
    const linkDumpExtensionRepoUrl = 'https://github.com/oliverjessner/PineFetch-Link-Dump';
    const state = { linkDump: null, generatedLinkDumpSecret: null };
    let linkDumpSyncPromise = null;
    const pendingConnectionActions = new Set();
    let serverActionPending = false;
    let secretMutationPending = false;
    let copyPending = false;

    const setServerActionPending = pending => {
        serverActionPending = pending;
        for (const control of [
            els.saveLinkDumpServerBtn,
            els.restartLinkDumpServerBtn,
            els.linkDumpPort,
            els.linkDumpServerEnabled,
        ])
            if (control) control.disabled = pending;
        for (const button of [els.saveLinkDumpServerBtn, els.restartLinkDumpServerBtn])
            button?.setAttribute('aria-busy', String(pending));
    };
    const setSecretMutationPending = pending => {
        secretMutationPending = pending;
        for (const control of [els.generateLinkDumpSecretBtn, els.linkDumpSecretName])
            if (control) control.disabled = pending;
        els.generateLinkDumpSecretBtn?.setAttribute('aria-busy', String(pending));
        for (const button of els.linkDumpSecretList?.querySelectorAll('button') || []) button.disabled = pending;
    };

    const formatDateTime = value => {
        if (!value) return '-';
        const date = new Date(`${value.replace(' ', 'T')}Z`);
        if (Number.isNaN(date.getTime())) return value;
        return formatLocalDateTime(date);
    };

    const statusLabel = value => {
        const normalized = `${value || ''}`.trim().toLowerCase();
        return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : t('Stopped');
    };

    const setLinkDumpStatusText = (message, isError = false) => {
        if (!els.linkDumpServerStatusText) return;
        setLabel(els.linkDumpServerStatusText, message || '');
        els.linkDumpServerStatusText.classList.toggle('oj-status-error', Boolean(message && isError));
        els.linkDumpServerStatusText.classList.toggle('oj-status-success', Boolean(message && !isError));
    };

    const setLinkDumpSecretStatus = (message, isError = false) => {
        if (!els.linkDumpSecretStatus) return;
        setLabel(els.linkDumpSecretStatus, message || '');
        els.linkDumpSecretStatus.classList.toggle('oj-status-error', Boolean(message && isError));
        els.linkDumpSecretStatus.classList.toggle('oj-status-success', Boolean(message && !isError));
    };

    const applyLinkDumpServerStatus = serverStatus => {
        if (!serverStatus || !els.linkDumpServerStatusBadge) return;
        if (state.linkDump) {
            state.linkDump = { ...state.linkDump, server_status: serverStatus };
        }
        const status = `${serverStatus.status || 'stopped'}`.toLowerCase();
        setLabel(els.linkDumpServerStatusBadge, statusLabel(status));
        els.linkDumpServerStatusBadge.classList.toggle('oj-badge-danger', status === 'error');
        els.linkDumpServerStatusBadge.classList.toggle('oj-badge-warning', status === 'stopped');
        els.linkDumpServerStatusBadge.classList.toggle('oj-badge-success', status === 'running');
        els.linkDumpServerStatusBadge.classList.toggle('oj-badge', true);

        if (status === 'running') {
            setLinkDumpStatusText('');
        } else if (status === 'error') {
            setLinkDumpStatusText(serverStatus.error_message || t('Link Dump Server could not start.'), true);
        } else {
            setLinkDumpStatusText('Link Dump Server is stopped.', false);
        }
    };

    const renderLinkDumpSecrets = secrets => {
        if (state.linkDump) {
            state.linkDump = { ...state.linkDump, secrets };
        }
        if (!els.linkDumpSecretList) return;
        const visibleSecrets = Array.isArray(secrets)
            ? secrets.filter(connection => `${connection.status || ''}`.toLowerCase() !== 'deleted')
            : [];
        els.linkDumpSecretHint.hidden = visibleSecrets.length > 0;
        const fragment = document.createDocumentFragment();

        visibleSecrets.forEach(connection => {
            const item = document.createElement('div');
            item.className = 'oj-panel oj-panel-compact pinefetch-link-dump-secret-item';

            const content = document.createElement('div');
            content.className = 'pinefetch-link-dump-secret-content';

            const title = document.createElement('div');
            title.className = 'pinefetch-link-dump-secret-title';
            title.textContent = connection.name || t('Link Dump Connection');

            const meta = document.createElement('div');
            meta.className = 'pinefetch-link-dump-secret-meta';
            appendTextSpans(meta, [
                t('Created {{value}}', { value: formatDateTime(connection.created_at) }),
                t('Last used {{value}}', { value: formatDateTime(connection.last_used_at) }),
            ]);

            content.append(title, meta);

            const actions = document.createElement('div');
            actions.className = 'oj-cluster pinefetch-link-dump-secret-actions';

            const badge = document.createElement('span');
            const status = `${connection.status || 'active'}`.toLowerCase();
            badge.className = `oj-badge ${
                status === 'active' ? 'oj-badge-success' : status === 'revoked' ? 'oj-badge-warning' : ''
            }`;
            setLabel(badge, statusLabel(status));
            actions.appendChild(badge);

            if (status === 'active') {
                const revokeBtn = document.createElement('button');
                revokeBtn.className = 'oj-button oj-button-ghost';
                revokeBtn.type = 'button';
                setLabel(revokeBtn, 'Revoke');
                revokeBtn.disabled = secretMutationPending;
                revokeBtn.onclick = () =>
                    confirmConnectionAction(connection.id, t('Revoke'), revokeLinkDumpSecret, revokeBtn);
                actions.appendChild(revokeBtn);
            }

            if (status !== 'deleted') {
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'oj-button oj-button-danger';
                deleteBtn.type = 'button';
                setLabel(deleteBtn, 'Delete');
                deleteBtn.disabled = secretMutationPending;
                deleteBtn.onclick = () =>
                    confirmConnectionAction(connection.id, t('Delete'), deleteLinkDumpSecret, deleteBtn);
                actions.appendChild(deleteBtn);
            }

            item.append(content, actions);
            fragment.appendChild(item);
        });
        els.linkDumpSecretList.replaceChildren(fragment);
    };

    const renderLinkDumpOverview = (overview, { server = true, secrets = true } = {}) => {
        if (!server && !secrets) return;
        state.linkDump ||= {};
        if (server) {
            const settings = overview?.settings || {};
            const serverStatus = overview?.server_status || {};
            state.linkDump = { ...state.linkDump, settings };
            if (els.linkDumpServerUrl) {
                els.linkDumpServerUrl.value =
                    serverStatus.url || `http://${settings.host || '127.0.0.1'}:${settings.port || 2255}`;
            }
            if (els.linkDumpPort) {
                els.linkDumpPort.value = settings.port || 2255;
            }
            if (els.linkDumpServerEnabled) {
                els.linkDumpServerEnabled.checked = settings.server_enabled !== false;
            }
            applyLinkDumpServerStatus(serverStatus);
        }
        if (secrets) renderLinkDumpSecrets(overview?.secrets || []);
    };

    const syncLinkDumpOverview = () => {
        if (!api.available) return Promise.resolve();
        if (linkDumpSyncPromise) return linkDumpSyncPromise;
        // Full overviews touch both sections. Mutations finish an existing read
        // first; no new full read may overtake their section-specific replies.
        if (serverActionPending || secretMutationPending) return Promise.resolve();

        linkDumpSyncPromise = (async () => {
            try {
                renderLinkDumpOverview(await api.getLinkDumpOverview());
            } catch (err) {
                setLinkDumpStatusText(t('Link Dump settings unavailable: {{value}}', { value: err }), true);
                appendLog(`[link-dump] ${err}`, true);
            }
        })().finally(() => {
            linkDumpSyncPromise = null;
        });
        return linkDumpSyncPromise;
    };

    const openLinkDumpExtensionRepo = async event => {
        event.preventDefault();
        const url = els.linkDumpExtensionRepoLink?.href || linkDumpExtensionRepoUrl;
        if (api.available) {
            try {
                await api.openExternalUrl({ url });
                return;
            } catch (err) {
                appendLog(`[link-dump] Could not open extension repository: ${err}`, true);
            }
        }
        window.open(url, '_blank', 'noopener,noreferrer');
    };

    const saveLinkDumpServer = async () => {
        if (!api.available || serverActionPending) return;
        const port = Number(els.linkDumpPort.value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            setLinkDumpStatusText(t('Port must be between 1 and 65535.'), true);
            return;
        }
        const enabled = Boolean(els.linkDumpServerEnabled.checked);

        setServerActionPending(true);
        try {
            await linkDumpSyncPromise;
            els.linkDumpPort.value = port;
            els.linkDumpServerEnabled.checked = enabled;
            const overview = await api.updateLinkDumpSettings({
                patch: {
                    server_enabled: enabled,
                    port,
                },
            });
            renderLinkDumpOverview(overview, { secrets: false });
            appendLog('[link-dump] server settings saved', false);
        } catch (err) {
            setLinkDumpStatusText(`${err}`, true);
            appendLog(`[link-dump] ${err}`, true);
        } finally {
            setServerActionPending(false);
        }
    };

    const restartLinkDumpServer = async () => {
        if (!api.available || serverActionPending) return;
        setServerActionPending(true);
        try {
            await linkDumpSyncPromise;
            applyLinkDumpServerStatus(await api.restartLinkDumpServer());
            appendLog('[link-dump] server restarted', false);
        } catch (err) {
            setLinkDumpStatusText(`${err}`, true);
            appendLog(`[link-dump] ${err}`, true);
        } finally {
            setServerActionPending(false);
        }
    };

    const generateLinkDumpSecret = async () => {
        if (!api.available || secretMutationPending) return;
        const name = els.linkDumpSecretName.value.trim() || null;
        setSecretMutationPending(true);
        let generatedSecret = null;
        try {
            await linkDumpSyncPromise;
            const generated = await api.createLinkDumpSecret({
                name,
            });
            generatedSecret = generated.secret;
            state.generatedLinkDumpSecret = generated.secret;
            els.generatedLinkDumpSecret.value = generated.secret;
            els.generatedLinkDumpSecretPanel.hidden = false;
            els.linkDumpSecretName.value = '';
            setLinkDumpSecretStatus(t('Secret generated.'));
            renderLinkDumpOverview(await api.getLinkDumpOverview(), { server: false });
        } catch (err) {
            setLinkDumpSecretStatus(
                generatedSecret
                    ? t('Secret generated. Connections could not be refreshed: {{value}}', { value: err })
                    : `${err}`,
                true
            );
            appendLog(`[link-dump] ${err}`, true);
        } finally {
            setSecretMutationPending(false);
        }
    };

    const copyGeneratedLinkDumpSecret = async () => {
        if (!state.generatedLinkDumpSecret || copyPending) return;
        const secret = state.generatedLinkDumpSecret;
        copyPending = true;
        els.copyGeneratedLinkDumpSecretBtn.disabled = true;
        els.copyGeneratedLinkDumpSecretBtn.setAttribute('aria-busy', 'true');
        try {
            await navigator.clipboard.writeText(secret);
            if (state.generatedLinkDumpSecret === secret) {
                state.generatedLinkDumpSecret = null;
                els.generatedLinkDumpSecret.value = '';
                els.generatedLinkDumpSecretPanel.hidden = true;
                setLinkDumpSecretStatus(t('Secret copied.'));
            }
            toast(t('Secret copied.'), { type: 'success', dismissLabel: t('Dismiss notification') });
        } catch (err) {
            if (state.generatedLinkDumpSecret === secret)
                setLinkDumpSecretStatus(t('Copy failed: {{value}}', { value: err }), true);
            appendLog(`[copy] ${err}`, true);
        } finally {
            copyPending = false;
            els.copyGeneratedLinkDumpSecretBtn.disabled = false;
            els.copyGeneratedLinkDumpSecretBtn.setAttribute('aria-busy', 'false');
        }
    };

    const revokeLinkDumpSecret = async id => {
        if (!api.available || secretMutationPending) return;
        setSecretMutationPending(true);
        try {
            await linkDumpSyncPromise;
            const secrets = await api.revokeLinkDumpSecret({ id });
            renderLinkDumpSecrets(secrets);
            setLinkDumpSecretStatus(t('Connection revoked.'));
        } catch (err) {
            setLinkDumpSecretStatus(`${err}`, true);
            appendLog(`[link-dump] ${err}`, true);
        } finally {
            setSecretMutationPending(false);
        }
    };

    const deleteLinkDumpSecret = async id => {
        if (!api.available || secretMutationPending) return;
        setSecretMutationPending(true);
        try {
            await linkDumpSyncPromise;
            const secrets = await api.deleteLinkDumpSecret({ id });
            renderLinkDumpSecrets(secrets);
            setLinkDumpSecretStatus(t('Connection deleted.'));
        } catch (err) {
            setLinkDumpSecretStatus(`${err}`, true);
            appendLog(`[link-dump] ${err}`, true);
        } finally {
            setSecretMutationPending(false);
        }
    };

    const confirmConnectionAction = async (id, label, action, trigger) => {
        if (secretMutationPending || pendingConnectionActions.has(id)) return;
        pendingConnectionActions.add(id);
        trigger.focus({ preventScroll: true });
        try {
            const confirmed = await confirmDialog({
                title: t(action === revokeLinkDumpSecret ? 'Revoke connection?' : 'Delete connection?'),
                message: t(
                    action === revokeLinkDumpSecret
                        ? 'Revoke this connection? Extensions using this secret will no longer be able to send links.'
                        : 'Delete this connection? Extensions using this secret will no longer be able to send links.'
                ),
                cancelLabel: t('Cancel'),
                confirmLabel: label,
                variant: 'danger',
            });
            if (confirmed) await action(id);
        } finally {
            pendingConnectionActions.delete(id);
        }
    };

    const bindEvents = () => {
        els.saveLinkDumpServerBtn.addEventListener('click', () => {
            void saveLinkDumpServer();
        });
        els.restartLinkDumpServerBtn.addEventListener('click', () => {
            void restartLinkDumpServer();
        });
        els.generateLinkDumpSecretBtn.addEventListener('click', () => {
            void generateLinkDumpSecret();
        });
        els.copyGeneratedLinkDumpSecretBtn.addEventListener('click', () => {
            void copyGeneratedLinkDumpSecret();
        });
        els.linkDumpExtensionRepoLink.addEventListener('click', event => {
            void openLinkDumpExtensionRepo(event);
        });
    };

    return Object.freeze({
        updateLanguage() {
            if (state.linkDump?.secrets) renderLinkDumpSecrets(state.linkDump.secrets);
        },
        applyLinkDumpServerStatus,
        bindEvents,
        hasOverview: () => Boolean(state.linkDump?.settings && Array.isArray(state.linkDump?.secrets)),
        syncLinkDumpOverview,
    });
};
