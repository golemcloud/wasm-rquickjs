export const testBinarySend = async () => {
    const ws = new WebSocket('ws://localhost:9999/echo');
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = (event) => reject(new Error(event && event.message || 'WebSocket error'));
    });

    ws.send(new Uint8Array([1, 2, 3]).buffer);
    ws.send(new Uint8Array([0, 4, 5, 6, 0]).subarray(1, 4));
    ws.send(new Blob([new Uint8Array([7, 8, 9])]));
    ws.send('hello');

    while (ws.bufferedAmount !== 0) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    return true;
};

export const testWebsocketStreamSend = async () => {
    const stream = new WebSocketStream('ws://localhost:9999/echo');
    const { writable } = await stream.opened;
    const writer = writable.getWriter();

    await writer.write('hello');
    await writer.write(new Uint8Array([1, 2, 3]).buffer);
    await writer.write(new Uint8Array([0, 4, 5, 6, 0]).subarray(1, 4));
    await writer.write(new Blob([new Uint8Array([7, 8, 9])]));
    return true;
};

export const testSendSnapshotAndCloseOrder = async () => {
    const ws = new WebSocket('ws://localhost:9999/echo');
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = (event) => reject(new Error(event && event.message || 'WebSocket error'));
    });

    ws.send(new Blob([new Uint8Array([1])]));
    const arrayBufferBytes = new Uint8Array([2, 3]);
    ws.send(arrayBufferBytes.buffer);
    arrayBufferBytes.fill(9);
    const viewBacking = new Uint8Array([0, 4, 5, 0]);
    ws.send(viewBacking.subarray(1, 3));
    viewBacking.fill(8);
    ws.send('tail');

    await new Promise((resolve) => {
        ws.onclose = resolve;
        ws.close(3000, 'done');
    });
    return ws.bufferedAmount === 0;
};

export const testSustainedSend = async () => {
    const ws = new WebSocket('ws://localhost:9999/echo');
    await new Promise(resolve => { ws.onopen = resolve; });
    const closed = new Promise(resolve => { ws.onclose = resolve; });
    const native = ws._connection;
    const windowSize = 8;
    let next = windowSize;
    let previous;
    let retained = false;
    let peakSlots = 0;
    ws._connection = {
        async send_binary(data) {
            // Keep the queue nonempty without letting outstanding work grow.
            if (previous && ws._sendQueue.some(entry => entry?.data === previous)) retained = true;
            peakSlots = Math.max(peakSlots, ws._sendQueue.length);
            await native.send_binary(data);
            previous = data;
            if (next < 256) ws.send(new Uint8Array([next++]));
            else ws.close();
        },
        close: (code, reason) => native.close(code, reason),
    };
    for (let i = 0; i < windowSize; i++) ws.send(new Uint8Array([i]));
    await nextTurn();
    console.info('websocket-pending-io: release');
    await closed;
    if (retained || peakSlots > 2 * windowSize) throw new Error(JSON.stringify({ retained, peakSlots }));
    return ws.bufferedAmount === 0;
};

export const testReceiveCloseReentrancy = async () => {
    const ws = new WebSocket('ws://localhost:9999/echo');
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = (event) => reject(new Error(event && event.message || 'WebSocket error'));
    });

    await new Promise((resolve) => {
        ws.onclose = resolve;
        ws.close();
    });
    return ws.readyState === WebSocket.CLOSED;
};

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

export const testPendingConnect = async (closeEarly, shouldFail) => {
    const events = [];
    const ws = new WebSocket('ws://localhost:9999/echo');
    const closed = new Promise((resolve) => {
        ws.onopen = () => {
            events.push('open');
            ws.send('connected');
            ws.close(3001, 'connected');
        };
        ws.onerror = (event) => events.push(
            event.message.includes('handshake refused') ? 'error' : 'wrong-error'
        );
        ws.onclose = (event) => {
            events.push(`close:${event.code}:${event.reason}`);
            resolve();
        };
    });

    await nextTurn();
    if (ws.readyState !== WebSocket.CONNECTING || events.length !== 0) {
        throw new Error('the held handshake must leave the socket connecting');
    }
    if (closeEarly) {
        ws.close(3002, 'pending');
        ws.close(3003, 'ignored');
    }
    console.info('websocket-pending-connect: release');
    await closed;
    await nextTurn();

    const expected = closeEarly ? ['close:3002:pending']
        : shouldFail ? ['error', 'close:1006:']
        : ['open', 'close:3001:connected'];
    return ws.readyState === WebSocket.CLOSED
        && JSON.stringify(events) === JSON.stringify(expected);
};

