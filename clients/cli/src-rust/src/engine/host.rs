//! `globalThis.__host`: the only way the TypeScript half reaches anything outside QuickJS.
//!
//! The context has no file, network or process access of its own. Everything it can do is a
//! function here: the web primitives (`crate::web`), cancellable sleeps, logging, and `invoke`,
//! which reaches the commands in `crate::commands`. `clients/cli/src/host.ts` declares the same
//! object on the TypeScript side.

use std::rc::Rc;

use rquickjs::{
    function::{Async, Opt},
    Ctx, Exception, Function, Object, Result, TypedArray, Value,
};
use serde::Serialize;

use super::{timers::Timers, Log};
use crate::{
    commands::{self, Host, Reply, Request},
    web::{self, crypto::CryptoError, crypto::Hash},
};

/// Copies a `Uint8Array`'s bytes (only the view's own range) out of the engine.
fn bytes_of(array: &TypedArray<'_, u8>) -> Result<Vec<u8>> {
    // SAFETY: the slice is copied before any JavaScript can run again.
    unsafe { array.as_bytes() }
        .map(<[u8]>::to_vec)
        .ok_or_else(|| rquickjs::Error::new_from_js("detached ArrayBuffer", "Uint8Array"))
}

/// An optional argument JavaScript may also pass as `undefined` or `null`, which `Opt` alone refuses.
fn present<'js, T: rquickjs::FromJs<'js>>(
    ctx: &Ctx<'js>,
    arg: Opt<Value<'js>>,
) -> Result<Option<T>> {
    match arg.0 {
        Some(v) if !v.is_undefined() && !v.is_null() => T::from_js(ctx, v).map(Some),
        _ => Ok(None),
    }
}

fn u8array<'js>(ctx: &Ctx<'js>, bytes: Vec<u8>) -> Result<TypedArray<'js, u8>> {
    TypedArray::new(ctx.clone(), bytes)
}

fn dom(ctx: &Ctx<'_>, e: CryptoError) -> rquickjs::Error {
    Exception::throw_dom(ctx, e.dom_name(), e.message())
}

fn hash(ctx: &Ctx<'_>, name: &str) -> Result<Hash> {
    Hash::parse(name).map_err(|e| dom(ctx, e))
}

fn to_js<'js>(ctx: &Ctx<'js>, value: &impl Serialize) -> Result<Value<'js>> {
    let json = serde_json::to_string(value)
        .map_err(|e| Exception::throw_internal(ctx, &format!("encode: {e}")))?;
    ctx.json_parse(json)
}

