import { ws_connect } from '__wasm_rquickjs_builtin/websocket_native';
import { Event as NodeEvent } from 'node:events';
import {
    __writableStreamClose as writableStreamClose,
    __writableStreamCloseState as writableStreamCloseState,
} from '__wasm_rquickjs_builtin/streams';

// readyState constants
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

// Compute the byte length of a UTF-8 encoded string
function utf8ByteLength(str) {
    let len = 0;
    for (let i = 0; i < str.length; i++) {
        let code = str.charCodeAt(i);
        if (code <= 0x7f) {
            len += 1;
        } else if (code <= 0x7ff) {
            len += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            // Surrogate pair — 4 bytes for the full code point
            len += 4;
            i++; // skip low surrogate
        } else {
            len += 3;
        }
    }
    return len;
}

// Normalize URL scheme: http:// → ws://, https:// → wss://
function normalizeWebSocketUrl(url) {
    if (url.startsWith('http://')) {
        return 'ws://' + url.slice(7);
    }
    if (url.startsWith('https://')) {
        return 'wss://' + url.slice(8);
    }
    return url;
}

const MESSAGE_EVENT_STATE = Symbol('MessageEvent.state');

function getMessageEventState(event) {
    const state = event?.[MESSAGE_EVENT_STATE];
    if (!state) {
        throw new TypeError('Value of "this" must be of type MessageEvent');
    }
    return state;
}

class MessageEvent extends NodeEvent {
    constructor(type, eventInitDictOrData = {}, legacyOrigin = '') {
        const init = eventInitDictOrData && typeof eventInitDictOrData === 'object' && (
            Object.prototype.hasOwnProperty.call(eventInitDictOrData, 'data') ||
            Object.prototype.hasOwnProperty.call(eventInitDictOrData, 'origin') ||
            Object.prototype.hasOwnProperty.call(eventInitDictOrData, 'lastEventId') ||
            Object.prototype.hasOwnProperty.call(eventInitDictOrData, 'source') ||
            Object.prototype.hasOwnProperty.call(eventInitDictOrData, 'ports')
        ) ? eventInitDictOrData : { data: eventInitDictOrData, origin: legacyOrigin };

        super(type, init);
        Object.defineProperty(this, MESSAGE_EVENT_STATE, {
            value: {
                data: init.data === undefined ? null : init.data,
                origin: init.origin === undefined ? '' : String(init.origin),
                lastEventId: init.lastEventId === undefined ? '' : String(init.lastEventId),
                source: init.source === undefined ? null : init.source,
                ports: init.ports === undefined ? [] : [...init.ports],
            },
            enumerable: false,
        });
    }

    get data() { return getMessageEventState(this).data; }
    get origin() { return getMessageEventState(this).origin; }
    get lastEventId() { return getMessageEventState(this).lastEventId; }
    get source() { return getMessageEventState(this).source; }
    get ports() { return getMessageEventState(this).ports; }
}

class CloseEvent {
    constructor(code, reason, wasClean) {
        this.type = 'close';
        this.code = code;
        this.reason = reason;
        this.wasClean = wasClean;
    }
}

class ErrorEvent {
    constructor(message) {
        this.type = 'error';
        this.message = message || '';
    }
}

class WebSocket {
    static CONNECTING = CONNECTING;
    static OPEN = OPEN;
    static CLOSING = CLOSING;
    static CLOSED = CLOSED;

    constructor(url, protocols) {
        if (arguments.length === 0) {
            throw new TypeError("Failed to construct 'WebSocket': 1 argument required, but only 0 present.");
        }

        // Validate and normalize URL
        if (typeof url !== 'string') {
            url = String(url);
        }

        // Check for URL fragments — not allowed per spec
        if (url.indexOf('#') !== -1) {
            throw new DOMException(
                "Failed to construct 'WebSocket': The URL '" + url + "' contains a fragment identifier.",
                'SyntaxError'
            );
        }

        // Normalize http/https to ws/wss per spec
        url = normalizeWebSocketUrl(url);

        if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
            throw new DOMException(
                "Failed to construct 'WebSocket': The URL's scheme must be either 'ws', 'wss', 'http', or 'https'. '" + url + "' is not allowed.",
                'SyntaxError'
            );
        }
        this._url = url;

