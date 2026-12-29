use crate::common::{
    CompiledTest, FeatureCombination, GolemPreparedComponent, TestInstance, WsIoOperation,
    WsIoReceive, WsSentMessage,
};
use camino::Utf8Path;
use std::sync::atomic::Ordering;
use std::time::Duration;
use test_r::{test, test_dep};
use wasmtime::component::Val;

#[test_dep(tagged_as = "websocket", scope = Cloneable)]
async fn compiled_websocket() -> CompiledTest {
    CompiledTest::new_with_features(
        Utf8Path::new("examples/runtime/websocket"),
        true,
        FeatureCombination::Golem,
    )
    .await
    .expect("Failed to compile websocket")
}

async fn run_and_assert_frames(
    compiled: &CompiledTest,
    function: &str,
    expected: Vec<WsSentMessage>,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
    let (result, output) = instance
        .invoke_and_capture_output(None, function, &[])
        .await;
    assert_eq!(
        result?,
        Some(Val::Bool(true)),
        "{function} should return true. Output:\n{output}"
    );
    assert_eq!(instance.read_ws_sent(), expected);
    Ok(())
}

#[test]
async fn websocket_binary_send(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    run_and_assert_frames(
        compiled,
        "test-binary-send",
        vec![
            WsSentMessage::Binary(vec![1, 2, 3]),
            WsSentMessage::Binary(vec![4, 5, 6]),
            WsSentMessage::Binary(vec![7, 8, 9]),
            WsSentMessage::Text("hello".to_string()),
        ],
    )
    .await
}

#[test]
async fn websocket_stream_send(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    run_and_assert_frames(
        compiled,
        "test-websocket-stream-send",
        vec![
            WsSentMessage::Text("hello".to_string()),
            WsSentMessage::Binary(vec![1, 2, 3]),
            WsSentMessage::Binary(vec![4, 5, 6]),
            WsSentMessage::Binary(vec![7, 8, 9]),
        ],
    )
    .await
}

#[test]
async fn websocket_send_snapshot_and_close_order(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    run_and_assert_frames(
        compiled,
        "test-send-snapshot-and-close-order",
        vec![
            WsSentMessage::Binary(vec![1]),
            WsSentMessage::Binary(vec![2, 3]),
            WsSentMessage::Binary(vec![4, 5]),
            WsSentMessage::Text("tail".to_string()),
            WsSentMessage::Close(Some(3000), Some("done".to_string())),
        ],
    )
    .await
}

#[test]
async fn websocket_sustained_send(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
    instance.hold_ws_io(WsIoOperation::Send, false, WsIoReceive::Closed);
    let (result, output) = tokio::time::timeout(
        Duration::from_secs(10),
        instance.invoke_and_capture_output(None, "test-sustained-send", &[]),
    )
    .await?;
    assert_eq!(result?, Some(Val::Bool(true)), "{output}");
    let mut frames: Vec<_> = (0..=255).map(|i| WsSentMessage::Binary(vec![i])).collect();
    frames.push(WsSentMessage::Close(None, None));
    assert_eq!(instance.read_ws_sent(), frames);
    Ok(())
}

#[test]
async fn websocket_receive_close_reentrancy(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    run_and_assert_frames(
        compiled,
        "test-receive-close-reentrancy",
        vec![WsSentMessage::Close(None, None)],
    )
    .await
}

#[test]
async fn websocket_peer_receive(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    for (stream, fail, cancel) in [
        (true, false, true),
        (false, false, false),
        (false, true, false),
        (true, false, false),
        (true, true, false),
    ] {
        let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
        let control = instance.hold_ws_io(WsIoOperation::None, false, WsIoReceive::Peer { fail });
        let (result, output) = tokio::time::timeout(
            Duration::from_secs(10),
            instance.invoke_and_capture_output(
                None,
                "test-peer-receive",
                &[Val::Bool(stream), Val::Bool(fail), Val::Bool(cancel)],
            ),
        )
        .await?;
        assert_eq!(
            result?,
            Some(Val::Bool(true)),
            "{stream}/{fail}/{cancel}: {output}"
        );
        assert_eq!(
            control.receive_count.load(Ordering::SeqCst),
            if cancel { 2 } else { 3 }
        );
        assert_eq!(control.dropped.load(Ordering::SeqCst), 1);
        if cancel {
            assert_eq!(
                instance.read_ws_sent(),
                vec![WsSentMessage::Close(Some(1000), Some(String::new()))]
            );
        } else {
            assert!(instance.read_ws_sent().is_empty());
        }
    }
    Ok(())
}

