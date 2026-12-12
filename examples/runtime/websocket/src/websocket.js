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
    // The mock peer closes its receive side; then release the local connection.
    const closeResult = await closed;
    stream.close({ closeCode: 3001, reason: 'connected' });
    if (!closeResult.value) throw new Error(JSON.stringify(closeResult));
    return closeResult.value.closeCode === 1000 && closeResult.value.reason === '';
};

const settle = async () => {
    for (let i = 0; i < 5; i++) await nextTurn();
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
        // The held receive completes only after the close event.
        console.info('websocket-pending-io: release-receive');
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
    let pending;
    if (send && closeKind === 'public-close') {
        // Both writes are accepted before close; close must wait for them.
        const first = writer.write(new Uint8Array([2, 3]));
        const second = writer.write('tail');
        if (stream.close({ closeCode: 3004, reason: 'first' }) !== undefined) {
            throw new Error('stream close must return void');
        }
        stream.close({ closeCode: 3006, reason: 'ignored' });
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
        pending = closeKind === 'public-abort' ? writer.abort('ignored')
            : closeKind === 'public-cancel' ? readable.cancel() : writer.close();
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
    if (closeKind === 'cancel-text' || closeKind === 'cancel-binary' || (send && shouldFail)) {
        console.info('websocket-pending-io: release-receive');
    }
    await settle();
    if (send && shouldFail) {
        return result.error?.includes('send refused') === true
            && terminal.error?.includes('send refused') === true
            && readError?.includes('send refused') === true;
    }
    return result.error === undefined
        && terminal.value.closeCode === (closeKind.startsWith('public') ? 3004 : 1000)
        && terminal.value.reason === (closeKind.startsWith('public') ? 'first' : closeKind === 'abort' ? 'aborted' : '');
};
