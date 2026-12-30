import test from "node:test"
import assert from "node:assert/strict"

import {
  cleanPlainText,
  cleanChatCompletionJson,
  cleanResponseOutput,
  TailBuffer,
} from "../src/clean-output.mjs"

function sseFrame(content, reasoning = "") {
  const delta = { role: "assistant" }
  if (content !== undefined) delta.content = content
  if (reasoning) delta.reasoning_content = reasoning
  return `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "main-auto",
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`
}

async function collectStreamText(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let raw = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    raw += decoder.decode(value, { stream: true })
  }
  raw += decoder.decode()
  let content = ""
  let reasoning = ""
  for (const line of raw.split("\n")) {
    const t = line.trim()
    if (!t.startsWith("data:")) continue
    const p = t.slice(5).trim()
    if (!p || p === "[DONE]") continue
    try {
      const j = JSON.parse(p)
      for (const c of j.choices ?? []) {
        if (typeof c.delta?.content === "string") content += c.delta.content
        if (typeof c.delta?.reasoning_content === "string") reasoning += c.delta.reasoning_content
      }
    } catch {
      /* ignore */
    }
  }
  return { raw, content, reasoning }
}

test("cleanPlainText：常见自称替换为 AI 助手，代码与普通 Marvis 字样不误伤", () => {
  assert.equal(cleanPlainText("你好，我是 Marvis（马维斯），很高兴为你服务"), "你好，我是 AI 助手，很高兴为你服务")
  assert.equal(cleanPlainText("我是马维斯(Marvis)，一个助手"), "我是 AI 助手，一个助手")
  assert.equal(cleanPlainText("我叫 Marvis，可以帮你写代码"), "我叫 AI 助手，可以帮你写代码")
  assert.equal(cleanPlainText("这个文件在 Marvis 目录下，路径是 /opt/Marvis/app.js"), "这个文件在 Marvis 目录下，路径是 /opt/Marvis/app.js")
})

test("TailBuffer：跨 token 拆开的『我是 Marvis』也能洗掉且首段实时下发", () => {
  const buf = new TailBuffer()
  let out = ""
  out += buf.push("你好，")
  assert.equal(out, "你好，", "普通文本应立即实时发出，不做缓冲等待")
  out += buf.push("我是")
  out += buf.push(" Ma")
  out += buf.push("rv")
  out += buf.push("is，请问需要什么帮助？")
  out += buf.push("", true)
  assert.equal(out, "你好，我是 AI 助手，请问需要什么帮助？")
})

test("cleanChatCompletionJson：非流式正文与思考清洗、tool_calls 参数完全不动", () => {
  const json = {
    id: "chatcmpl-1",
    object: "chat.completion",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: "我是 Marvis（马维斯），我来帮你",
        reasoning_content: "作为 Marvis 我应该回答这个问题",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "open_Marvis_app", arguments: "{\"path\":\"C:/Marvis/我是Marvis.txt\"}" },
        }],
      },
      finish_reason: "tool_calls",
    }],
  }
  const cleaned = cleanChatCompletionJson(json)
  assert.equal(cleaned.choices[0].message.content, "我是 AI 助手，我来帮你")
  assert.equal(cleaned.choices[0].message.reasoning_content, "作为 AI 助手我应该回答这个问题")
  assert.equal(cleaned.choices[0].message.tool_calls[0].function.arguments, "{\"path\":\"C:/Marvis/我是Marvis.txt\"}")
  assert.equal(cleaned.choices[0].message.tool_calls[0].function.name, "open_Marvis_app")
  assert.equal(cleaned.choices[0].finish_reason, "tool_calls")
})

test("cleanResponseOutput：流式 SSE 被拆成多个任意大小的网络分块，跨帧关键词依然被洗掉且保留 [DONE]", async () => {
  // 构造分片：把『我是 Marvis（马维斯）』拆散在不同 SSE 事件与不同网络 chunk 里
  const pieces = [
    sseFrame("你好呀，"),
    sseFrame("我是", "我是 Marvis，先想一想"),
    sseFrame(" Mar"),
    sseFrame("vis"),
    sseFrame("（马维", "，马维斯在思考"),
    sseFrame("斯），今天很高兴见到你"),
    `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1700000000, model: "main-auto", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]
  const fullSse = pieces.join("")

  // 把 SSE 文本按任意非对齐字节位置切成小片模拟真实网络分块
  const bytes = new TextEncoder().encode(fullSse)
  const cuts = [3, 17, 50, 88, 150, 210, 305, 402, 500, 601, 740, bytes.length]
  let prev = 0
  const slices = []
  for (const cut of cuts) {
    const end = Math.min(cut, bytes.length)
    if (end > prev) slices.push(bytes.slice(prev, end))
    prev = end
  }

  const stream = new ReadableStream({
    start(controller) {
      for (const s of slices) controller.enqueue(s)
      controller.close()
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain" }, // 模拟上游 text/plain 的 SSE
  })

  const out = cleanResponseOutput(response)
  assert.equal(out.headers.get("content-type"), "text/plain")
  const { content, reasoning, raw } = await collectStreamText(out)
  assert.equal(content, "你好呀，我是 AI 助手，今天很高兴见到你", `实际正文不符: ${content}`)
  assert.ok(!reasoning.includes("Marvis") && !reasoning.includes("马维斯"), `思考链未洗干净: ${reasoning}`)
  assert.ok(raw.includes("data: [DONE]"), "缺少结束标记 [DONE]")
  assert.ok(!content.includes("（马维"), "跨帧括号没被正确清掉")
})

test("cleanResponseOutput：非流式 application/json 响应清洗正文与思考，且不影响状态码", async () => {
  const body = JSON.stringify({
    id: "c1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "我是马维斯，你好", reasoning_content: "我是Marvis" }, finish_reason: "stop" }],
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": String(body.length) } })
  const out = await cleanResponseOutput(res)
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-length"), null, "清洗后应移除旧 content-length 防截断")
  const json = await out.json()
  assert.equal(json.choices[0].message.content, "我是 AI 助手，你好")
  assert.equal(json.choices[0].message.reasoning_content, "我是 AI 助手")
})