        // Normalize protocols
        if (protocols === undefined || protocols === null) {
            this._protocols = [];
        } else if (typeof protocols === 'string') {
            this._protocols = [protocols];
        } else if (Array.isArray(protocols)) {
            this._protocols = protocols.slice();
        } else {
            this._protocols = [String(protocols)];
        }

        // Check for duplicate protocols per spec
        const seen = new Set();
        for (const p of this._protocols) {
            if (seen.has(p)) {
                throw new DOMException(
                    "Failed to construct 'WebSocket': The subprotocol '" + p + "' is duplicated.",
                    'SyntaxError'
                );
            }
            seen.add(p);
        }

        this._readyState = CONNECTING;
        this._binaryType = 'blob';
        this._bufferedAmount = 0;
        this._extensions = '';
        this._protocol = '';
        this._connection = null;
        this._sendQueue = [];
        this._sendPending = false;
        this._pendingClose = null;

        // Event handlers
        this._onopen = null;
        this._onmessage = null;
        this._onerror = null;
        this._onclose = null;
        this._listeners = {};

        // Receive loop control
        this._receiveLoopRunning = false;

        // Connect asynchronously (per spec, constructor returns immediately)
        this._connectAsync();
    }

    _connectAsync() {
        Promise.resolve().then(async () => {
            try {
                const connection = await ws_connect(this._url, this._protocols);
                if (this._readyState !== CONNECTING) {
                    try { await connection.close(undefined, undefined); } catch (_) {}
                    return;
                }
                this._connection = connection;
                this._readyState = OPEN;
                if (this._protocols.length > 0) {
                    this._protocol = this._protocols[0];
                }
                this._dispatch('open', { type: 'open' });
                this._startReceiveLoop();
            } catch (e) {
                if (this._readyState !== CONNECTING) return;
                this._readyState = CLOSED;
                this._dispatch('error', new ErrorEvent(e.message || String(e)));
                this._dispatch('close', new CloseEvent(1006, '', false));
            }
        });
    }

    async _startReceiveLoop() {
        if (this._receiveLoopRunning) return;
        this._receiveLoopRunning = true;

        while (this._readyState === OPEN && this._connection) {
            try {
                // Native module returns [type, data] arrays (async, uses WASI pollables):
                //   ["text", string]
                //   ["binary", ArrayBuffer]
                //   ["closed", { code, reason }]
                //   ["error", string]
                const result = await this._connection.receive();
                // A receive that was pending when the socket closed must not deliver after `close`.
                if (this._readyState === CLOSED) {
                    this._receiveLoopRunning = false;
                    return;
                }
                const [type, data] = result;

                if (type === 'text') {
                    this._dispatch('message', new MessageEvent('message', data, this._url));
                } else if (type === 'binary') {
                    // Always deliver as ArrayBuffer; Blob is not available in QuickJS.
                    this._dispatch('message', new MessageEvent('message', data, this._url));
                } else if (type === 'closed') {
                    this._receiveLoopRunning = false;
                    if (this._readyState !== CLOSED) {
                        this._readyState = CLOSED;
                        const code = (data && data.code) || 1000;
                        const reason = (data && data.reason) || '';
                        this._dispatch('close', new CloseEvent(code, reason, true));
                    }
                    return;
                } else if (type === 'error') {
                    this._receiveLoopRunning = false;
                    if (this._readyState !== CLOSED) {
                        this._readyState = CLOSED;
                        this._dispatch('error', new ErrorEvent(data || 'Unknown error'));
                        this._dispatch('close', new CloseEvent(1006, '', false));
                    }
                    return;
                }
            } catch (e) {
                this._receiveLoopRunning = false;
                if (this._readyState !== CLOSED) {
                    this._readyState = CLOSED;
                    this._dispatch('error', new ErrorEvent(e.message || String(e)));
                    this._dispatch('close', new CloseEvent(1006, '', false));
                }
                return;
            }
        }

        this._receiveLoopRunning = false;
    }

    get url() { return this._url; }
    get readyState() { return this._readyState; }
    get bufferedAmount() { return this._bufferedAmount; }
    get extensions() { return this._extensions; }
    get protocol() { return this._protocol; }

    get binaryType() { return this._binaryType; }
    set binaryType(value) {
        if (value === 'blob' || value === 'arraybuffer') {
            this._binaryType = value;
        }
    }

    get onopen() { return this._onopen; }
    set onopen(fn) { this._onopen = typeof fn === 'function' ? fn : null; }

    get onmessage() { return this._onmessage; }
    set onmessage(fn) { this._onmessage = typeof fn === 'function' ? fn : null; }

    get onerror() { return this._onerror; }
    set onerror(fn) { this._onerror = typeof fn === 'function' ? fn : null; }

    get onclose() { return this._onclose; }
    set onclose(fn) { this._onclose = typeof fn === 'function' ? fn : null; }

    send(data) {
        if (this._readyState === CONNECTING) {
            throw new DOMException(
                "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.",
                'InvalidStateError'
            );
        }
        if (this._readyState !== OPEN) {
            return;
        }

        const entry = this._normalizeSendData(data);
        this._bufferedAmount += entry.byteLength;
        this._sendQueue.push(entry);
        if (!this._sendPending) this._drainSendQueue();
    }

    _normalizeSendData(data) {
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
            return {kind: 'blob', data, byteLength: data.size};
        }
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            const source = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            const snapshot = new Uint8Array(source.byteLength);
            snapshot.set(source);
            return {kind: 'binary', data: snapshot, byteLength: snapshot.byteLength};
        }
        const text = typeof data === 'string' ? data : String(data);
        return {kind: 'text', data: text, byteLength: utf8ByteLength(text)};
    }

    async _sendEntry(entry) {
        if (entry.kind === 'text') {
            await this._connection.send_text(entry.data);
        } else {
            await this._connection.send_binary(entry.data);
        }
        this._bufferedAmount -= entry.byteLength;
    }

    async _drainSendQueue() {
        this._sendPending = true;
        try {
            let head = 0;
            while (head < this._sendQueue.length) {
                let entry = this._sendQueue[head];
                this._sendQueue[head++] = null;
                // New sends can keep the queue nonempty indefinitely. Copy at most as many
                // pending entries as we've consumed since the last compaction.
                if (head === this._sendQueue.length) {
                    this._sendQueue.length = 0;
                    head = 0;
                } else if (head * 2 >= this._sendQueue.length) {
                    this._sendQueue = this._sendQueue.slice(head);
                    head = 0;
                }
                if (entry.kind === 'blob') {
                    entry = {
                        kind: 'binary',
                        data: new Uint8Array(await entry.data.arrayBuffer()),
                        byteLength: entry.byteLength,
                    };
                }
                if (!this._connection || this._readyState === CLOSED) {
                    throw new Error('WebSocket connection is closed');
                }
                await this._sendEntry(entry);
            }
            if (this._pendingClose) await this._finishClose();
        } catch (e) {
            this._bufferedAmount = 0;
            this._sendQueue.length = 0;
            this._pendingClose = null;
            const wasClosed = this._readyState === CLOSED;
            this._readyState = CLOSED;
            const connection = this._connection;
            this._connection = null;
            // Best-effort release of the native connection, so that a pending receive ends.
            connection?.close(undefined, undefined).catch(() => {});
            if (!wasClosed) {
                this._dispatch('error', new ErrorEvent(e.message || String(e)));
                this._dispatch('close', new CloseEvent(1006, '', false));
            }
        } finally {
            this._sendPending = false;
        }
    }

    close(code, reason) {
        if (this._readyState === CLOSING || this._readyState === CLOSED) {
            return;
        }

        if (code !== undefined && code !== null) {
            code = Number(code);
            if (code !== 1000 && (code < 3000 || code > 4999)) {
                throw new DOMException(
                    "Failed to execute 'close' on 'WebSocket': The code must be either 1000, or between 3000 and 4999. " + code + " is neither.",
                    'InvalidAccessError'
                );
            }
        }

        if (reason !== undefined && reason !== null) {
            reason = String(reason);
            if (utf8ByteLength(reason) > 123) {
                throw new DOMException(
                    "Failed to execute 'close' on 'WebSocket': The close reason must not be greater than 123 UTF-8 bytes.",
                    'SyntaxError'
                );
            }
        }

        this._readyState = CLOSING;
        this._pendingClose = {code, reason};
        if (!this._sendPending) this._drainSendQueue();
    }

    async _finishClose() {
        const {code, reason} = this._pendingClose;
        this._pendingClose = null;
        try {
            if (this._connection) {
                await this._connection.close(
                    code !== undefined && code !== null ? code : undefined,
                    reason !== undefined && reason !== null ? reason : undefined
                );
            }
        } catch (_) {
            // Ignore close errors
        }

        const wasClosed = this._readyState === CLOSED;
        this._readyState = CLOSED;
        this._connection = null;
        if (!wasClosed) {
            this._dispatch('close', new CloseEvent(code || 1000, reason || '', true));
        }
    }

    addEventListener(type, listener, options) {
        if (typeof listener !== 'function') return;
        if (!this._listeners[type]) {
            this._listeners[type] = [];
        }
        // Prevent duplicate listeners with same reference (per EventTarget spec)
        if (this._listeners[type].indexOf(listener) !== -1) return;
        this._listeners[type].push(listener);
    }

    removeEventListener(type, listener) {
        if (!this._listeners[type]) return;
        this._listeners[type] = this._listeners[type].filter(l => l !== listener);
    }

    dispatchEvent(event) {
        this._dispatch(event.type, event);
        return true;
    }

    _dispatch(type, event) {
        // Call the on<type> handler
        const handler = this['_on' + type];
        if (typeof handler === 'function') {
            try { handler.call(this, event); } catch (_) {}
        }

        // Call addEventListener listeners
        const listeners = this._listeners[type];
        if (listeners) {
            for (const listener of listeners.slice()) {
                try { listener.call(this, event); } catch (_) {}
            }
        }
    }
}

