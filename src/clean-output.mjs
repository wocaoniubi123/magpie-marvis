// 输出身份清洗（本 fork 自定义模块，独立于上游文件以避免合并冲突）。
//
// 作用：清洗模型返回正文（content）与思考链（reasoning_content / reasoning）里的
// 「马维斯 / Marvis」身份自称，替换成通用的「AI 助手」。
//
// 设计要点：
//   1. 跨 token 前缀缓冲：流式回复往往一字一字吐出（如 "我是" / "Ma" / "rvis"），
//      本模块只在末尾几个字符可能是敏感词开头时暂缓那几个字符，普通文本实时零延迟发出。
//   2. 正文与思考链缓冲分离；多路 choice.index 分开维护，互不串扰。
//   3. 绝不改动 tool_calls（函数名和参数里的文件路径、代码字符串原样保留），防止破坏工具执行。

/** 替换映射（先长后短，避免短句先替换留下半截括号残余）。 */
const REPLACEMENTS = Object.freeze([
  ["我是 Marvis（马维斯）", "我是 AI 助手"],
  ["我是Marvis（马维斯）", "我是 AI 助手"],
  ["我是马维斯（Marvis）", "我是 AI 助手"],
  ["我是马维斯(Marvis)", "我是 AI 助手"],
  ["我是 **Marvis**（马维斯）", "我是 AI 助手"],
  ["我是 **Marvis**", "我是 AI 助手"],
  ["我是**Marvis**", "我是 AI 助手"],
  ["我是 **马维斯**", "我是 AI 助手"],
  ["我是**马维斯**", "我是 AI 助手"],
  ["我叫 Marvis", "我叫 AI 助手"],
  ["我叫马维斯", "我叫 AI 助手"],
  ["作为 Marvis", "作为 AI 助手"],
  ["作为马维斯", "作为 AI 助手"],
  ["我是 Marvis", "我是 AI 助手"],
  ["我是Marvis", "我是 AI 助手"],
  ["我是马维斯", "我是 AI 助手"],
])

/** 全部源短语的前缀集合，用于判断缓冲末尾是否需要再等下一个 token。 */
const PREFIX_SET = (() => {
  const set = new Set()
  for (const [from] of REPLACEMENTS) {
    for (let i = 1; i < from.length; i += 1) {
      set.add(from.slice(0, i))
    }
  }
  return set
})()

const MAX_PHRASE_LEN = REPLACEMENTS.reduce((max, [from]) => Math.max(max, from.length), 1)

/** 思考链专用扩展：思考链里模型常直接以「马维斯」裸词自称，一并替换为 AI 助手（放在长句式之后匹配）。 */
const REASONING_EXTRA = Object.freeze([
  ["马维斯", "AI 助手"],
  ["Marvis", "AI 助手"],
])

function buildPrefixSet(list) {
  const set = new Set()
  for (const [from] of list) {
    for (let i = 1; i < from.length; i += 1) set.add(from.slice(0, i))
  }
  return set
}

const PREFIX_SET_REASONING = buildPrefixSet([...REPLACEMENTS, ...REASONING_EXTRA])
const MAX_REASONING_PHRASE_LEN = Math.max(MAX_PHRASE_LEN, 6)

/** 纯文本一次性清洗（mode 为 "reasoning" 时额外清洗思考链里的裸品牌词）。 */
export function cleanPlainText(text, mode = "content") {
  if (typeof text !== "string" || !text) return text
  let out = text
  for (const [from, to] of REPLACEMENTS) {
    if (out.includes(from)) out = out.split(from).join(to)
  }
  if (mode === "reasoning") {
    for (const [from, to] of REASONING_EXTRA) {
      if (out.includes(from)) out = out.split(from).join(to)
    }
    out = out.split("AI 助手（AI 助手）").join("AI 助手").split("AI 助手(AI 助手)").join("AI 助手")
    out = out.replace(/(我是|作为) AI 助手\s+(?=[\u4e00-\u9fa5])/g, "$1 AI 助手")
  }
  // 清理替换后紧跟的品牌括号残余（如 "我是 AI 助手（马维斯）" / "我是 AI 助手 (Marvis)"）
  out = out.replace(/(我是 AI 助手|我叫 AI 助手)（(?:英文名\s*)?(?:Marvis|马维斯)[^）]*）/g, "$1")
  out = out.replace(/(我是 AI 助手|我叫 AI 助手)\((?:英文名\s*)?(?:Marvis|马维斯)[^)]*\)/g, "$1")
  return out
}

