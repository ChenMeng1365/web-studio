//! LLM 对话（OpenAI 兼容协议，默认本机 Ollama 11434）。

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::app::App;

/// 调用 /v1/chat/completions，返回 assistant 文本。
pub fn call(app: &App, msgs: &[(String, String)], max_tokens: Option<u32>) -> Result<String, String> {
    let cfg = app.load_llm();
    let url = format!("{}/chat/completions", cfg.base_url.trim_end_matches('/'));
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let messages: Vec<Value> = msgs
        .iter()
        .map(|(role, content)| json!({ "role": role, "content": content }))
        .collect();
    let body = json!({
        "model": cfg.model,
        "messages": messages,
        "stream": false,
        "temperature": cfg.temperature,
        "max_tokens": max_tokens.unwrap_or(cfg.max_tokens),
    });
    let mut req = client.post(&url).json(&body);
    if !cfg.api_key.is_empty() {
        req = req.header("authorization", format!("Bearer {}", cfg.api_key));
    }
    let resp = req.send().map_err(|e| {
        if e.is_timeout() {
            "请求超时（120s）".to_string()
        } else {
            e.to_string()
        }
    })?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    if !status.is_success() {
        let detail: String = text.chars().take(300).collect();
        return Err(format!("HTTP {}{}", status.as_u16(), if detail.is_empty() { String::new() } else { format!(" {}", detail) }));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("返回非 JSON：{}", e))?;
    let content = v
        .pointer("/choices/0/message/content")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if content.trim().is_empty() {
        return Err("LLM 返回空内容".into());
    }
    Ok(content)
}

/// 拼接 system / user 快捷入口。
pub fn ask(app: &App, user: &str, max_tokens: Option<u32>) -> Result<String, String> {
    call(app, &[("user".to_string(), user.to_string())], max_tokens)
}

/// 连通性测试：让模型回一个词。
pub fn test(app: &App) -> Result<Value, (u16, String, String)> {
    let t0 = Instant::now();
    match ask(app, "Reply with the single word: OK", Some(16)) {
        Ok(r) => Ok(json!({
            "ok": true,
            "reply": r.trim().chars().take(60).collect::<String>(),
            "ms": t0.elapsed().as_millis() as u64,
        })),
        Err(e) => Err((502, "LLM_FAIL".to_string(), format!("LLM 调用失败：{}", e))),
    }
}

/// 可选模型列表：仅对本机 Ollama 端点探测 /api/tags。
pub fn models(app: &App) -> Value {
    let cfg = app.load_llm();
    if cfg.base_url.contains("11434") {
        let client = match reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(4))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                return json!({"ok": true, "source": "ollama", "models": [], "current": cfg.model, "error": e.to_string()})
            }
        };
        match client.get("http://127.0.0.1:11434/api/tags").send() {
            Ok(resp) => match resp.json::<Value>() {
                Ok(data) => {
                    let models: Vec<Value> = data
                        .get("models")
                        .and_then(|m| m.as_array())
                        .map(|arr| {
                            arr.iter()
                                .map(|m| {
                                    json!({
                                        "name": m.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                                        "size": m.get("size").and_then(|x| x.as_u64()).unwrap_or(0),
                                        "params": m.pointer("/details/parameter_size").and_then(|x| x.as_str()).unwrap_or(""),
                                        "q": m.pointer("/details/quantization_level").and_then(|x| x.as_str()).unwrap_or(""),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    json!({"ok": true, "source": "ollama", "models": models, "current": cfg.model})
                }
                Err(e) => json!({"ok": true, "source": "ollama", "models": [], "current": cfg.model, "error": format!("Ollama 未响应：{}", e)}),
            },
            Err(e) => json!({"ok": true, "source": "ollama", "models": [], "current": cfg.model, "error": format!("Ollama 未响应：{}", e)}),
        }
    } else {
        json!({
            "ok": true, "source": "generic", "models": [], "current": cfg.model,
            "error": "当前端点非本机 Ollama，请手填模型名（或切换 baseUrl 到 http://127.0.0.1:11434/v1）",
        })
    }
}