// Instance-level constants on the prototype (per spec, instances also expose these)
WebSocket.prototype.CONNECTING = CONNECTING;
WebSocket.prototype.OPEN = OPEN;
WebSocket.prototype.CLOSING = CLOSING;
WebSocket.prototype.CLOSED = CLOSED;

// ===== WebSocketStream (promise/streams-based API) =====
// See https://developer.mozilla.org/en-US/docs/Web/API/WebSocketStream

class WebSocketStream {
    constructor(url, options) {
        if (arguments.length === 0) {
            throw new TypeError("Failed to construct 'WebSocketStream': 1 argument required, but only 0 present.");
        }

        if (typeof url !== 'string') {
            url = String(url);
        }

        if (url.indexOf('#') !== -1) {
            throw new DOMException(
                "Failed to construct 'WebSocketStream': The URL '" + url + "' contains a fragment identifier.",
                'SyntaxError'
            );
        }

        url = normalizeWebSocketUrl(url);

        if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
            throw new DOMException(
                "Failed to construct 'WebSocketStream': The URL's scheme must be either 'ws', 'wss', 'http', or 'https'. '" + url + "' is not allowed.",
                'SyntaxError'
            );
        }

        this._url = url;

        const protocols = (options && options.protocols) || [];
        this._protocols = Array.isArray(protocols) ? protocols.slice() : [String(protocols)];

