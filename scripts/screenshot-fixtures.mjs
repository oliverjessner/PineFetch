// This bridge exists only in the isolated screenshot browser, never in the app.
// Titles and thumbnails are cached YouTube oEmbed data; all other values are demos.
export const installScreenshotBridge = ({
    videos,
    version,
    ocr = null,
    social = null,
    keywords = null,
    tags = [],
    ai = null,
}) => {
    const listeners = new Map();
    const queue = [];
    let ready = false;
    const config = {
        default_output_dir: '/Users/demo/Downloads/PineFetch',
        selected_preset_key: 'best',
        faster_whisper_model: 'base',
        magic_import_enabled: true,
        id_import_enabled: false,
        cut_at_timestamp_enabled: true,
        save_captions: true,
        save_thumbnails: true,
        notifications_enabled: true,
        download_video_with_transcript: true,
        yt_dlp_path: '',
    };
    const presets = [
        ['best', 'bestvideo+bestaudio/best', false, null, false, false, '_best'],
        ['1080', 'bv*[height<=1080]+ba/b[height<=1080]', false, null, false, false, '__max'],
        ['audio_mp3', 'ba/b', true, 'mp3', false, false, null],
        ['audio_opus', 'ba/b', true, 'opus', false, false, null],
        ['text', 'ba/b', true, 'mp3', true, false, null],
        ['text_timestamps', 'ba/b', true, 'mp3', true, true, '_timestamps'],
    ].map(([key, format, extract_audio, audio_format, transcribe_text, transcribe_timestamps, filename_suffix]) => ({
        key,
        format,
        extract_audio,
        audio_format,
        transcribe_text,
        transcribe_timestamps,
        filename_suffix,
    }));
    const history = videos.map((video, index) => ({
        ...video,
        id: `history-${index + 1}`,
        source: 'youtube',
        platform: 'youtube',
        medium: 'video',
        filename: `${video.title}.mp4`,
        output_path: `${config.default_output_dir}/${video.title}.mp4`,
        completed_at: Date.parse('2026-09-20T09:30:00Z') - index * 3600000,
        upload_date: '20260919',
        duration_seconds: video.duration,
        file_size_bytes: (120 + index * 24) * 1024 * 1024,
        pinefetch_version: version,
    }));
    const searchKey = value =>
        String(value ?? '')
            .normalize('NFD')
            .toLowerCase()
            .replaceAll('ß', 'ss')
            .normalize('NFC');
    const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
    const tagDefinitions = tags
        .map(tag => ({
            id: tag.id,
            name: tag.name,
            description: tag.description,
            color: tag.color,
            created_at: tag.created_at,
            updated_at: tag.updated_at,
        }))
        .sort((left, right) => compare(searchKey(left.name), searchKey(right.name)) || compare(left.id, right.id));
    const tagAssignments = new Map(
        history.map(entry => [
            entry.id,
            new Set(tags.filter(tag => tag.video_urls.includes(entry.url)).map(tag => tag.id)),
        ])
    );
    const tagsFor = id => tagDefinitions.filter(tag => tagAssignments.get(id)?.has(tag.id));
    const taggedHistory = id => history.filter(entry => tagAssignments.get(entry.id)?.has(id));
    const tagAccounts = id => {
        const accounts = new Map();
        for (const entry of taggedHistory(id)) {
            if (!entry.uploader?.trim() || !entry.source?.trim()) continue;
            const verified = Boolean(entry.creator_source && entry.creator_id);
            const source = verified ? entry.creator_source : entry.source;
            // Match SQLite: downloads without creator IDs stay entry-scoped.
            const identity = verified ? entry.creator_id : `entry:${entry.id}`;
            const key = JSON.stringify([source, identity]);
            const account = accounts.get(key) || {
                history_entry_id: entry.id,
                uploader: entry.uploader,
                source,
                identity,
                content_count: 0,
                identity_verified: verified,
                latest_at: entry.completed_at,
            };
            account.content_count++;
            account.latest_at = Math.max(account.latest_at, entry.completed_at);
            if (entry.id < account.history_entry_id) {
                account.history_entry_id = entry.id;
                account.uploader = entry.uploader;
            }
            accounts.set(key, account);
        }
        return [...accounts.values()]
            .sort((left, right) => compare(left.source, right.source) || compare(left.identity, right.identity))
            .map(account => ({
                history_entry_id: account.history_entry_id,
                uploader: account.uploader,
                source: account.source,
                content_count: account.content_count,
                identity_verified: account.identity_verified,
                latest_at: account.latest_at,
            }));
    };
    const tagSummary = id => {
        const tag = tagDefinitions.find(tag => tag.id === id);
        if (!tag) throw new Error(`Unknown tag fixture: ${id}`);
        return { ...tag, content_count: taggedHistory(id).length, account_count: tagAccounts(id).length };
    };
    const tagPage = (entries, args) => {
        const offset = args.cursor ? JSON.parse(args.cursor).offset : args.offset || 0;
        const limit = args.limit || 20;
        const end = offset + limit;
        return structuredClone({
            entries: entries.slice(offset, end),
            total_count: entries.length,
            has_more: end < entries.length,
            next_cursor: end < entries.length ? JSON.stringify({ offset: end }) : null,
        });
    };
    const ocrHistoryId = history.find(entry => entry.url === ocr?.url)?.id;
    const ocrContent = ocr
        ? {
              history_entry_id: ocrHistoryId,
              text: null,
              result_format: 'frames',
              result_revision: 'screenshot-ocr-v1',
              result_created_at: Date.parse('2026-09-20T10:00:00Z'),
              last_attempt_id: 'screenshot-ocr-attempt',
              last_attempt_at: Date.parse('2026-09-20T09:59:00Z'),
              last_attempt_status: 'completed',
              last_error: null,
          }
        : null;
    const queueStatus = { auto_start: false, worker_running: false, paused: false };
    const emit = (name, payload) => {
        for (const handler of listeners.get(name) || []) handler({ payload: structuredClone(payload) });
    };
    globalThis.__pinefetchScreenshot = {
        get ready() {
            return ready;
        },
        get queuedUrls() {
            return queue.map(job => job.url);
        },
    };
    globalThis.__TAURI__ = {
        app: {
            getName: async () => 'PineFetch',
            getVersion: async () => version,
        },
        event: {
            listen: async (name, handler) => {
                if (!listeners.has(name)) listeners.set(name, new Set());
                listeners.get(name).add(handler);
                return () => listeners.get(name).delete(handler);
            },
        },
        core: {
            invoke: async (command, args = {}) => {
                switch (command) {
                    case 'take_about_request':
                        return false;
                    case 'get_download_presets':
                        return structuredClone(presets);
                    case 'get_config':
                        return structuredClone(config);
                    case 'get_navigation_request':
                        return null;
                    case 'get_queue':
                        return structuredClone(queue);
                    case 'get_local_imports':
                        return [];
                    case 'get_queue_status':
                        return structuredClone(queueStatus);
                    case 'initialize_cli':
                        ready = true;
                        return;
                    case 'load_info': {
                        const video = videos.find(video => video.url === args.url);
                        if (!video) throw new Error(`Missing screenshot fixture: ${args.url}`);
                        return structuredClone(video);
                    }
                    case 'enqueue_download': {
                        const id = `screenshot-${queue.length + 1}`;
                        queue.push({ ...args.request, id });
                        emit('queue:update', queue);
                        return id;
                    }
                    case 'cache_last_download_url':
                        config.last_download_url = args.url;
                        return;
                    case 'get_history':
                        return {
                            entries: structuredClone(history.slice(args.offset, args.offset + args.limit)),
                            has_more: false,
                            total_count: history.length,
                        };
                    case 'get_tag_choices':
                        return structuredClone(tagDefinitions);
                    case 'list_tags':
                        return structuredClone(tagDefinitions.map(tag => tagSummary(tag.id)));
                    case 'get_tag':
                        return structuredClone(tagSummary(args.id));
                    case 'get_history_tags':
                        return structuredClone(tagsFor(args.id));
                    case 'get_history_tags_batch':
                        return structuredClone(
                            (args.ids || []).map(id => ({ history_entry_id: id, tags: tagsFor(id) }))
                        );
                    case 'get_tag_content': {
                        tagSummary(args.id);
                        const query = searchKey((args.query || '').trim());
                        return tagPage(
                            taggedHistory(args.id).filter(entry =>
                                [entry.title, entry.uploader, entry.url].some(value => searchKey(value).includes(query))
                            ),
                            args
                        );
                    }
                    case 'get_tag_accounts': {
                        tagSummary(args.id);
                        const query = searchKey((args.query || '').trim());
                        return tagPage(
                            tagAccounts(args.id).filter(account => searchKey(account.uploader).includes(query)),
                            args
                        );
                    }
                    case 'get_history_stats':
                        return {
                            video_count: history.length,
                            total_file_size_bytes: history.reduce((sum, entry) => sum + entry.file_size_bytes, 0),
                            total_duration_seconds: history.reduce((sum, entry) => sum + entry.duration_seconds, 0),
                            source_counts: [{ source: 'youtube', count: history.length }],
                        };
                    case 'get_history_ocr': {
                        if (!ocrContent || args.id !== ocrHistoryId) return null;
                        if (args.resultRevision && args.resultRevision !== ocrContent.result_revision)
                            throw new Error('The screenshot OCR results changed.');
                        const search = (args.search || '').trim().toLocaleLowerCase();
                        const frames = ocr.frames.filter(frame => frame.full_text.toLocaleLowerCase().includes(search));
                        const offset = args.offset || 0;
                        const limit = args.limit || 100;
                        return structuredClone({
                            ...ocrContent,
                            frames: frames.slice(offset, offset + limit),
                            total_count: ocr.frames.length,
                            matched_count: frames.length,
                            offset,
                            has_more: offset + limit < frames.length,
                        });
                    }
                    case 'get_history_account': {
                        const entry = history.find(entry => entry.id === args.id);
                        if (!entry) throw new Error('Unknown account fixture');
                        const matching = history.filter(
                            row => row.source === entry.source && row.uploader === entry.uploader
                        );
                        const offset = args.offset || 0;
                        return {
                            source: entry.source,
                            uploader: entry.uploader,
                            saved: {
                                entries: structuredClone(matching.slice(offset, offset + 20)),
                                total_count: matching.length,
                                has_more: offset + 20 < matching.length,
                            },
                            insights: social
                                ? {
                                      source: entry.source,
                                      uploader: entry.uploader,
                                      profile_url: 'https://www.youtube.com/@demo',
                                      fetched_at: social.snapshot.fetched_at,
                                      fetchary_version: social.snapshot.fetchary_version,
                                      data: {
                                          ...structuredClone(social.snapshot.data),
                                          kind: 'channel',
                                          url: 'https://www.youtube.com/@demo',
                                          metrics: {
                                              views: null,
                                              likes: null,
                                              comments: null,
                                              shares: null,
                                              saves: null,
                                              followers: null,
                                              following: null,
                                              posts: null,
                                              subscribers: 12500,
                                          },
                                          sources: { subscribers: { approximate: true } },
                                          unavailable: {
                                              views: 'unsupported',
                                              likes: 'unsupported',
                                              comments: 'unsupported',
                                              shares: 'unsupported',
                                              saves: 'unsupported',
                                              followers: 'unsupported',
                                              following: 'unsupported',
                                              posts: 'not_exposed',
                                          },
                                      },
                                  }
                                : null,
                        };
                    }
                    case 'get_history_social_insights':
                        return history.find(entry => entry.id === args.id)?.url === social?.url
                            ? structuredClone({ ...social.snapshot, history_entry_id: args.id })
                            : null;
                    case 'get_history_keywords':
                        return structuredClone({
                            history_entry_id: args.id,
                            ...(history.find(entry => entry.id === args.id)?.url === keywords?.url
                                ? keywords.result
                                : {
                                      sources: { transcript: false, ocr_frames: 0, ocr_legacy: false, captions: 0 },
                                      terms: [],
                                  }),
                        });
                    case 'get_history_ocr_progress':
                        return null;
                    case 'get_codex_diagnostics':
                        return { status: 'chatgpt', ready: true, version: '0.164.0' };
                    case 'get_video_ai': {
                        const available = Boolean(
                            ai && history.find(entry => entry.id === args.historyId)?.url === ai.url
                        );
                        return structuredClone({
                            transcript_available: available,
                            transcript_hash: available ? ai.transcript_hash : null,
                            summary: available ? ai.summary : null,
                            messages: available ? ai.messages : [],
                        });
                    }
                    case 'get_history_transcription_status':
                        return {
                            history_id: args.id,
                            transcript_available: true,
                            can_transcribe: false,
                            unavailable_reason: 'A transcript is already saved for this video.',
                            progress: null,
                        };
                    case 'get_history_transcript': {
                        const entry = history.find(entry => entry.id === args.id);
                        const text = entry?.url === ai?.url ? ai?.transcript : null;
                        return text
                            ? {
                                  text,
                                  language: 'de',
                                  transcription_type: 'text',
                                  file_available: true,
                              }
                            : null;
                    }
                    case 'get_history_ocr_frame':
                        if (
                            !ocrContent ||
                            args.id !== ocrHistoryId ||
                            args.selection?.result_revision !== ocrContent.result_revision ||
                            !ocr.frames.some(frame => frame.id === args.selection?.frame_id)
                        )
                            throw new Error('Missing screenshot OCR frame.');
                        return ocr.frame;
                    case 'release_history_media':
                        return;
                    case 'get_history_media':
                        // Screenshot profiles use fixture images, not playable local files.
                        return null;
                    case 'get_history_caption': {
                        const entry = history.find(entry => entry.id === args.id);
                        const captions = entry?.url === keywords?.url ? keywords?.captions : null;
                        if (!entry || args.mediaPath !== entry.output_path || !captions?.length) return null;
                        return {
                            media_path: entry.output_path,
                            caption_path: `${entry.output_path}.caption.txt`,
                            format: 'TXT',
                            sha256: null,
                            created_at: entry.completed_at,
                            file_available: true,
                            text: captions.join('\n\n'),
                        };
                    }
                    case 'get_history_details': {
                        const entry = history.find(entry => entry.id === args.id);
                        if (!entry) throw new Error(`Missing history fixture: ${args.id}`);
                        return {
                            entry: structuredClone(entry),
                            output_file_available: true,
                            file_extension: 'mp4',
                            transcript: { language: 'de', transcription_type: 'text', file_available: true },
                            captions: [
                                { media_path: entry.output_path, caption_path: `${entry.output_path}.caption.txt` },
                            ],
                        };
                    }
                    case 'get_link_dump_overview':
                        return {
                            settings: { server_enabled: true, host: '127.0.0.1', port: 2255 },
                            server_status: { status: 'running', url: 'http://127.0.0.1:2255' },
                            secrets: [
                                {
                                    id: 'demo-connection',
                                    name: 'Chrome on MacBook',
                                    status: 'active',
                                    created_at: '2026-09-19 10:00:00',
                                    last_used_at: '2026-09-20 09:30:00',
                                },
                            ],
                        };
                    case 'get_yt_dlp_installed_version':
                        return { version: '2026.09.19', path: '/demo/yt-dlp' };
                    default:
                        throw new Error(`Unsupported screenshot command: ${command}`);
                }
            },
        },
    };
};
