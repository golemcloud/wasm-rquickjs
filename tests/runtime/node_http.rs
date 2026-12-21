use crate::common::test_server::{
    ResponseBodyServerEvent, start_response_body_abort_test_server, start_test_server,
};
use crate::common::{CompiledTest, FeatureCombination, invoke_and_capture_output};
use camino::Utf8Path;
use test_r::{test, test_dep};
use wasmtime::component::Val;

async fn response_cancellation(compiled: &CompiledTest, test_case: u8) -> anyhow::Result<()> {
    if test_case == 20 {
        let listener = tokio::net::TcpListener::bind("0.0.0.0:0").await?;
        let args = [Val::U16(listener.local_addr()?.port()), Val::U8(test_case)];
        let invocation = invoke_and_capture_output(
            compiled.wasm_path(),
            None,
            "http-response-cancellation",
            &args,
        );
        let (result, output) = tokio::select! {
            accepted = listener.accept() => {
                anyhow::bail!("a pre-aborted request connected: {accepted:?}");
            }
            completed = tokio::time::timeout(std::time::Duration::from_secs(30), invocation) => {
                completed?
            }
        };
        assert_eq!(result?, Some(Val::Bool(true)), "case {test_case}: {output}");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept())
                .await
                .is_err(),
            "a pre-aborted request must not connect after completing"
        );
        return Ok(());
    }
    let (port, _server, mut events) = start_response_body_abort_test_server().await;
    let args = [Val::U16(port), Val::U8(test_case)];
    let invocation = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-response-cancellation",
        &args,
    );
    tokio::pin!(invocation);
    // Initial Wasmtime compilation can be slow on a cold cache. Start the cancellation deadline
    // only once the guest is actually receiving the response.
    let mut started = Box::pin(async {
        for expected in [
            ResponseBodyServerEvent::Connected,
            ResponseBodyServerEvent::HeadSent,
        ] {
            assert_eq!(events.recv().await, Some(expected));
        }
    });
    let completed = tokio::select! {
        result = &mut invocation => Some(result),
        result = tokio::time::timeout(std::time::Duration::from_secs(180), &mut started) => {
            result?;
            None
        },
    };
    let (result, output) = if let Some(result) = completed {
        // A fast unread-body cancellation can finish while the arrival events are already queued.
        tokio::time::timeout(std::time::Duration::from_secs(1), &mut started).await?;
        result
    } else {
        tokio::time::timeout(std::time::Duration::from_secs(30), invocation)
            .await
            .unwrap_or_else(|_| {
                panic!("response cancellation case {test_case} kept the invocation alive")
            })
    };
    drop(started);
    println!("{output}");
    assert_eq!(result?, Some(Val::Bool(true)), "case {test_case}: {output}");
    assert_eq!(events.try_recv()?, ResponseBodyServerEvent::Released);
    Ok(())
}

#[test]
async fn net_read_callback_turns(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    read_callback_turns(compiled, 0).await
}

#[test]
async fn net_read_callback_pause_resume(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    read_callback_turns(compiled, 1).await
}

#[test]
async fn net_read_callback_destroy(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    read_callback_turns(compiled, 2).await
}

async fn read_callback_turns(compiled: &CompiledTest, test_case: u8) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "net-read-callback-turns",
        &[Val::U8(test_case)],
    )
    .await;
    let Some(Val::String(trace)) = result? else {
        anyhow::bail!("missing read trace: {output}");
    };
    let trace: serde_json::Value = serde_json::from_str(&trace)?;
    if test_case == 2 {
        assert_eq!(trace["response"], "", "{trace} {output}");
        assert!(trace["bytes"].as_u64().unwrap() > 0, "{trace}");
    } else {
        assert_eq!(trace["response"], "ok", "{trace} {output}");
        assert_eq!(trace["bytes"], 48 * 1024, "{trace} {output}");
    }
    let mut pending_tick = false;
    let mut destroyed = false;
    let mut closes = 0;
    for event in trace["events"].as_array().unwrap() {
        let Some(name) = event.as_str() else {
            assert!(test_case == 2 && event[0] == "client-error", "{trace}");
            continue;
        };
        match name {
            "data" => {
                assert!(!destroyed, "late read after destruction: {trace}");
                assert!(!pending_tick, "read callback overtook nextTick: {trace}");
                pending_tick = true;
            }
            "tick" => pending_tick = false,
            "end" => {
                assert!(!destroyed, "late EOF after destruction: {trace}");
                assert!(!pending_tick, "EOF overtook nextTick: {trace}");
            }
            "destroy" => destroyed = true,
            "server-close" => closes += 1,
            other => anyhow::bail!("unexpected {other}: {trace}"),
        }
    }
    assert_eq!(closes, 1, "{trace}");
    Ok(())
}

