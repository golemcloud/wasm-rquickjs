declare module 'websocket' {
  export function testBinarySend(): boolean;
  export function testWebsocketStreamSend(): boolean;
  export function testSendSnapshotAndCloseOrder(): boolean;
  export function testSustainedSend(): boolean;
  export function testReceiveCloseReentrancy(): boolean;
  export function testPeerReceive(useStream: boolean, fail: boolean, cancel: boolean): boolean;
  export function testPendingConnect(closeEarly: boolean, shouldFail: boolean): boolean;
  export function testStreamPendingConnect(closeEarly: boolean, shouldFail: boolean): boolean;
  export function testPendingIo(send: boolean, shouldFail: boolean, lateReceive: boolean): boolean;
  export function testStreamPendingIo(send: boolean, shouldFail: boolean, closeKind: string): boolean;
  export function testStreamCloseOrder(offset: number): boolean;
  export function testStreamFailureClose(kind: string): boolean;
}