async fn pending_connect_cases(compiled: &CompiledTest, function: &str) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    for (close_early, fail, fail_close) in [
        (false, false, false),
        (false, true, false),
        (true, false, false),
        (true, true, false),
        (true, false, true),
    ] {
        let case =
            format!("{function}, close_early={close_early}, fail={fail}, fail_close={fail_close}");
        let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
        let control = instance.hold_ws_connect(fail, fail_close);
        let (result, output) = tokio::time::timeout(
            Duration::from_secs(10),
            instance.invoke_and_capture_output(
                None,
                function,
                &[Val::Bool(close_early), Val::Bool(fail)],
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("{case}: guest could not progress during pending connect"));
        assert_eq!(result?, Some(Val::Bool(true)), "{case}: {output}");
        assert!(control.finished.load(Ordering::SeqCst), "{case}");
        assert_eq!(
            control.dropped.load(Ordering::SeqCst),
            usize::from(!fail),
            "{case}: every successful acquisition must be released before Store teardown"
        );
        let expected = if fail {
            vec![]
        } else if !close_early && function == "test-stream-pending-connect" {
            // The peer has already closed before the local close request.
            vec![WsSentMessage::Text("connected".to_string())]
        } else if !close_early {
            vec![
                WsSentMessage::Text("connected".to_string()),
                WsSentMessage::Close(Some(3001), Some("connected".to_string())),
            ]
        } else if function == "test-stream-pending-connect" {
            vec![WsSentMessage::Close(
                Some(3002),
                Some("pending".to_string()),
            )]
        } else {
            vec![WsSentMessage::Close(None, None)]
        };
        assert_eq!(instance.read_ws_sent(), expected, "{case}");
    }
    Ok(())
}

#[test]
async fn websocket_pending_connect(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    pending_connect_cases(compiled, "test-pending-connect").await
}

#[test]
async fn websocket_stream_pending_connect(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    pending_connect_cases(compiled, "test-stream-pending-connect").await
}

#[test]
async fn websocket_pending_io(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    for stream in [false, true] {
        for (send, close_kind) in [
            (true, "close"),
            (true, "public-close"),
            (false, "close"),
            (false, "late-text"),
            (false, "late-binary"),
            (false, "abort"),
            (false, "cancel"),
            (false, "public-close"),
            (false, "public-abort"),
            (false, "public-cancel"),
            (false, "cancel-close"),
            (false, "cancel-error-close"),
            (false, "cancel-error-abort"),
            (false, "cancel-text"),
            (false, "cancel-binary"),
        ] {
            // `late-*` holds a receive that completes after the classic close event; the stream
            // variants of a late receive are `cancel-text` and `cancel-binary`.
            let late = close_kind.starts_with("late");
            if (!stream && close_kind != "close" && !late) || (stream && late) {
                continue;
            }
            for fail in [false, true] {
                let case = format!("stream={stream}, send={send}, close={close_kind}, fail={fail}");
                let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
                let control = instance.hold_ws_io(
                    if send {
                        WsIoOperation::Send
                    } else {
                        WsIoOperation::Close
                    },
                    fail,
                    match close_kind {
                        "cancel-text" | "late-text" => WsIoReceive::Text,
                        "cancel-binary" | "late-binary" => WsIoReceive::Binary,
                        "cancel-error-close" | "cancel-error-abort" => WsIoReceive::FailDuringClose,
                        // After a failed send, the receive stays held until a native close
                        // releases the connection.
                        _ => WsIoReceive::Closed,
                    },
                );
                let mut args = vec![Val::Bool(send), Val::Bool(fail)];
                args.push(if stream {
                    Val::String(close_kind.to_string())
                } else {
                    Val::Bool(late)
                });
                let function = if stream {
                    "test-stream-pending-io"
                } else {
                    "test-pending-io"
                };
                let (result, output) = tokio::time::timeout(
                    Duration::from_secs(10),
                    instance.invoke_and_capture_output(None, function, &args),
                )
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "{case}: guest could not progress during pending I/O: {:?}; stderr: {:?}",
                        instance.read_log_messages(),
                        instance.read_stderr()
                    )
                });
                assert_eq!(result?, Some(Val::Bool(true)), "{case}: {output}");
                assert!(control.finished.load(Ordering::SeqCst), "{case}");
                assert_eq!(
                    control.dropped.load(Ordering::SeqCst),
                    1,
                    "{case}: connection must be released before Store teardown"
                );
                let mut expected = if send && !fail {
                    vec![
                        WsSentMessage::Binary(vec![2, 3]),
                        WsSentMessage::Text("tail".to_string()),
                    ]
                } else {
                    vec![]
                };
                // A failed send fails the connection and releases it with a native close
                // without a code, which ends the held receive.
                if send && fail {
                    assert!(control.received.load(Ordering::SeqCst), "{case}");
                    expected.push(WsSentMessage::Close(None, None));
                } else {
                    expected.push(WsSentMessage::Close(
                        Some(if stream && !close_kind.starts_with("public") {
                            1000
                        } else {
                            3004
                        }),
                        Some(
                            if close_kind.starts_with("public") {
                                "first"
                            } else if stream {
                                if close_kind == "abort" { "aborted" } else { "" }
                            } else {
                                "done"
                            }
                            .to_string(),
                        ),
                    ));
                }
                assert_eq!(instance.read_ws_sent(), expected, "{case}");
            }
        }
    }
    Ok(())
}

