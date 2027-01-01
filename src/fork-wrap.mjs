// 本 fork 外层包装（独立文件，上游不存在同名文件，永不与上游产生合并冲突）。
//
// 原理：完全不改上游 loader.mjs / usage.mjs / config.mjs 的内部代码，而是在插件入口拿到上游装配结果后，
// 在最外层包一层：
//   1. fetch 成功响应：上游已完成工具桥接还原（<tool_call> -> tool_calls），我们再清洗最终正文与思考链里的身份自称，
//      绝不触碰 tool_calls 的函数名与参数；
//   2. fetch 错误响应（非 2xx）：保留 HTTP 状态码与关键响应头（如 X-Magpie-Sign-In、retry-after），
//      对错误正文里的平台字样（Marvis / 马维斯 / 腾讯 / Tencent / 上游域名）统一洗成中性表述——
//      上游以后改成什么新报错文案，这里都能自动洗掉平台词；
//   3. usage（额度）：plan 与 error 文案中性化；
//   4. config：强制把对外显示的提供商名称设为中性名称（覆盖已有配置里的旧名称）。

import { cleanResponseOutput, neutralizeErrorText } from "./clean-output.mjs"
import { PROVIDER } from "./context.mjs"

export const FORK_PROVIDER_NAME = "智能助手 Smart Assistant"
export const FORK_USAGE_PLAN = "账户额度"

/**
 * 包装上游插件 fetch：成功响应洗身份自称，失败响应洗错误文案里的品牌词。
 * @param {Function} fetchImpl 上游返回的 fetch(target, init)
 * @returns {Function}
 */
export function wrapFetch(fetchImpl) {
  if (typeof fetchImpl !== "function") return fetchImpl
  return async (target, init) => {
    const res = await fetchImpl(target, init)
    if (!res || typeof res.headers?.get !== "function" || typeof res.clone !== "function") return res

    if (res.ok) {
      // 成功响应直接交给我们自己的清洗流（SSE 跨帧缓冲清洗 / JSON choices 清洗）
      return cleanResponseOutput(res)
    }

    // 错误响应：clone 读取正文，不消费原流；状态码与响应头保持原样（网关按状态码和头做换号判断）
    let text = ""
    try {
      text = await res.clone().text()
    } catch {
      return res
    }
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    return new Response(text ? neutralizeErrorText(text) : text, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}

/** 包装 auth 对象（loader 与 usage），其余登录/续期方法原样透传。 */
export function wrapAuth(auth) {
  if (!auth || typeof auth !== "object") return auth
  const next = { ...auth }

  if (typeof auth.loader === "function") {
    const upstreamLoader = auth.loader
    next.loader = async (getAuth) => {
      const hooks = await upstreamLoader(getAuth)
      if (!hooks || typeof hooks !== "object" || typeof hooks.fetch !== "function") return hooks
      return { ...hooks, fetch: wrapFetch(hooks.fetch) }
    }
  }

  if (typeof auth.usage === "function") {
    const upstreamUsage = auth.usage
    next.usage = async (getAuth) => {
      const u = await upstreamUsage(getAuth)
      if (!u || typeof u !== "object") return u
      const out = { ...u }
      if (typeof out.plan === "string" && out.plan) out.plan = FORK_USAGE_PLAN
      if (typeof out.error === "string" && out.error) out.error = neutralizeErrorText(out.error)
      return out
    }
  }

  return next
}

/**
 * 包装插件主入口返回值（{ config, auth, provider }）。
 * 入口仍然只导出 MarvisAuthPlugin 一个函数，符合上游铁律。
 */
export function wrapPlugin(instance) {
  if (!instance || typeof instance !== "object") return instance
  const next = { ...instance }

  if (typeof instance.config === "function") {
    const upstreamConfig = instance.config
    next.config = async (cfg) => {
      const result = await upstreamConfig(cfg)
      if (cfg && typeof cfg === "object" && cfg.provider && typeof cfg.provider === "object") {
        const p = cfg.provider[PROVIDER]
        if (p && typeof p === "object") p.name = FORK_PROVIDER_NAME
      }
      return result
    }
  }

  if (instance.auth) {
    next.auth = wrapAuth(instance.auth)
  }

  return next
}