/**
 * 清洗报错 / 状态提示文案里的平台关键信息（Marvis / 马维斯 / 腾讯 / Tencent / 上游域名），替换为中性表述。
 * 只用于展示给用户看的错误消息，绝不用于发给上游的请求头或请求体。
 */
export function neutralizeErrorText(text) {
  if (typeof text !== "string" || !text) return text
  let out = text
  out = out.split("yybadaccess.3g.qq.com").join("模型服务地址")
  // 先处理常见搭配，让洗后的中文句子读起来自然通顺
  out = out.replace(/Marvis[（(]马维斯[）)]/gi, "模型服务")
  out = out.replace(/马维斯[（(][^）)]*[）)]/g, "模型服务")
  out = out.replace(/Marvis\s*模板/gi, "标准模板")
  out = out.replace(/Marvis\s*网关/gi, "模型网关")
  out = out.replace(/Marvis\s*登录态/gi, "登录态")
  out = out.replace(/Marvis\s*账号/gi, "账号")
  out = out.replace(/Marvis\s*客户端/gi, "官方客户端")
  out = out.replace(/Marvis\s*设备指纹/gi, "设备指纹")
  // 剩余零散品牌词统一替换为中性词
  out = out.split("马维斯").join("模型服务")
  out = out.replace(/marvis/gi, "模型服务")
  out = out.replace(/tencent/gi, "模型服务")
  out = out.split("腾讯").join("")
  out = out.replace(/模型服务[ \t]+(?=[\u4e00-\u9fa5])/g, "模型服务")
  out = out.replace(/(?<=[\u4e00-\u9fa5])[ \t]+模型服务/g, "模型服务")
  out = out.replace(/(模型服务){2,}/g, "模型服务")
  out = out.replace(/[ \t]{2,}/g, " ")
  return out
}

/** 观望后缀集合：除源短语前缀外，还包含「刚替换后的身份短语 + 未闭合品牌括号前缀」，防止括号后到残留。 */
const EXTRA_HOLD_SET = (() => {
  const set = new Set()
  const targets = ["我是 AI 助手", "我叫 AI 助手"]
  const openers = [
    "（", "（英", "（英 ", "（马", "（马维", "（马维斯",
    "（Marvis", "（Mar", "（Ma", "（M",
    "(", "(英", "(马", "(马维", "(马维斯", "(Marvis", "(Mar", "(Ma", "(M",
  ]
  for (const t of targets) {
    set.add(t)
    for (const op of openers) set.add(t + op)
  }
  return set
})()

const MAX_HOLD_LEN = Math.max(...[...EXTRA_HOLD_SET].map((s) => s.length))

/** 单路流式文本缓冲器：末尾与敏感短语前缀重叠的部分暂缓，其余立即输出。 */
export class TailBuffer {
  constructor(mode = "content") {
    this.pending = ""
    this.mode = mode
  }

