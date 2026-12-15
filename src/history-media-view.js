import { setLabel, t } from './i18n.js';
const safeMediaSuffix = /\.(?:mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|flac|aac|ogg|opus)$/i;
export const canOpenImportedFile = entry =>
    safeMediaSuffix.test(entry?.filename || '') && safeMediaSuffix.test(entry?.output_path || '');

export const historyThumbnailSource = (entry, api) => {
    const thumbnail = entry?.thumbnail;
    if (!thumbnail) return null;
    return entry.source === 'local' && !/^(?:https?:|data:|asset:)/i.test(thumbnail)
        ? api.fileSource(thumbnail)
        : thumbnail;
};

// Transcript and OCR share the saved video authorized by its History ID.
export const createHistoryMediaView = ({ root, api, onTime = () => {}, appendLog = () => {} }) => {
    const video = root.querySelector('video');
    const fallback = root.querySelector('[data-media-fallback]');
    const status = root.querySelector('[data-media-status]');
    let entry = null;
    let revision = 0;
    let requested = false;
    let pending = 0;
    let image = '';
    let localState = 'idle';
    let compatibilityAttempted = false;
    let unavailableNotified = false;
    let loadTimer;
    let leaseId = null;
    const releaseLease = id => {
        if (!id) return;
        void api.releaseHistoryMedia({ leaseId: id }).catch(() => {
            appendLog(
                '[local playback] Could not release the playback preview. Reopen PineFetch to retry cleanup.',
                true
            );
        });
    };
    const clearLoadTimer = () => clearTimeout(loadTimer);
    const renderFallback = () => {
        // Keep the selected OCR frame visible until local video decoding succeeds.
        const showImage = localState !== 'ready' && Boolean(image);
        fallback.hidden = !showImage;
        if (showImage && fallback.getAttribute('src') !== image) fallback.src = image;
        status.hidden = localState === 'ready' || showImage;
    };
    const notifyUnavailable = () => {
        if (unavailableNotified) return;
        unavailableNotified = true;
        root.dispatchEvent(new CustomEvent('pinefetch:media-unavailable'));
    };
    const stopVideo = () => {
        clearLoadTimer();
        video.hidden = true;
        video.pause();
        video.removeAttribute('src');
        video.load();
        const previous = leaseId;
        leaseId = null;
        releaseLease(previous);
    };
    const fallbackPlayer = message => {
        localState = 'unavailable';
        stopVideo();
        setLabel(status, message);
        renderFallback();
        notifyUnavailable();
    };
    const loadVideo = (source, request) => {
        let url;
        try {
            url = source?.path && api.fileSource(source.path);
            if (!url) throw new Error(t('The local playback file could not be opened.'));
        } catch (error) {
            releaseLease(source?.lease_id);
            throw error;
        }
        stopVideo();
        leaseId = source.lease_id || null;
        localState = 'loading';
        video.hidden = false;
        video.preload = 'auto';
        renderFallback();
        video.src = url;
        video.load();
        // Some platform decoders never report unsupported media as an error.
        loadTimer = setTimeout(() => {
            if (request === revision && localState === 'loading') void recoverPlayback();
        }, 12000);
    };
    const recoverPlayback = async () => {
        if (compatibilityAttempted) {
            fallbackPlayer(t('The local media could not be loaded. Reopen this tab to try again.'));
            return;
        }
        compatibilityAttempted = true;
        const request = revision;
        if (localState === 'ready' && Number.isFinite(video.currentTime)) pending = video.currentTime;
        localState = 'preparing';
        stopVideo();
        setLabel(status, 'Preparing local media for playback… This can take a few minutes.');
        renderFallback();
        notifyUnavailable();
        try {
            const source = await api.getHistoryMedia({ id: entry.id, compatible: true });
            if (request !== revision) {
                releaseLease(source?.lease_id);
                return;
            }
            setLabel(status, 'Loading local playback media…');
            loadVideo(source, request);
        } catch (error) {
            appendLog(`[local playback] ${error}`, true);
            if (request === revision)
                fallbackPlayer(t('The media could not be prepared for local playback. See Settings → Terminal Log.'));
        }
    };
    const seek = seconds => {
        pending = Math.max(0, Number(seconds) || 0);
        if (localState === 'loading' || localState === 'ready') {
            if (video.readyState >= 1)
                video.currentTime = Number.isFinite(video.duration) ? Math.min(pending, video.duration) : pending;
        }
    };
    video.addEventListener('loadedmetadata', () => {
        if (localState === 'loading') seek(pending);
    });
    const showDecodedVideo = () => {
        if (localState !== 'loading' || video.readyState < 2 || (entry?.medium !== 'audio' && !video.videoWidth))
            return;
        clearLoadTimer();
        localState = 'ready';
        unavailableNotified = false;
        renderFallback();
    };
    video.addEventListener('loadeddata', showDecodedVideo);
    video.addEventListener('canplay', showDecodedVideo);
    video.addEventListener('timeupdate', () => {
        if (localState === 'ready') onTime(video.currentTime);
    });
    video.addEventListener('error', () => {
        if (localState === 'loading' || localState === 'ready') void recoverPlayback();
    });
    fallback.addEventListener('error', () => {
        image = '';
        fallback.hidden = true;
        renderFallback();
    });
    return Object.freeze({
        setEntry: next => {
            revision++;
            clearLoadTimer();
            localState = 'idle';
            compatibilityAttempted = false;
            unavailableNotified = false;
            entry = next;
            requested = false;
            pending = 0;
            image = '';
            root.classList.toggle('pinefetch-audio-player', entry?.medium === 'audio');
            video.setAttribute('aria-label', entry?.medium === 'audio' ? t('Saved audio') : t('Saved video'));
            video.removeAttribute('poster');
            stopVideo();
            fallback.removeAttribute('src');
            fallback.hidden = true;
            status.hidden = false;
            setLabel(status, 'Select a timestamp to navigate the saved media.');
        },
        activate: async () => {
            if (requested || !entry?.id) return;
            requested = true;
            compatibilityAttempted = false;
            unavailableNotified = false;
            const request = revision;
            status.hidden = false;
            setLabel(status, 'Loading saved media…');
            try {
                const source = await api.getHistoryMedia({ id: entry.id });
                if (request !== revision) {
                    releaseLease(source?.lease_id);
                    return;
                }
                if (!source?.path) {
                    releaseLease(source?.lease_id);
                    fallbackPlayer(t('The saved media could not be opened. Check that the local file is available.'));
                    return;
                }
                loadVideo(source, request);
            } catch (error) {
                appendLog(`[local playback] ${error}`, true);
                if (request === revision)
                    fallbackPlayer(
                        entry?.source === 'local'
                            ? t(
                                  'The imported media is unavailable. Check its location or locate a missing reference from Overview.'
                              )
                            : t(
                                  'No saved video is available. Keep the video with the transcript or download the video to play it here.'
                              )
                    );
            }
        },
        seek,
        hasVideo: () => localState === 'ready',
        setFrame: src => {
            image = src || '';
            renderFallback();
        },
        pause: () => {
            revision++;
            clearLoadTimer();
            if (localState !== 'ready') {
                requested = false;
                localState = 'idle';
                stopVideo();
            }
            video.pause();
        },
    });
};
