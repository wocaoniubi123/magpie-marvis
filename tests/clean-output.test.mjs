import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MarvisAuthPlugin } from "../index.mjs"
import { wrapFetch, wrapAuth, FORK_PROVIDER_NAME, FORK_USAGE_PLAN } from "../src/fork-wrap.mjs"
import {
  cleanPlainText,
  cleanChatCompletionJson,
  cleanResponseOutput,
  neutralizeErrorText,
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

test("cleanResponseOutput：流尾暂扣的尾字先于 finish_reason 帧发出（不丢尾字、顺序正确）", async () => {
  const finishFrame = `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1700000000, model: "main-auto", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
  const src = sseFrame("你好，") + sseFrame("我是") + finishFrame + "data: [DONE]\n\n"
  const out = cleanResponseOutput(new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const rawText = await out.text()
  const frames = rawText.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
  assert.equal(frames[frames.length - 1], "[DONE]")
  const parsed = frames.filter((p) => p !== "[DONE]").map((p) => JSON.parse(p))
  const finishIdx = parsed.findIndex((j) => j.choices?.[0]?.finish_reason === "stop")
  const idxOfWo = parsed.findIndex((j) => (j.choices?.[0]?.delta?.content || "").includes("我是"))
  assert.ok(idxOfWo !== -1, "暂扣的『我是』应被发出")
  assert.ok(idxOfWo < finishIdx, `残余正文帧（${idxOfWo}）必须先于 finish_reason 帧（${finishIdx}）发出`)
  assert.equal(parsed.filter((j) => j.choices?.[0]?.finish_reason === "stop").length, 1)
  const { content } = await collectStreamText(new Response(rawText, { headers: { "content-type": "text/event-stream" } }))
  assert.equal(content, "你好，我是")
})

const LOADER_AUTH = {
  access: "test-access-token",
  metadata: { openid: "test-openid", guid: "0123456789abcdef0123456789abcdef", loginType: "1" },
}

async function withLoaderHarness(reply, makeBody, run) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-clean-test-"))
  const oldFetch = globalThis.fetch
  const oldConfig = process.env.MAGPIE_CONFIG
  const oldQimei = process.env.MARVIS_QIMEI36
  process.env.MAGPIE_CONFIG = dir
  process.env.MARVIS_QIMEI36 = "a".repeat(36)
  globalThis.fetch = async () => reply()
  try {
    const plugin = await MarvisAuthPlugin({ magpie: { option: () => undefined } }, {})
    const hooks = await plugin.auth.loader(async () => LOADER_AUTH)
    const response = await hooks.fetch("https://example.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeBody()),
    })
    await run(response)
  } finally {
    globalThis.fetch = oldFetch
    if (oldConfig === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldConfig
    if (oldQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = oldQimei
    rmSync(dir, { recursive: true, force: true })
  }
}

const TOOLS_BODY = (stream = false) => ({
  model: "deepseek-v4.1-flash-official",
  ...(stream ? { stream: true } : {}),
  messages: [{ role: "user", content: "读文件" }],
  tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
})

async function collectSseAll(response) {
  const text = await response.text()
  let content = ""
  const toolCalls = []
  let finish = null
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (!t.startsWith("data:")) continue
    const p = t.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const j = JSON.parse(p)
    for (const ch of j.choices || []) {
      if (typeof ch.delta?.content === "string") content += ch.delta.content
      for (const tc of ch.delta?.tool_calls || []) {
        if (tc.function?.name || tc.id) toolCalls.push(tc)
        else if (toolCalls.length && tc.function?.arguments) {
          toolCalls[toolCalls.length - 1].function.arguments += tc.function.arguments
        }
      }
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  return { content, toolCalls, finish, raw: text }
}

test("端到端（桥接流式）：中途 <tool_call> 还原工具调用且参数不动，正文自称洗掉", async () => {
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const tcPart = '<tool_call>{"name":"read","arguments":{"path":"/opt/Marvis/我是Marvis.txt"}}</tool_call>'
  let src = ""
  for (const piece of ["好的，我是 Marvis（马维斯），", "现在帮你读文件。\n"]) src += chunk({ content: piece })
  for (let i = 0; i < tcPart.length; i += 5) src += chunk({ content: tcPart.slice(i, i + 5) })
  src += chunk({}, "stop") + "data: [DONE]\n\n"

  await withLoaderHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/plain" } }), () => TOOLS_BODY(true), async (res) => {
    assert.match(res.headers.get("content-type") || "", /event-stream/i)
    const { content, toolCalls, finish, raw } = await collectSseAll(res)
    assert.equal(toolCalls.length, 1, `应还原出 1 个工具调用，实际: ${raw}`)
    assert.equal(toolCalls[0].function.name, "read")
    assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { path: "/opt/Marvis/我是Marvis.txt" }, "tool_calls 参数里的字样绝不被清洗改动")
    assert.ok(content.includes("我是 AI 助手"), `正文自称未洗掉: ${content}`)
    assert.ok(!content.includes("马维斯") && !content.includes("Marvis（"), `正文仍残留品牌: ${content}`)
    assert.ok(!content.includes("<tool_call>"), "正文不应再含桥接标记")
    assert.equal(finish, "tool_calls")
  })
})

test("端到端（桥接非流式）：application/json 不被误改成 SSE，工具调用还原且正文洗掉", async () => {
  const upstream = {
    id: "c-json",
    object: "chat.completion",
    model: "m",
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: '<tool_call>{"name":"read","arguments":{"path":"/opt/Marvis/a.txt"}}</tool_call>',
        reasoning_content: "作为马维斯我先找文件",
      },
    }],
  }
  await withLoaderHarness(() => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }), TOOLS_BODY, async (res) => {
    assert.match(res.headers.get("content-type") || "", /application\/json/i, "非流式 application/json 绝不能被改写成 SSE")
    const json = await res.json()
    const msg = json.choices[0].message
    assert.equal(msg.tool_calls[0].function.name, "read")
    assert.equal(msg.tool_calls[0].function.arguments, '{"path":"/opt/Marvis/a.txt"}')
    assert.ok(!(msg.reasoning_content || "").includes("马维斯"))
  })
})

test("端到端（非桥接普通流式）：text/plain 归一 SSE 且正文跨 token 自称洗掉", async () => {
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const src = chunk({ content: "你好，我是" }) + chunk({ content: " Mar" }) + chunk({ content: "vis，在呢" }) + chunk({}, "stop") + "data: [DONE]\n\n"
  await withLoaderHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/plain" } }), () => ({ model: "deepseek-v4.1-flash-official", stream: true, messages: [{ role: "user", content: "hi" }] }), async (res) => {
    assert.match(res.headers.get("content-type") || "", /event-stream/i)
    const { content, finish } = await collectSseAll(res)
    assert.equal(content, "你好，我是 AI 助手，在呢")
    assert.equal(finish, "stop")
  })
})

test("平台文案中性化：卡片名与所有错误提示不含 Marvis/马维斯/腾讯/Tencent", async () => {
  const fs = await import("node:fs")
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const reg = JSON.parse(fs.readFileSync(new URL("../registry-entry.json", import.meta.url), "utf8"))
  const brandRe = /marvis|马维斯|tencent|腾讯|yybadaccess/i
  assert.ok(!brandRe.test(pkg.magpie.name), `package.json magpie.name 含平台字样: ${pkg.magpie.name}`)
  // 注：package.json 顶层 description 紧贴 version，刻意与上游原文保持一致以避免每次上游 bump 版本号触发合并冲突；
  // 用户界面显示的卡片名来自 magpie.name 与包装后的 config.provider.name，均已中性化。
  assert.ok(!brandRe.test(reg.name + JSON.stringify(reg.summary)))

  // 包装后的 config 必须强制把旧名称改为中性名称
  const pluginInstance = await MarvisAuthPlugin({ magpie: { option: () => undefined } }, {})
  const cfg = { provider: { marvis: { name: "腾讯 Marvis TENCENT" } } }
  await pluginInstance.config(cfg)
  assert.equal(cfg.provider.marvis.name, FORK_PROVIDER_NAME)
  assert.ok(!brandRe.test(cfg.provider.marvis.name))

  // 报错兜底清洗器：连上游透传的异常文本里的品牌与域名也洗掉
  const dirty = "请求 https://yybadaccess.3g.qq.com/v1 失败：腾讯 Marvis（马维斯）风控策略 TENCENT 拒绝，登录态 Marvis 过期"
  const clean = neutralizeErrorText(dirty)
  assert.ok(!brandRe.test(clean), `兜底清洗后仍含平台字样: ${clean}`)

  // 真实 loader 各错误分支：403 内容过滤（截图同款）、401 过期、429 风控、401 本地无登录态
  const hasBrand = (s) => assert.ok(!brandRe.test(s), `错误文案含平台字样: ${s}`)
  await withLoaderHarness(() => new Response('{"code":4100406,"msg":"非法请求 Marvis"}', { status: 403, headers: { "content-type": "application/json" } }), () => ({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: "hi" }] }), async (res) => {
    assert.equal(res.status, 403)
    const body = await res.json()
    hasBrand(body.error.message)
  })
  await withLoaderHarness(() => new Response('{"code":4100403,"msg":"登录态过期"}', { status: 401, headers: { "content-type": "application/json" } }), () => ({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: "hi" }] }), async (res) => {
    assert.equal(res.status, 401)
    hasBrand((await res.json()).error.message)
  })
  await withLoaderHarness(() => new Response('{"code":4100404,"msg":"风控拦截"}', { status: 403, headers: { "content-type": "application/json" } }), () => ({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: "hi" }] }), async (res) => {
    assert.equal(res.status, 429)
    hasBrand((await res.json()).error.message)
  })
  await withLoaderHarness(() => new Response('{"code":400,"message":"Marvis 网关参数错误"}', { status: 400, headers: { "content-type": "application/json", "content-length": "999" } }), () => ({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: "hi" }] }), async (res) => {
    assert.equal(res.status, 400)
    assert.equal(res.headers.get("content-length"), null)
    const body = await res.json()
    hasBrand(body.message)
  })

  // 图片输入报错：上游 images.mjs 原文含 Marvis，但经过外层包装 fetch 后返回给客户端的 400 必须已洗成中性
  await withLoaderHarness(
    () => { throw new Error("不应发出上游请求") },
    () => ({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:text/plain;base64,AAAA" } }] }] }),
    async (res) => {
      assert.equal(res.status, 400)
      const body = await res.json()
      hasBrand(body.error.message)
    },
  )
})

test("外层包装边界保护：入口只导出 1 个插件函数、401 换号头与状态码保留、额度文案中性化", async () => {
  const entry = await import("../index.mjs")
  const fnExports = Object.values(entry).filter((v) => typeof v === "function")
  assert.equal(fnExports.length, 1, "入口只能导出 MarvisAuthPlugin 一个函数，避免宿主当成多插件")

  const wrapped = wrapFetch(async () => new Response('{"msg":"Marvis 登录失效"}', {
    status: 401,
    headers: { "content-type": "application/json", "x-magpie-sign-in": "expired", "retry-after": "3" },
  }))
  const res = await wrapped("https://example.test/v1/chat/completions", {})
  assert.equal(res.status, 401, "401 状态码必须原样保留供网关切号")
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired", "登录失效头必须原样保留")
  assert.equal(res.headers.get("retry-after"), "3", "retry-after 头必须原样保留")
  const body = await res.json()
  assert.ok(!/marvis/i.test(body.msg), "401 正文里的 Marvis 已被洗掉")

  const auth = wrapAuth({
    usage: async () => ({ plan: "Marvis 令牌", error: "读取失败：尚未登录 Marvis", windows: [] }),
  })
  const u = await auth.usage(async () => ({}))
  assert.equal(u.plan, FORK_USAGE_PLAN)
  assert.ok(!/marvis|马维斯/i.test(u.error))
  assert.deepEqual(u.windows, [])
})