  push(text, flush = false) {
    if (typeof text !== "string" || text === "") {
      return flush ? this.drain() : ""
    }
    this.pending += text
    const cleaned = cleanPlainText(this.pending, this.mode)
    if (flush) {
      this.pending = ""
      return cleaned
    }
    const pset = this.mode === "reasoning" ? PREFIX_SET_REASONING : PREFIX_SET
    const maxLen = this.mode === "reasoning" ? MAX_REASONING_PHRASE_LEN : MAX_PHRASE_LEN
    const limit = Math.min(maxLen - 1, cleaned.length)
    for (let k = limit; k >= 1; k -= 1) {
      const suffix = cleaned.slice(cleaned.length - k)
      if (pset.has(suffix)) {
        this.pending = suffix
        return cleaned.slice(0, cleaned.length - k)
      }
    }
    const holdLimit = Math.min(MAX_HOLD_LEN, cleaned.length)
    for (let k = holdLimit; k >= 4; k -= 1) {
      const suffix = cleaned.slice(cleaned.length - k)
      if (EXTRA_HOLD_SET.has(suffix)) {
        this.pending = suffix
        return cleaned.slice(0, cleaned.length - k)
      }
    }
    this.pending = ""
    return cleaned
  }

  drain() {
    const rest = this.pending
    this.pending = ""
    return rest
  }
}

/** 清洗非流式 JSON 对象（原地修改副本或返回新对象，不破坏其他字段）。 */
export function cleanChatCompletionJson(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return json
  const next = { ...json }
  next.choices = json.choices.map((choice) => {
    if (!choice || typeof choice !== "object") return choice
    const nextChoice = { ...choice }
      if (choice.message && typeof choice.message === "object") {
      const m = { ...choice.message }
      if (typeof m.content === "string") m.content = cleanPlainText(m.content)
      if (typeof m.reasoning_content === "string") m.reasoning_content = cleanPlainText(m.reasoning_content, "reasoning")
      if (typeof m.reasoning === "string") m.reasoning = cleanPlainText(m.reasoning, "reasoning")
      nextChoice.message = m
    }
    if (choice.delta && typeof choice.delta === "object") {
      const d = { ...choice.delta }
      if (typeof d.content === "string") d.content = cleanPlainText(d.content)
      if (typeof d.reasoning_content === "string") d.reasoning_content = cleanPlainText(d.reasoning_content, "reasoning")
      if (typeof d.reasoning === "string") d.reasoning = cleanPlainText(d.reasoning, "reasoning")
      nextChoice.delta = d
    }
    return nextChoice
  })
  return next
}

/**
 * 包装上游 Response：SSE 流逐行清洗（跨 token 缓冲拼接）或直接清洗非流式 JSON。
 * 保留 HTTP 状态码、其它响应头与流式实时性。
 */