#[test]
async fn node_http_buffered_request_fin(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for test_case in 0..4 {
        let (result, output) = invoke_and_capture_output(
            compiled.wasm_path(),
            None,
            "http-buffered-request-fin",
            &[Val::U8(test_case)],
        )
        .await;
        let Some(Val::String(trace)) = result? else {
            anyhow::bail!("missing FIN trace: {output}");
        };
        let trace: serde_json::Value = serde_json::from_str(&trace)?;
        assert_eq!(
            trace["response"],
            concat!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nconnection: close\r\n",
                "date: now\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nbye\r\n0\r\n\r\n"
            ),
            "case {test_case}: {trace} {output}"
        );
    }
    Ok(())
}

#[test]
async fn node_http_response_cancellation_destroy(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    response_cancellation(compiled, 0).await
}

#[test]
async fn node_http_response_cancellation_abort_request(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for test_case in [1, 18, 19, 20, 21, 22] {
        response_cancellation(compiled, test_case).await?;
    }
    Ok(())
}

/// The events after a request's signal aborts, or its legacy `abort()` runs, at each point of its
/// response's lifecycle. The expected traces are those of native Node v24.19.0 against the same
/// server bytes, with the default agent and with `agent: false`. A keep-alive request ends with
/// its response, so a later abort does nothing; a request without keep-alive stays open until its
/// response closed, so an abort until then fails it. wasi:http hides the `Connection` header, so a default-agent request
/// whose response says `Connection: close` behaves as keep-alive here, unlike in Node.
#[test]
async fn node_http_abort_signal_matrix(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    const PENDING: &str = r#"["ABORT@pending","req.error:AbortError","res.aborted","req.close","res.error:aborted","res.close"]"#;
    let close = [
        PENDING,
        r#"["complete=true ended=false","ABORT@buffered","req.error:AbortError","res.end","res.close","req.close"]"#,
        r#"["res.end","ABORT@end","req.error:AbortError","res.close","req.close"]"#,
        r#"["res.end","res.close","ABORT@close","req.error:AbortError","req.close"]"#,
        r#"["res.end","ABORT@prepended-close","res.close","req.error:AbortError","req.close"]"#,
        r#"["res.end","res.close","req.close","ABORT@after-close"]"#,
        r#"["ABORT@abort-pending","req.abort","res.aborted","req.close","res.error:aborted","res.close"]"#,
        r#"["res.end","ABORT@abort-end","req.abort","res.close","req.close"]"#,
        r#"["res.end","res.close","req.close","ABORT@abort-after-close","req.abort"]"#,
    ];
    let keep_alive = [
        PENDING,
        r#"["complete=true ended=false","ABORT@buffered","req.error:AbortError","res.end","req.close","res.close"]"#,
        r#"["res.end","ABORT@end","req.close","res.close"]"#,
        r#"["res.end","req.close","res.close","ABORT@close"]"#,
        r#"["res.end","req.close","ABORT@prepended-close","res.close"]"#,
        r#"["res.end","req.close","res.close","ABORT@after-close"]"#,
        r#"["ABORT@abort-pending","req.abort","res.aborted","req.close","res.error:aborted","res.close"]"#,
        r#"["res.end","ABORT@abort-end","req.close","req.abort","res.close"]"#,
        r#"["res.end","req.close","res.close","ABORT@abort-after-close","req.abort"]"#,
    ];
    let (port, _server, _events) = start_response_body_abort_test_server().await;
    let mut mismatches = Vec::new();
    for (keep, expected) in [(false, close), (true, keep_alive)] {
        for (scenario, expected) in expected.into_iter().enumerate() {
            let args = [Val::U16(port), Val::U8(scenario as u8), Val::Bool(keep)];
            let (result, output) = invoke_and_capture_output(
                compiled.wasm_path(),
                None,
                "http-abort-signal-matrix",
                &args,
            )
            .await;
            let trace = match result? {
                Some(Val::String(trace)) => trace,
                other => anyhow::bail!("scenario {scenario}: {other:?}: {output}"),
            };
            if trace != expected {
                mismatches.push(format!(
                    "keep-alive {keep}, scenario {scenario}:\n  node: {expected}\n  wasm: {trace}"
                ));
            }
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
    Ok(())
}

#[test]
async fn node_http_agent_release(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (port, _server) = start_test_server().await;
    let queued = "queued:1,free,reuse,free,pooled:1";
    for (scenario, expected) in [
        ("maxSockets", queued),
        ("maxTotalSockets", queued),
        ("throw", "handler failed,free,pooled:1"),
        (
            "throwOnClose",
            "queued:1,close failed,new,destroyed:true,pooled:0",
        ),
    ] {
        let (result, _) = invoke_and_capture_output(
            compiled.wasm_path(),
            None,
            "http-agent-release",
            &[Val::U16(port), Val::String(scenario.into())],
        )
        .await;
        assert_eq!(result?, Some(Val::String(expected.into())), "{scenario}");
    }
    Ok(())
}

#[test]
async fn node_http_response_cancellation_destroy_request(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    response_cancellation(compiled, 2).await
}

#[test]
async fn node_http_response_cancellation_errors_and_unread(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for test_case in [3, 4, 5, 9, 10, 11] {
        response_cancellation(compiled, test_case).await?;
    }
    Ok(())
}

#[test]
async fn node_http_response_cancellation_eof_and_transport_error(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for test_case in [6, 7, 8, 12, 13, 17] {
        response_cancellation(compiled, test_case).await?;
    }
    Ok(())
}

#[test]
async fn node_http_response_cancellation_backpressure(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for test_case in 14..=16 {
        response_cancellation(compiled, test_case).await?;
    }
    Ok(())
}

#[test_dep(tagged_as = "node_http", scope = Cloneable)]
async fn compiled_node_http() -> CompiledTest {
    let path = Utf8Path::new("examples/runtime/node-http");
    CompiledTest::new(path, true)
        .await
        .expect("Failed to compile node_http")
}

#[test_dep(tagged_as = "node_http_profiling", scope = Cloneable)]
async fn compiled_node_http_profiling() -> CompiledTest {
    let path = Utf8Path::new("examples/runtime/node-http");
    // The ordinary and profiling dependencies coexist in group8. Keep their
    // component artifacts separate so one feature set cannot overwrite the other.
    CompiledTest::new_with_features(path, false, FeatureCombination::NetWriteProfiling)
        .await
        .expect("Failed to compile node_http")
}

#[test]
async fn node_http_get(#[tagged_as("node_http")] compiled: &CompiledTest) -> anyhow::Result<()> {
    let (port, _server) = start_test_server().await;

    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-get", &[Val::U16(port)]).await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 1 - http.get"));
    assert!(output.contains("Status: 200"));
    assert!(output.contains("StatusMessage: OK"));
    assert!(output.contains("HttpVersion: 1.1"));
    assert!(output.contains("Complete: true"));

    Ok(())
}

