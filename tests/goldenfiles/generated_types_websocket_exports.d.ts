declare module 'websocket' {
  export function testBinarySend(): boolean;
  export function testWebsocketStreamSend(): boolean;
  export function testSendSnapshotAndCloseOrder(): boolean;
  export function testReceiveCloseReentrancy(): boolean;
  export function testPendingConnect(closeEarly: boolean, shouldFail: boolean): boolean;
  export function testStreamPendingConnect(closeEarly: boolean, shouldFail: boolean): boolean;
}