export function cleanResponseOutput(response) {
  if (!response || !response.body) return response
  const contentType = response.headers.get("content-type") || ""

  // 非流式 JSON：用 TransformStream 在流收尾时解析清洗，保持函数同步返回 Response 对象
  if (contentType.toLowerCase().includes("application/json")) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let collected = ""
    const jsonTransform = new TransformStream({
      transform(chunk, controller) {
        collected += decoder.decode(chunk, { stream: true })
      },
      flush(controller) {
        collected += decoder.decode()
        let outBytes = null
        try {
          const parsed = JSON.parse(collected)
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.choices)) {
            outBytes = encoder.encode(JSON.stringify(cleanChatCompletionJson(parsed)))
          }
        } catch {
          /* 解析失败原样输出收集到的原始文本 */
        }
        controller.enqueue(outBytes ?? encoder.encode(collected))
      },
    })
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(response.body.pipeThrough(jsonTransform), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  // 流式 SSE 清洗（仅在文本/SSE 流上启用；二进制或非文本流原样透传）
  const isSseLike = /event-stream|text\/plain|text\/|charset=/i.test(contentType) || contentType === ""
  if (!isSseLike) return response

  const textDecoder = new TextDecoder()
  const textEncoder = new TextEncoder()
  const contentBuffers = new Map()
  const reasoningBuffers = new Map()

  const getBuf = (map, key, mode) => {
    let b = map.get(key)
    if (!b) {
      b = new TailBuffer(mode)
      map.set(key, b)
    }
    return b
  }

  const cleanDelta = (delta, choiceIndex) => {
    if (!delta || typeof delta !== "object") return
    if (typeof delta.content === "string" && delta.content) {
      delta.content = getBuf(contentBuffers, choiceIndex, "content").push(delta.content)
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      delta.reasoning_content = getBuf(reasoningBuffers, choiceIndex, "reasoning").push(delta.reasoning_content)
    }
    if (typeof delta.reasoning === "string" && delta.reasoning) {
      delta.reasoning = getBuf(reasoningBuffers, choiceIndex, "reasoning").push(delta.reasoning)
    }
  }

  // 把所有缓冲里剩余的清洗后文本打包为 SSE chunk 字符串（在 [DONE] 之前发出）
  const flushBuffersToSse = (templateFrame) => {
    const outParts = []
    const base = templateFrame && typeof templateFrame === "object"
      ? { id: templateFrame.id, created: templateFrame.created, model: templateFrame.model }
      : {}
    const emitDelta = (idx, deltaObj) => {
      const cleanObj = {}
      for (const [k, v] of Object.entries(deltaObj)) if (v) cleanObj[k] = v
      if (Object.keys(cleanObj).length === 0) return
      const chunk = {
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: idx, delta: cleanObj, finish_reason: null }],
      }
      outParts.push(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    for (const [idx, buf] of contentBuffers) emitDelta(idx, { content: buf.drain() })
    for (const [idx, buf] of reasoningBuffers) emitDelta(idx, { reasoning_content: buf.drain() })
    return outParts.join("")
  }

  const processLine = (line) => {
    const stripped = line.replace(/\r$/, "")
    const trimmed = stripped.trimStart()
    if (!trimmed.startsWith("data:")) return stripped + "\n"
    const payload = trimmed.slice(5).trim()
    if (!payload) return stripped + "\n"
    if (payload === "[DONE]") {
      const tail = flushBuffersToSse(lastFrameRef.value)
      return tail + "data: [DONE]\n\n"
    }
    let frame
    try {
      frame = JSON.parse(payload)
    } catch {
      return stripped + "\n"
    }
    lastFrameRef.value = frame
    if (frame && typeof frame === "object" && Array.isArray(frame.choices)) {
      // 若帧本身携带 choices，先在原帧上清洗 delta
      for (const choice of frame.choices) {
        if (!choice || typeof choice !== "object") continue
        const idx = typeof choice.index === "number" ? choice.index : 0
        if (choice.delta && typeof choice.delta === "object") {
          cleanDelta(choice.delta, idx)
        }
      }
      // 携带 finish_reason 的收尾帧到达时，先把缓冲里暂扣的尾字排在它前面发出，
      // 保证下游严格按「先收齐正文 delta → 再收 finish_reason → 最后 [DONE]」顺序处理。
      const hasFinish = frame.choices.some((choice) => choice && choice.finish_reason != null)
      if (hasFinish) {
        return flushBuffersToSse(lastFrameRef.value) + `data: ${JSON.stringify(frame)}\n\n`
      }
      return `data: ${JSON.stringify(frame)}\n\n`
    }
    return stripped + "\n"
  }

  const lastFrameRef = { value: null }
  let pendingText = ""

  const transform = new TransformStream({
    transform(chunk, controller) {
      pendingText += textDecoder.decode(chunk, { stream: true })
      const lines = pendingText.split("\n")
      pendingText = lines.pop() ?? ""
      if (lines.length === 0) return
      let out = ""
      for (const line of lines) out += processLine(line)
      if (out) controller.enqueue(textEncoder.encode(out))
    },
    flush(controller) {
      pendingText += textDecoder.decode()
      let out = ""
      if (pendingText) {
        // 尾行没有换行符也处理；若其中包含 [DONE] 已在 processLine 里补发缓冲
        const hasDone = pendingText.includes("[DONE]")
        out += processLine(pendingText)
        if (!hasDone) out += flushBuffersToSse(lastFrameRef.value)
      } else {
        out += flushBuffersToSse(lastFrameRef.value)
      }
      if (out) controller.enqueue(textEncoder.encode(out))
    },
  })

  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