#[test]
async fn node_http_post_json(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (port, _server) = start_test_server().await;

    // First post to create a todo, then we check the response
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-post-json",
        &[Val::U16(port)],
    )
    .await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 2 - http.request POST"));
    assert!(output.contains("Status: 201"));
    assert!(output.contains("Response title: foo"));
    assert!(output.contains("Response userId: 1"));

    Ok(())
}

#[test]
async fn node_http_request_with_headers(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (port, _server) = start_test_server().await;

    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-request-with-headers",
        &[Val::U16(port)],
    )
    .await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 3 - headers"));
    assert!(output.contains("Status: 200"));
    assert!(output.contains("hasHeader X-Another: true"));
    assert!(output.contains("getHeader X-Another: value"));
    assert!(output.contains("hasHeader X-Another after remove: false"));
    assert!(output.contains("Body received: true"));

    Ok(())
}

#[test]
async fn node_http_constants(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-constants", &[]).await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 4 - constants"));
    assert!(output.contains("METHODS is array: true"));
    assert!(output.contains("METHODS includes GET: true"));
    assert!(output.contains("METHODS includes POST: true"));
    assert!(output.contains("STATUS_CODES[200]: OK"));
    assert!(output.contains("STATUS_CODES[404]: Not Found"));
    assert!(output.contains("STATUS_CODES[500]: Internal Server Error"));
    assert!(output.contains("maxHeaderSize: 16384"));
    assert!(output.contains("Agent keepAlive: true"));
    assert!(output.contains("Agent maxSockets: Infinity"));
    assert!(output.contains("Agent options prototype is null: true"));
    assert!(output.contains("Agent options has scheduling: false"));
    assert!(output.contains("Agent options path is null: true"));
    assert!(output.contains("Agent options noDelay defaults true: true"));
    assert!(output.contains("Agent options preserve noDelay false: true"));
    assert!(output.contains("Agent timeout assignment: 1234"));
    assert!(output.contains("globalAgent exists: true"));
    assert!(output.contains("validateHeaderName valid: passed"));
    assert!(output.contains("validateHeaderName invalid: correctly threw"));
    assert!(output.contains("createServer: succeeded, type: object"));

    Ok(())
}