#[test]
async fn websocket_stream_close_order(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    // The offsets cover the microtasks between the completion of the first send and the start
    // of the second one.
    for offset in 0..10u32 {
        let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
        let control = instance.hold_ws_io(WsIoOperation::Send, false, WsIoReceive::Closed);
        let (result, output) = tokio::time::timeout(
            Duration::from_secs(10),
            instance.invoke_and_capture_output(
                None,
                "test-stream-close-order",
                &[Val::U32(offset)],
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("offset {offset}: the close did not finish"));
        assert_eq!(result?, Some(Val::Bool(true)), "offset {offset}: {output}");
        assert!(control.received.load(Ordering::SeqCst), "offset {offset}");
        assert_eq!(control.dropped.load(Ordering::SeqCst), 1, "offset {offset}");
        assert_eq!(
            instance.read_ws_sent(),
            vec![WsSentMessage::Close(Some(3004), Some("first".to_string()))],
            "offset {offset}"
        );
    }
    Ok(())
}

#[test]
async fn websocket_stream_failure_close(
    #[tagged_as("websocket")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let prepared = GolemPreparedComponent::new(compiled.wasm_path())?;
    for (kind, close) in [
        ("bad-chunk", WsSentMessage::Close(None, None)),
        (
            "abort-held-send",
            WsSentMessage::Close(Some(3004), Some("first".to_string())),
        ),
        (
            "abort-unprintable",
            WsSentMessage::Close(Some(3004), Some("first".to_string())),
        ),
        (
            "abort-alone",
            WsSentMessage::Close(Some(1000), Some(String::new())),
        ),
    ] {
        let mut instance = TestInstance::from_golem_prepared(&prepared).await?;
        // Holds the receive until a native close releases the connection.
        let control = instance.hold_ws_io(WsIoOperation::Send, false, WsIoReceive::Closed);
        let (result, output) = tokio::time::timeout(
            Duration::from_secs(10),
            instance.invoke_and_capture_output(
                None,
                "test-stream-failure-close",
                &[Val::String(kind.to_string())],
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("{kind}: the stream did not settle"));
        assert_eq!(result?, Some(Val::Bool(true)), "{kind}: {output}");
        assert!(control.received.load(Ordering::SeqCst), "{kind}");
        assert_eq!(control.dropped.load(Ordering::SeqCst), 1, "{kind}");
        assert_eq!(instance.read_ws_sent(), vec![close], "{kind}");
    }
    Ok(())
}