export const testStreamPendingConnect = async (closeEarly, shouldFail) => {
    const stream = new WebSocketStream('ws://localhost:9999/echo');
    let openedSettled = false;
    let closedSettled = false;
    const opened = stream.opened.then(
        (value) => { openedSettled = true; return { value }; },
        (error) => { openedSettled = true; return { error: error.message }; },
    );
    const closed = stream.closed.then(
        (value) => { closedSettled = true; return { value }; },
        (error) => { closedSettled = true; return { error: error.message }; },
    );

    await nextTurn();
    if (openedSettled || closedSettled) {
        throw new Error('the held handshake must not settle the stream');
    }
    if (closeEarly) {
        stream.close({ closeCode: 3002, reason: 'pending' });
        stream.close({ closeCode: 3003, reason: 'ignored' });
    }
    console.info('websocket-pending-connect: release');
    const openResult = await opened;
    if (shouldFail) {
        const closeResult = await closed;
        return openResult.error?.includes('handshake refused')
            && closeResult.error?.includes('handshake refused');
    }
    if (closeEarly) {
        const closeResult = await closed;
        return openResult.error === 'WebSocketStream is closed'
            && closeResult.value.closeCode === 3002
            && closeResult.value.reason === 'pending';
    }
    const writer = openResult.value.writable.getWriter();
    await writer.write('connected');
    // The peer close releases the connection. A later local close must send no frame.
    const closeResult = await closed;
    stream.close({ closeCode: 3001, reason: 'connected' });
    if (!closeResult.value) throw new Error(JSON.stringify(closeResult));
    return closeResult.value.closeCode === 1000 && closeResult.value.reason === '';
};

const settle = async () => {
    for (let i = 0; i < 5; i++) await nextTurn();
};

export const testPeerReceive = async (stream, fail, cancel) => {
    // Keep the public object alive through the host's resource drop assertion.
    const socket = globalThis.keptSocket = stream
        ? new WebSocketStream('ws://localhost:9999/echo')
        : new WebSocket('ws://localhost:9999/echo');
    if (!stream) {
        const events = [];
        socket.onmessage = () => events.push('message');
        socket.onerror = () => events.push('error');
        const close = await new Promise(resolve => { socket.onclose = resolve; });
        return close.code === (fail ? 1006 : 1000)
            && events.join() === (fail ? 'message,message,error' : 'message,message');
    }
    const closed = socket.closed.catch(error => error);
    const { readable, writable } = await socket.opened;
    const reader = readable.getReader();
    if ((await reader.read()).value !== 'first') throw new Error('missing text');
    // Leave the binary message queued. The peer terminal must wait for more demand.
    await settle();
    if (cancel) {
        await reader.cancel();
        return (await closed).closeCode === 1000;
    }
    const bytes = new Uint8Array((await reader.read()).value);
    if (bytes.join() !== '8,1') throw new Error('missing binary');
    const end = await reader.read().catch(error => error);
    const terminal = await closed;
    if (fail) {
        if (end !== terminal || !terminal.message?.includes('peer failed')) return false;
    } else if (!end.done || terminal.closeCode !== 1000) {
        return false;
    }
    return writable.getWriter().write('late').then(() => false, () => true);
};