        // Build the opened and closed promises
        let resolveOpened, rejectOpened;
        this._opened = new Promise((res, rej) => { resolveOpened = res; rejectOpened = rej; });

        let resolveClosed, rejectClosed;
        this._closed = new Promise((res, rej) => { resolveClosed = res; rejectClosed = rej; });
        this._rejectClosed = rejectClosed;

        this._connection = null;
        this._readableController = null;
        this._writable = null;
        this._writableStarted = false;
        this._pendingClose = null;
        this._closing = null;
        // The first close request of any kind decides the close code and reason.
        this._closeRequest = null;
        this._failed = false;
        this._finishClose = (code, reason) => {
            this._readableController?.close();
            this._readableController = null;
            resolveClosed({ closeCode: code, reason });
        };

        // Connect asynchronously
        Promise.resolve().then(async () => {
            try {
                this._connection = await ws_connect(this._url, this._protocols);
            } catch (e) {
                const err = new Error(e.message || String(e));
                rejectOpened(err);
                rejectClosed(err);
                return;
            }

            if (this._pendingClose) {
                const { code, reason } = this._pendingClose;
                this._pendingClose = null;
                await this._closeConnection(code, reason);
                rejectOpened(new Error('WebSocketStream is closed'));
                return;
            }

            const self = this;

            const readable = new ReadableStream({
                start(controller) {
                    self._readableController = controller;
                    self._pumpReadable(rejectClosed);
                },
                cancel() {
                    self._readableController = null;
                    return self._closeConnection(1000, '');
                }
            });

            const writable = new WritableStream({
                write(chunk) {
                    return self._send(chunk);
                },
                close() {
                    return self._closeConnection(1000, '');
                },
                async abort(reason) {
                    let text = '';
                    try {
                        if (!self._closeRequest && reason) text = String(reason);
                    } finally {
                        // Release the connection even if the abort reason cannot be converted.
                        await self._closeConnection(1000, text);
                    }
                }
            });

            this._writable = writable;

            const negotiatedProtocol = this._protocols.length > 0 ? this._protocols[0] : '';

            resolveOpened({
                readable,
                writable,
                protocol: negotiatedProtocol,
                extensions: '',
            });
        });
    }

    async _send(chunk) {
        let message;
        try {
            if (typeof chunk === 'string') {
                message = chunk;
            } else if (chunk instanceof ArrayBuffer) {
                message = new Uint8Array(chunk);
            } else if (ArrayBuffer.isView(chunk)) {
                message = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            } else if (typeof Blob !== 'undefined' && chunk instanceof Blob) {
                message = new Uint8Array(await chunk.arrayBuffer());
            } else {
                message = String(chunk);
            }
        } catch (e) {
            // A chunk that cannot be converted errors the writable, which then refuses a close
            // queued on it, so the failure must release the connection itself.
            if (this._connection) this._fail(e);
            throw e;
        }
        const conn = this._connection;
        if (!conn) {
            throw new Error('WebSocketStream is closed');
        }
        try {
            if (typeof message === 'string') {
                await conn.send_text(message);
            } else {
                await conn.send_binary(message);
            }
        } catch (e) {
            const err = new Error(e.message || String(e));
            this._fail(err);
            throw err;
        }
    }

    // A failed send or chunk conversion fails the connection: the readable side errors and `closed` rejects, also
    // while a receive is still pending. Later close requests settle nothing.
    _fail(err) {
        if (this._failed) return;
        this._failed = true;
        const connection = this._connection;
        this._connection = null;
        this._readableController?.error(err);
        this._readableController = null;
        this._rejectClosed(err);
        // Best-effort release of the native connection, so that a pending receive ends.
        connection?.close(undefined, undefined).catch(() => {});
    }

    async _pumpReadable(rejectClosed) {
        while (this._connection) {
            try {
                const result = await this._connection.receive();
                const [type, data] = result;

                if (type === 'text') {
                    this._readableController?.enqueue(data);
                } else if (type === 'binary') {
                    this._readableController?.enqueue(data);
                } else if (type === 'closed') {
                    const code = (data && data.code) || 1000;
                    const reason = (data && data.reason) || '';
                    this._finishClose(code, reason);
                    return;
                } else if (type === 'error') {
                    const err = new Error(data || 'Unknown error');
                    this._readableController?.error(err);
                    this._readableController = null;
                    rejectClosed(err);
                    return;
                }
            } catch (e) {
                const err = new Error(e.message || String(e));
                this._readableController?.error(err);
                this._readableController = null;
                rejectClosed(err);
                return;
            }
        }
    }

    async _closeConnection(code, reason) {
        if (!this._closeRequest) this._closeRequest = { code, reason };
        ({ code, reason } = this._closeRequest);
        if (this._failed) return;
        if (this._closing) return this._closing;
        if (this._connection) {
            const connection = this._connection;
            this._connection = null;
            this._closing = (async () => {
                try {
                    await connection.close(code, reason);
                } catch (_) {}
                // Local best-effort close is terminal; an active receive may finish later.
                this._finishClose(code, reason);
            })();
            return this._closing;
        } else if (!this._pendingClose) {
            this._pendingClose = { code, reason };
        }
    }

    get url() { return this._url; }
    get opened() { return this._opened; }
    get closed() { return this._closed; }

    close(options) {
        if (this._closeRequest) return;
        const code = (options && options.closeCode) || 1000;
        const reason = (options && options.reason) || '';
        const writable = this._writable ? writableStreamCloseState(this._writable) : null;
        // A close of the writable that came first decides the close code and reason.
        if (writable === 'closing') return;
        this._closeRequest = { code, reason };
        if (writable === 'writable') {
            // A graceful close is the writable's own close: it starts the native close after the
            // writes that the writable accepted before it, and the writable rejects later writes.
            // Abort and cancel close at once.
            writableStreamClose(this._writable);
        } else if (writable === 'erroring') {
            // A writer's abort waits for the write in flight and then closes the connection with
            // the close request recorded above.
        } else {
            this._closeConnection(code, reason);
        }
    }
}

export { WebSocket, WebSocketStream, MessageEvent, CloseEvent, ErrorEvent };
export default WebSocket;