pub fn install<'js>(ctx: &Ctx<'js>, host: Rc<Host>, log: Rc<dyn Log>) -> Result<()> {
    let o = Object::new(ctx.clone())?;
    let timers = Rc::new(Timers::default());

    o.set(
        "utf8Encode",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, text: String| {
            u8array(&ctx, text.into_bytes())
        })?,
    )?;
    o.set(
        "utf8Decode",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, bytes: TypedArray<'js, u8>, fatal: bool, ignore_bom: bool| {
                web::encoding::decode_utf8(&bytes_of(&bytes)?, fatal, ignore_bom)
                    .map_err(|m| Exception::throw_type(&ctx, &m))
            },
        )?,
    )?;

    o.set(
        "randomBytes",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, length: u32| {
            let bytes = web::crypto::random_bytes(length as usize).map_err(|e| dom(&ctx, e))?;
            u8array(&ctx, bytes)
        })?,
    )?;
    o.set(
        "digest",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, name: String, data: TypedArray<'js, u8>| {
                let h = hash(&ctx, &name)?;
                u8array(&ctx, web::crypto::digest(h, &bytes_of(&data)?))
            },
        )?,
    )?;
    o.set(
        "hmacSign",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, name: String, key: TypedArray<'js, u8>, data: TypedArray<'js, u8>| {
                let h = hash(&ctx, &name)?;
                let mac = web::crypto::hmac_sign(h, &bytes_of(&key)?, &bytes_of(&data)?)
                    .map_err(|e| dom(&ctx, e))?;
                u8array(&ctx, mac)
            },
        )?,
    )?;
    o.set(
        "hmacVerify",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             name: String,
             key: TypedArray<'js, u8>,
             data: TypedArray<'js, u8>,
             signature: TypedArray<'js, u8>| {
                let h = hash(&ctx, &name)?;
                web::crypto::hmac_verify(
                    h,
                    &bytes_of(&key)?,
                    &bytes_of(&data)?,
                    &bytes_of(&signature)?,
                )
                .map_err(|e| dom(&ctx, e))
            },
        )?,
    )?;
    o.set(
        "hkdf",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             name: String,
             ikm: TypedArray<'js, u8>,
             salt: TypedArray<'js, u8>,
             info: TypedArray<'js, u8>,
             length: u32| {
                let h = hash(&ctx, &name)?;
                let okm = web::crypto::hkdf(
                    h,
                    &bytes_of(&ikm)?,
                    &bytes_of(&salt)?,
                    &bytes_of(&info)?,
                    length as usize,
                )
                .map_err(|e| dom(&ctx, e))?;
                u8array(&ctx, okm)
            },
        )?,
    )?;
    o.set(
        "aesGcmEncrypt",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             key: TypedArray<'js, u8>,
             iv: TypedArray<'js, u8>,
             aad: TypedArray<'js, u8>,
             data: TypedArray<'js, u8>| {
                let out = web::crypto::aes_gcm_encrypt(
                    &bytes_of(&key)?,
                    &bytes_of(&iv)?,
                    &bytes_of(&aad)?,
                    &bytes_of(&data)?,
                )
                .map_err(|e| dom(&ctx, e))?;
                u8array(&ctx, out)
            },
        )?,
    )?;
    o.set(
        "aesGcmDecrypt",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             key: TypedArray<'js, u8>,
             iv: TypedArray<'js, u8>,
             aad: TypedArray<'js, u8>,
             data: TypedArray<'js, u8>| {
                let out = web::crypto::aes_gcm_decrypt(
                    &bytes_of(&key)?,
                    &bytes_of(&iv)?,
                    &bytes_of(&aad)?,
                    &bytes_of(&data)?,
                )
                .map_err(|e| dom(&ctx, e))?;
                u8array(&ctx, out)
            },
        )?,
    )?;

    o.set(
        "urlParse",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, input: String, base: Opt<Value<'js>>| {
                let base: Option<String> = present(&ctx, base)?;
                let parts = web::url::parse(&input, base.as_deref())
                    .map_err(|m| Exception::throw_type(&ctx, &m))?;
                to_js(&ctx, &parts)
            },
        )?,
    )?;
    o.set(
        "urlSet",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, href: String, component: String, value: String| {
                let parts = web::url::set(&href, &component, &value)
                    .map_err(|m| Exception::throw_type(&ctx, &m))?;
                to_js(&ctx, &parts)
            },
        )?,
    )?;
    o.set(
        "formParse",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, query: String| {
            to_js(&ctx, &web::url::form_parse(&query))
        })?,
    )?;
    o.set(
        "formSerialize",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, pairs_json: String| {
            let pairs: Vec<(String, String)> = serde_json::from_str(&pairs_json)
                .map_err(|e| Exception::throw_type(&ctx, &format!("pairs: {e}")))?;
            Ok::<_, rquickjs::Error>(web::url::form_serialize(&pairs))
        })?,
    )?;

    let sink = log.clone();
    o.set(
        "log",
        Function::new(ctx.clone(), move |level: String, message: String| {
            sink.write(&level, &message)
        })?,
    )?;

    let t = timers.clone();
    o.set(
        "sleep",
        Function::new(
            ctx.clone(),
            Async(move |id: u32, ms: f64| {
                let t = t.clone();
                let cancelled = t.start(id);
                async move { t.wait(id, ms, cancelled).await }
            }),
        )?,
    )?;
    let t = timers.clone();
    o.set(
        "cancelSleep",
        Function::new(ctx.clone(), move |id: u32| t.cancel(id))?,
    )?;

    let sockets = Rc::new(crate::net::ws::Sockets::default());
    let ws = sockets.clone();
    o.set(
        "wsOpen",
        Function::new(
            ctx.clone(),
            Async(move |ctx: Ctx<'js>, url: String| {
                let ws = ws.clone();
                async move {
                    ws.open(&url)
                        .await
                        .map_err(|e| Exception::throw_message(&ctx, &e))
                }
            }),
        )?,
    )?;
    let ws = sockets.clone();
    o.set(
        "wsNext",
        Function::new(
            ctx.clone(),
            Async(move |ctx: Ctx<'js>, id: u32| {
                let ws = ws.clone();
                async move {
                    use crate::net::ws::Event;
                    let event = ws
                        .next(id)
                        .await
                        .map_err(|e| Exception::throw_message(&ctx, &e))?;
                    let out = Object::new(ctx.clone())?;
                    match event {
                        Event::Text(text) => {
                            out.set("type", "text")?;
                            out.set("data", text)?;
                        }
                        Event::Binary(bytes) => {
                            out.set("type", "binary")?;
                            out.set("data", u8array(&ctx, bytes)?)?;
                        }
                        Event::Close {
                            code,
                            reason,
                            clean,
                        } => {
                            out.set("type", "close")?;
                            out.set("code", code)?;
                            out.set("reason", reason)?;
                            out.set("clean", clean)?;
                        }
                    }
                    Ok::<_, rquickjs::Error>(out)
                }
            }),
        )?,
    )?;
    let ws = sockets.clone();
    o.set(
        "wsSend",
        Function::new(
            ctx.clone(),
            Async(move |ctx: Ctx<'js>, id: u32, data: Value<'js>| {
                use tokio_tungstenite::tungstenite::Message;
                let ws = ws.clone();
                let message = if let Some(text) = data.as_string() {
                    text.to_string().map(|t| Message::Text(t.into()))
                } else {
                    TypedArray::<u8>::from_value(data)
                        .and_then(|b| bytes_of(&b))
                        .map(|b| Message::Binary(b.into()))
                };
                async move {
                    ws.send(id, message?)
                        .await
                        .map_err(|e| Exception::throw_message(&ctx, &e))
                }
            }),
        )?,
    )?;
    let ws = sockets.clone();
    o.set(
        "wsClose",
        Function::new(
            ctx.clone(),
            Async(
                move |ctx: Ctx<'js>, id: u32, code: Opt<Value<'js>>, reason: Opt<Value<'js>>| {
                    let ws = ws.clone();
                    let code = present::<u16>(&ctx, code);
                    let reason = present::<String>(&ctx, reason);
                    async move {
                        ws.close(id, code?, reason?.unwrap_or_default())
                            .await
                            .map_err(|e| Exception::throw_message(&ctx, &e))
                    }
                },
            ),
        )?,
    )?;

    o.set(
        "invoke",
        Function::new(
            ctx.clone(),
            Async(
                move |ctx: Ctx<'js>, command: String, args: String, bytes: Opt<Value<'js>>| {
                    let host = host.clone();
                    let bytes = present::<TypedArray<'js, u8>>(&ctx, bytes)
                        .and_then(|b| b.as_ref().map(bytes_of).transpose());
                    async move {
                        let bytes = bytes?;
                        let args = serde_json::from_str(&args).map_err(|e| {
                            Exception::throw_type(&ctx, &format!("{command}: arguments: {e}"))
                        })?;
                        let request = Request {
                            command,
                            args,
                            bytes,
                        };
                        match commands::dispatch(&host, request).await {
                            Ok(Reply::Json(v)) => {
                                Ok(rquickjs::String::from_str(ctx.clone(), &v.to_string())?
                                    .into_value())
                            }
                            Ok(Reply::Bytes(b)) => Ok(u8array(&ctx, b)?.into_value()),
                            Err(message) => Err(Exception::throw_message(&ctx, &message)),
                        }
                    }
                },
            ),
        )?,
    )?;

    ctx.globals().set("__host", o)
}
