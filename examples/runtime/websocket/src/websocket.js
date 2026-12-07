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
