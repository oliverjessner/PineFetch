import appInfo from './vendor/app-info.js';
import { t } from './i18n.js';
import { createAboutModal, toast } from './vendor/oli-designsystem/index.js';

export const createAboutView = ({ api, document = globalThis.document, onError }) => {
    let modal = null;
    let opening = null;
    let initialization = null;
    let draining = null;
    let drainAgain = false;
    let unsubscribe = null;
    let cancelWait = null;
    let disposed = false;

    const report = (message, error) => {
        if (!disposed) onError(message, error);
    };
    const waitForOtherDialogs = () =>
        new Promise(resolve => {
            const finish = () => {
                document.removeEventListener('close', check, true);
                observer.disconnect();
                cancelWait = null;
                resolve();
            };
            const check = () => {
                if (disposed || ![...document.querySelectorAll('dialog[open]')].some(dialog => dialog !== modal.node))
                    finish();
            };
            const observer = new document.defaultView.MutationObserver(check);
            cancelWait = finish;
            document.addEventListener('close', check, true);
            observer.observe(document.body, { childList: true, subtree: true });
            check();
        });

    const open = (trigger = document.activeElement) => {
        if (disposed) return Promise.resolve(null);
        if (opening) return opening;
        if (modal?.node.open) return Promise.resolve(modal.node);
        // Keep the initiating control even when native metadata or another modal delays opening.
        const opener = trigger;
        const pending = (async () => {
            if (!modal) {
                const [appName, version] = api.available
                    ? await Promise.all([api.getAppName(), api.getAppVersion()])
                    : [appInfo.appName, appInfo.version];
                if (disposed) return null;
                if (typeof appName !== 'string' || !appName.trim() || typeof version !== 'string' || !version.trim()) {
                    throw new Error(t('Native app name or version is unavailable.'));
                }
                modal = createAboutModal({
                    appName,
                    language: document.documentElement.lang,
                    version,
                    logo: appInfo.logo,
                    description: t('A desktop app for acquiring and analyzing videos, audio and text.'),
                    author: 'Oliver Jessner',
                    license: 'MIT',
                    website: api.available ? 'https://oliverjessner.at/pinefetch' : undefined,
                    sourceCode: api.available ? 'https://github.com/oliverjessner/PineFetch' : undefined,
                    onOpenExternal: url => api.openExternalUrl({ url }),
                    document,
                });
                modal.node.addEventListener('oj:openerror', () => {
                    if (!disposed)
                        toast(t('Could not open link.'), {
                            type: 'error',
                            dismissLabel: t('Dismiss notification'),
                            root: modal.node,
                        });
                });
                document.body.append(modal.node);
            }
            await waitForOtherDialogs();
            if (disposed) return null;
            // A deferred parent dialog may have closed or the original view may now be hidden.
            const returnFocus =
                opener?.isConnected && !opener.closest('[hidden], [inert], dialog:not([open])')
                    ? opener
                    : document.activeElement;
            modal.open(returnFocus);
            return modal.node;
        })()
            .catch(error => {
                report(t('Could not load app information.'), error);
                return null;
            })
            .finally(() => {
                if (opening === pending) opening = null;
            });
        opening = pending;
        return pending;
    };

    const consumeNativeRequest = (trigger = document.activeElement) => {
        if (disposed) return Promise.resolve();
        drainAgain = true;
        if (draining) return draining;
        const pending = (async () => {
            while (drainAgain && !disposed) {
                drainAgain = false;
                if ((await api.takeAboutRequest()) && !disposed) void open(trigger);
            }
        })()
            .catch(error => report(t('Could not open About.'), error))
            .finally(() => {
                if (draining === pending) draining = null;
            });
        draining = pending;
        return pending;
    };
    const initialize = () => {
        if (disposed || !api.available || !api.eventsAvailable) return Promise.resolve();
        if (initialization) return initialization;
        initialization = (async () => {
            try {
                const stop = await api.onAboutRequested(() => void consumeNativeRequest());
                if (disposed) {
                    stop();
                    return;
                }
                unsubscribe = stop;
            } catch (error) {
                report(t('Could not listen for About requests.'), error);
            }
            if (!disposed) await consumeNativeRequest();
        })();
        return initialization;
    };
    return {
        open,
        initialize,
        updateLanguage() {
            if (!modal || modal.node.open) return;
            modal.dispose();
            modal.node.remove();
            modal = null;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            unsubscribe?.();
            cancelWait?.();
            modal?.dispose();
            modal?.node.remove();
        },
    };
};
