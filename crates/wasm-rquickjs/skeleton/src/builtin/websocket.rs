use golem_websocket::{Error as WsError, Message, WebsocketConnection};
use rquickjs::class::Trace;
use rquickjs::{Ctx, Exception, JsLifetime, TypedArray};
use std::cell::RefCell;
use std::rc::Rc;

fn receive_result_to_js<'js>(
    ctx: &Ctx<'js>,
    result: Result<Message, WsError>,
) -> rquickjs::Result<rquickjs::Value<'js>> {
    let arr = rquickjs::Array::new(ctx.clone())?;
    match result {
        Ok(Message::Text(text)) => {
            arr.set(0, "text")?;
            arr.set(1, text)?;
        }
        Ok(Message::Binary(data)) => {
            arr.set(0, "binary")?;
            let ab = rquickjs::ArrayBuffer::new(ctx.clone(), data)?;
            arr.set(1, ab)?;
        }
        Err(WsError::Closed(info)) => {
            arr.set(0, "closed")?;
            let (code, reason) = match info {
                Some(ci) => (ci.code as i32, ci.reason),
                None => (1000, String::new()),
            };
            let close_obj = rquickjs::Object::new(ctx.clone())?;
            close_obj.set("code", code)?;
            close_obj.set("reason", reason)?;
            arr.set(1, close_obj)?;
        }
        Err(error) => {
            arr.set(0, "error")?;
            arr.set(1, format!("{error:?}"))?;
        }
    }
    Ok(arr.into_value())
}

#[rquickjs::module]
pub mod native_module {
    pub use super::WsConnection;

    #[rquickjs::function]
    pub async fn ws_connect(
        ctx: rquickjs::Ctx<'_>,
        url: String,
        protocols: Vec<String>,
    ) -> rquickjs::Result<super::WsConnection> {
        super::ws_connect_impl(&ctx, url, protocols).await
    }
}

async fn ws_connect_impl(
    ctx: &Ctx<'_>,
    url: String,
    protocols: Vec<String>,
) -> rquickjs::Result<WsConnection> {
    crate::internal::preinit::check("WebSocket connection", "remote endpoint");
    let headers = if protocols.is_empty() {
        None
    } else {
        Some(vec![(
            "Sec-WebSocket-Protocol".to_string(),
            protocols.join(", "),
        )])
    };

    match WebsocketConnection::connect(url, headers, None).await {
        Ok(conn) => Ok(WsConnection {
            inner: RefCell::new(Some(Rc::new(conn))),
        }),
        Err(e) => Err(Exception::throw_message(
            ctx,
            &format!("WebSocket connection failed: {e:?}"),
        )),
    }
}

#[derive(Trace, JsLifetime)]
#[rquickjs::class]
pub struct WsConnection {
    #[qjs(skip_trace)]
    inner: RefCell<Option<Rc<WebsocketConnection>>>,
}

#[rquickjs::methods]
impl WsConnection {
    #[qjs(constructor)]
    pub fn new(ctx: Ctx<'_>) -> rquickjs::Result<Self> {
        Err(Exception::throw_message(
            &ctx,
            "WsConnection cannot be constructed directly, use ws_connect()",
        ))
    }

    pub async fn send_text(&self, ctx: Ctx<'_>, data: String) -> rquickjs::Result<()> {
        let conn = self
            .inner
            .borrow()
            .as_ref()
            .cloned()
            .ok_or_else(|| Exception::throw_message(&ctx, "WebSocket is closed"))?;
        conn.send(Message::Text(data))
            .await
            .map_err(|e| Exception::throw_message(&ctx, &format!("WebSocket send failed: {e:?}")))
    }

    pub async fn send_binary(
        &self,
        ctx: Ctx<'_>,
        data: TypedArray<'_, u8>,
    ) -> rquickjs::Result<()> {
        let data = crate::wrappers::copy_typed_array_bytes(&data)
            .ok_or_else(|| Exception::throw_message(&ctx, "WebSocket data buffer is detached"))?;
        let conn = self
            .inner
            .borrow()
            .as_ref()
            .cloned()
            .ok_or_else(|| Exception::throw_message(&ctx, "WebSocket is closed"))?;
        conn.send(Message::Binary(data))
            .await
            .map_err(|e| Exception::throw_message(&ctx, &format!("WebSocket send failed: {e:?}")))
    }

    /// Async receive. Directly awaits the asynchronous host import.
    ///
    /// Returns: [type, data]
    ///   "text"    → data is the string
    ///   "binary"  → data is an ArrayBuffer
    ///   "closed"  → data is { code, reason }
    ///   "error"   → data is an error description string
    pub async fn receive<'js>(&self, ctx: Ctx<'js>) -> rquickjs::Result<rquickjs::Value<'js>> {
        {
            let conn = self
                .inner
                .borrow()
                .as_ref()
                .cloned()
                .ok_or_else(|| Exception::throw_message(&ctx, "WebSocket is closed"))?;
            let result = conn.receive().await;
            receive_result_to_js(&ctx, result)
        }
    }

    pub async fn close(
        &self,
        ctx: Ctx<'_>,
        code: rquickjs::Value<'_>,
        reason: rquickjs::Value<'_>,
    ) -> rquickjs::Result<()> {
        let conn = match self.inner.borrow_mut().take() {
            Some(c) => c,
            None => return Ok(()),
        };

        let code_opt = if code.is_null() || code.is_undefined() {
            None
        } else {
            Some(code.as_int().unwrap_or(1000) as u16)
        };

        let reason_opt = if reason.is_null() || reason.is_undefined() {
            None
        } else {
            reason
                .as_string()
                .map(|s| s.to_string().unwrap_or_default())
        };

        conn.close(code_opt, reason_opt)
            .await
            .map_err(|e| Exception::throw_message(&ctx, &format!("WebSocket close failed: {e:?}")))
    }
}

pub const WEBSOCKET_JS: &str = include_str!("websocket.js");

pub const WIRE_JS: &str = r#"
    import {
        WebSocket as __WebSocket,
        WebSocketStream as __WebSocketStream,
        MessageEvent as __WsMessageEvent,
        CloseEvent as __WsCloseEvent,
        ErrorEvent as __WsErrorEvent,
    } from '__wasm_rquickjs_builtin/websocket';
    globalThis.WebSocket = __WebSocket;
    globalThis.WebSocketStream = __WebSocketStream;
    globalThis.MessageEvent = __WsMessageEvent;
    globalThis.CloseEvent = __WsCloseEvent;
    globalThis.ErrorEvent = __WsErrorEvent;
"#;