#[test]
async fn node_http_self_connect(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-self-connect", &[]).await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 5 - self-connect"));
    assert!(output.contains("Server listening on port"));
    assert!(output.contains("Server received request"));
    assert!(output.contains("Got response, status: 200"));
    assert!(output.contains("server closed"));

    Ok(())
}

#[test]
async fn node_http_self_connect_post(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-self-connect-post", &[]).await;
    let _ = r?;

    println!("{output}");

    assert!(output.contains("node:http test 6 - self-connect POST"));
    assert!(output.contains("Server listening on port"));
    assert!(output.contains("Server received POST request"));
    assert!(output.contains("Server body complete: \"hello\""));
    assert!(output.contains("Got response, status: 200"));
    assert!(output.contains("server closed"));

    Ok(())
}

#[test]
async fn node_http_abort_isolation(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-abort-isolation", &[]).await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_request_body_completion(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        invoke_and_capture_output(
            compiled.wasm_path(),
            None,
            "http-request-body-completion",
            &[],
        ),
    )
    .await?;
    println!("{output}");
    assert_eq!(result?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_response_lifecycle(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-response-lifecycle", &[]).await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_response_repeated_end_callbacks(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-response-repeated-end-callbacks",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_response_post_close_writes(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-response-post-close-writes",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipeline_backpressure(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipeline-backpressure",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipeline_backpressure_profile(
    #[tagged_as("node_http_profiling")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipeline-backpressure-profile",
        &[],
    )
    .await;
    println!("{output}");
    let Some(Val::String(profile)) = result? else {
        anyhow::bail!("http-pipeline-backpressure-profile did not return a JSON string");
    };
    let profile: serde_json::Value = serde_json::from_str(&profile)?;
    println!("{}", serde_json::to_string_pretty(&profile)?);
    assert_eq!(profile["valid"], true);
    assert!(profile["wallMs"].as_u64().is_some());
    assert!(profile["memory"]["heapUsedHighWater"].as_u64().is_some());
    assert!(
        profile["writeProfile"]["js"]["nativeCrossings"]
            .as_u64()
            .is_some_and(|crossings| crossings > 0)
    );
    Ok(())
}

#[test]
async fn node_http_request_trailers(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-request-trailers", &[]).await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_request_trailer_errors(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-request-trailer-errors",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipelined_response_order(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipelined-response-order",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_expect_continue_flow(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-expect-continue-flow", &[])
            .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_response_after_buffered_request_end(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-response-after-buffered-request-end",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_half_open_pipelined_requests(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-half-open-pipelined-requests",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipelined_close_lifecycle(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipelined-close-lifecycle",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipelined_connection_close(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipelined-connection-close",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_pipelined_active_timeout(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipelined-active-timeout",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
#[test_r::flaky(2)]
async fn net_write_timeout_lifecycle(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "net-write-timeout-lifecycle",
        &[],
    )
    .await;
    assert!(output.is_empty(), "unexpected output: {output}");
    assert_eq!(result?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_close_idle_connections(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-close-idle-connections",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_idle_resource_reclamation(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-idle-resource-reclamation",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_zero_keep_alive_timeout(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-zero-keep-alive-timeout",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_unread_request_body_disposal(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-unread-request-body-disposal",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_server_request_destroy(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-server-request-destroy",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_partially_consumed_request_body(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-partially-consumed-request-body",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_resume_scheduled_request_body(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-resume-scheduled-request-body",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_complete_unread_request_body(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-complete-unread-request-body",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_client_response_ownership(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-client-response-ownership",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_informational_write_after_close(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-informational-write-after-close",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_max_requests_closes_socket(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-max-requests-closes-socket",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_net_writev_boundaries(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "net-writev-boundaries", &[]).await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_net_read_end_after_data_ticks(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "net-read-end-after-data-ticks",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_net_write_profile(
    #[tagged_as("node_http_profiling")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    for (chunk_size, chunk_count) in [
        (4 * 1024, 16),
        (4 * 1024, 256),
        (64 * 1024, 4),
        (64 * 1024 + 1, 4),
        (1024 * 1024, 2),
    ] {
        for corked in [false, true] {
            let (result, output) = invoke_and_capture_output(
                compiled.wasm_path(),
                None,
                "net-write-profile",
                &[
                    Val::U32(chunk_size),
                    Val::U32(chunk_count),
                    Val::Bool(corked),
                ],
            )
            .await;
            println!("{output}");
            let Some(Val::String(profile)) = result? else {
                anyhow::bail!("net-write-profile did not return a JSON string");
            };
            let profile: serde_json::Value = serde_json::from_str(&profile)?;
            assert_eq!(profile["expectedBytes"], profile["receivedBytes"]);
            assert_eq!(
                profile["native"]["requestedBytes"],
                profile["expectedBytes"]
            );
            assert_eq!(
                profile["native"]["completedBytes"],
                profile["expectedBytes"]
            );
            assert_eq!(
                profile["receiver"]["native"]["completedReadBytes"],
                profile["expectedBytes"]
            );
            assert!(profile["js"]["nativeCrossings"].as_u64().unwrap() > 0);
            assert!(
                profile["receiver"]["js"]["nativeReadCrossings"]
                    .as_u64()
                    .unwrap()
                    > 0
            );
            println!("{}", serde_json::to_string_pretty(&profile)?);
        }
    }
    Ok(())
}

#[test]
async fn node_http_pipelined_max_requests(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-pipelined-max-requests",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(r?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_custom_connection_rejected(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-custom-connection-rejected",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(result?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn node_http_falsy_port_uses_protocol_default(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "http-falsy-port-uses-protocol-default",
        &[],
    )
    .await;
    println!("{output}");
    assert_eq!(result?, Some(Val::Bool(true)));
    Ok(())
}

#[test]
#[test_r::flaky(2)]
async fn node_http_response_persistence(
    #[tagged_as("node_http")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    let (result, output) =
        invoke_and_capture_output(compiled.wasm_path(), None, "http-response-persistence", &[])
            .await;
    println!("{output}");
    assert_eq!(result?, Some(Val::Bool(true)));
    Ok(())
}