// Waits on a real timer, so the host can complete the held receive, until the classic receive
// loop has seen its result.
const receiveLoopEnded = async (ws) => {
    for (let i = 0; i < 2000 && ws._receiveLoopRunning; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    if (ws._receiveLoopRunning) throw new Error('the held receive did not complete');
};

export const testPendingIo = async (send, shouldFail, lateReceive) => {
    const ws = new WebSocket('ws://localhost:9999/echo');
    const events = [];
    ws.onmessage = () => events.push('message');
    const closed = new Promise((resolve) => {
        ws.onerror = (event) => events.push(event.message.includes('send refused') ? 'error' : 'wrong-error');
        ws.onclose = (event) => {
            events.push(`close:${event.code}:${event.reason}`);
            resolve();
        };
    });
    await new Promise((resolve) => { ws.onopen = resolve; });
    if (send) {
        const data = new Uint8Array([2, 3]);
        if (ws.send(data) !== undefined) throw new Error('send must return void');
        data.fill(9);
        ws.send('tail');
    }
    if (ws.close(3004, 'done') !== undefined) throw new Error('close must return void');
    ws.close(3005, 'ignored');
    await nextTurn();
    if (ws.readyState !== WebSocket.CLOSING || events.length !== 0
        || ws.bufferedAmount !== (send ? 6 : 0)) {
        throw new Error('pending I/O must retain buffered data and delay the close event');
    }
    console.info('websocket-pending-io: release');
    await closed;
    await nextTurn();
    const expected = send && shouldFail ? ['error', 'close:1006:'] : ['close:3004:done'];
    if (ws.readyState !== WebSocket.CLOSED || ws.bufferedAmount !== 0
        || JSON.stringify(events) !== JSON.stringify(expected)) {
        throw new Error(JSON.stringify({ events, expected, state: ws.readyState, buffered: ws.bufferedAmount }));
    }
    if ((send && shouldFail) || lateReceive) {
        // A late receive completes only after the close event. After a failed send, only the
        // native close that releases the connection ends the held receive.
        if (lateReceive) console.info('websocket-pending-io: release-receive');
        await receiveLoopEnded(ws);
        await settle();
        if (JSON.stringify(events) !== JSON.stringify(expected)) {
            throw new Error(`event after the close event: ${JSON.stringify(events)}`);
        }
    }
    return true;
};

export const testStreamPendingIo = async (send, shouldFail, closeKind) => {
    const stream = new WebSocketStream('ws://localhost:9999/echo');
    let closedSettled = false;
    const closed = stream.closed.then(
        (value) => { closedSettled = true; return { value }; },
        (error) => { closedSettled = true; return { error: error.message }; },
    );
    const { readable, writable } = await stream.opened;
    const writer = writable.getWriter();
    if (closeKind.startsWith('cancel-error-')) {
        // The host fails the pending receive as soon as cancel starts the native close.
        let cancelDone = false;
        const cancel = readable.cancel().finally(() => { cancelDone = true; });
        const terminal = await closed;
        if (!terminal.error?.includes('peer failed')) throw new Error(JSON.stringify(terminal));
        let writerDone = false;
        const operation = closeKind === 'cancel-error-close' ? writer.close() : writer.abort('stop');
        const completion = operation.finally(() => { writerDone = true; });
        await nextTurn();
        const early = cancelDone || writerDone;
        console.info('websocket-pending-io: release');
        await Promise.all([cancel, completion]);
        if (early) throw new Error(`${closeKind} settled before native close`);
        return true;
    }
    let pending;
    let lateWrite;
    if (send && closeKind === 'public-close') {
        // Both writes are accepted before close; close must wait for them.
        const first = writer.write(new Uint8Array([2, 3]));
        const second = writer.write('tail');
        if (stream.close({ closeCode: 3004, reason: 'first' }) !== undefined) {
            throw new Error('stream close must return void');
        }
        stream.close({ closeCode: 3006, reason: 'ignored' });
        // The close is the writable's close: a later write is refused and never sent.
        lateWrite = writer.write('late').then(() => 'sent', (error) => error.message);
        pending = Promise.all([first, second]);
    } else if (send) {
        pending = writer.write(new Uint8Array([2, 3]))
            .then(() => writer.write('tail')).then(() => writer.close());
    } else if (closeKind === 'abort') {
        pending = writer.abort('aborted');
    } else if (closeKind.startsWith('cancel')) {
        pending = readable.cancel();
        if (closeKind === 'cancel-close') pending = writer.close();
    } else if (closeKind.startsWith('public')) {
        if (stream.close({ closeCode: 3004, reason: 'first' }) !== undefined) {
            throw new Error('stream close must return void');
        }
        stream.close({ closeCode: 3006, reason: 'ignored' });
        // The public close already closes the writable, so observe the writer's `closed`.
        pending = closeKind === 'public-abort' ? writer.abort('ignored')
            : closeKind === 'public-cancel' ? readable.cancel() : writer.closed;
    } else {
        pending = writer.close();
    }
    let operationSettled = false;
    const operation = pending.then(
        () => { operationSettled = true; return {}; },
        (error) => { operationSettled = true; return { error: error.message }; },
    );
    await nextTurn();
    if (operationSettled || closedSettled) throw new Error('stream I/O settled before the host');
    console.info('websocket-pending-io: release');
    const result = await operation;
    // A failed send must settle the stream while the receive is still held and without a close.
    const terminal = await closed;
    let readError;
    if (send && shouldFail) {
        try {
            await readable.getReader().read();
        } catch (error) {
            readError = error.message;
        }
    }
    // After a failed send, only the native close that releases the connection ends the held
    // receive.
    if (closeKind === 'cancel-text' || closeKind === 'cancel-binary') {
        console.info('websocket-pending-io: release-receive');
    }
    await settle();
    if (lateWrite && !(await lateWrite).includes('closing or closed')) {
        throw new Error(`a write after close was accepted: ${await lateWrite}`);
    }
    if (send && shouldFail) {
        return result.error?.includes('send refused') === true
            && terminal.error?.includes('send refused') === true
            && readError?.includes('send refused') === true;
    }
    return result.error === undefined
        && terminal.value.closeCode === (closeKind.startsWith('public') ? 3004 : 1000)
        && terminal.value.reason === (closeKind.startsWith('public') ? 'first' : closeKind === 'abort' ? 'aborted' : '');
};

// Drives the writable against a stub connection whose sends the test completes, and requests
// the close `offset` microtasks after the first send completes. The close must wait for the
// write that the writable accepted before it, wherever it lands, and refuse a later write.
export const testStreamCloseOrder = async (offset) => {
    const stream = new WebSocketStream('ws://localhost:9999/echo');
    const { writable } = await stream.opened;
    const native = stream._connection;
    const events = [];
    let complete = null;
    stream._connection = {
        send_text: (text) => {
            events.push(`send:${text}`);
            return new Promise((resolve) => {
                complete = () => {
                    complete = null;
                    events.push(`sent:${text}`);
                    resolve();
                };
            });
        },
        send_binary: () => { throw new Error('unexpected binary send'); },
        close: (code, reason) => {
            events.push(`close:${code}:${reason}`);
            return native.close(code, reason);
        },
        receive: () => native.receive(),
    };
    const writer = writable.getWriter();
    const writes = Promise.all([writer.write('a'), writer.write('b')]);
    complete();
    for (let i = 0; i < offset; i++) await Promise.resolve();
    stream.close({ closeCode: 3004, reason: 'first' });
    const late = writer.write('late').then(() => 'sent', (error) => error.message);
    for (let i = 0; i < 100 && !complete; i++) await nextTurn();
    if (!complete) throw new Error(`the second write did not start: ${JSON.stringify(events)}`);
    complete();
    await writes;
    const terminal = await stream.closed;
    // Lets the held receive, which the native close ends, return before the invocation does.
    await settle();
    const expected = ['send:a', 'sent:a', 'send:b', 'sent:b', 'close:3004:first'];
    if (JSON.stringify(events) !== JSON.stringify(expected)
        || !(await late).includes('closing or closed')
        || terminal.closeCode !== 3004 || terminal.reason !== 'first') {
        throw new Error(JSON.stringify({ offset, events, late: await late, terminal }));
    }
    return true;
};

// Conversion failures must not strand the connection. When an abort waits for a send,
// a public close recorded during that wait decides the close code and reason.
export const testStreamFailureClose = async (kind) => {
    const stream = new WebSocketStream('ws://localhost:9999/echo');
    const { readable, writable } = await stream.opened;
    const native = stream._connection;
    const events = [];
    let complete = null;
    stream._connection = {
        send_text: (text) => {
            events.push(`send:${text}`);
            return new Promise((resolve) => {
                complete = () => {
                    complete = null;
                    events.push(`sent:${text}`);
                    resolve();
                };
            });
        },
        send_binary: () => { throw new Error('unexpected binary send'); },
        close: (code, reason) => {
            events.push(`close:${code}:${reason}`);
            return native.close(code, reason);
        },
        receive: () => native.receive(),
    };
    const writer = writable.getWriter();
    const closed = stream.closed.then((value) => ({ value }), (error) => ({ error: error.message }));
    if (kind === 'bad-chunk') {
        const write = writer.write({ toString() { throw new Error('bad chunk'); } })
            .then(() => 'sent', (error) => error.message);
        stream.close({ closeCode: 3004, reason: 'first' });
        const terminal = await closed;
        const read = await readable.getReader().read().then(() => 'read', (error) => error.message);
        await settle();
        const expected = ['close:undefined:undefined'];
        if (await write !== 'bad chunk' || terminal.error !== 'bad chunk' || read !== 'bad chunk'
            || JSON.stringify(events) !== JSON.stringify(expected)) {
            throw new Error(JSON.stringify({ kind, write: await write, terminal, read, events }));
        }
        return true;
    }
    const read = readable.getReader().read();
    if (kind === 'abort-alone') {
        const error = await writer.abort(Object.create(null)).catch(e => e);
        const terminal = await closed;
        return error instanceof TypeError && (await read).done
            && terminal.value?.closeCode === 1000 && terminal.value.reason === '';
    }
    const write = writer.write('a');
    const abort = writer.abort(kind === 'abort-unprintable' ? Object.create(null) : {
        toString() { events.push('converted'); return 'stop'; },
    });
    stream.close({ closeCode: 3004, reason: 'first' });
    for (let i = 0; i < 10; i++) await nextTurn();
    if (!complete || JSON.stringify(events) !== JSON.stringify(['send:a'])) {
        throw new Error(`the close did not wait for the send: ${JSON.stringify(events)}`);
    }
    complete();
    await write;
    await abort;
    const terminal = await closed;
    if (!(await read).done) throw new Error('pending read did not end on close');
    await settle();
    const expected = ['send:a', 'sent:a', 'close:3004:first'];
    if (JSON.stringify(events) !== JSON.stringify(expected)
        || terminal.value?.closeCode !== 3004 || terminal.value?.reason !== 'first') {
        throw new Error(JSON.stringify({ kind, events, terminal }));
    }
    return true;
};
