#!/usr/bin/env node
// 本 fork 自动定制注入脚本（每次合并上游后自动执行，可重复运行、幂等）。
//
// 职责：确保合并后的代码 100% 带有「外层清洗包装 + 中性卡片名」，且注入失败时直接报错退出（非 0），
// 配合 CI 的测试与退出闸门，做到「宁可不推送，绝不推送丢失清洗的版本」。
//
// 做法：
//   1. index.mjs 以「上游原版 index.mjs」（git show upstream/main:index.mjs）为底稿生成，
//      把上游主插件函数改名为内部函数，再由外层 wrapPlugin 包装导出为唯一函数 MarvisAuthPlugin。
//      因此即便 index.mjs 发生过任何合并冲突，跑一遍本脚本就自动还原成「最新上游入口 + 外层清洗」。
//   2. package.json 只定点替换 magpie 块内的 name（绝不动 version、description、icon 与任何换行格式），
//      避免上游每次 bump version 产生冲突。

import { execFileSync } from "node:child_process"
import fs from "node:fs"

const FORK_PROVIDER_NAME = "智能助手 Smart Assistant"
const FORK_REGISTRY_EN = "Connect models through your QQ / WeChat sign-in — no API key to paste."
const FORK_REGISTRY_ZH = "通过 QQ / 微信登录态接入模型，不用粘贴 key，自带输出文案清洗。"

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function replaceJsonStringFieldInBlock(text, blockKey, field, value) {
  const idx = text.indexOf(`"${blockKey}"`)
  if (idx < 0) throw new Error(`找不到字段块 "${blockKey}"`)
  const before = text.slice(0, idx)
  const after = text.slice(idx)
  const re = new RegExp(`"${field}"\\s*:\\s*"[^"]*"`)
  if (!re.test(after)) {
    throw new Error(`块 "${blockKey}" 内找不到字段 "${field}"`)
  }
  return before + after.replace(re, `"${field}": ${JSON.stringify(value)}`)
}

function main() {
  // 1. 校验 upstream/main 引用存在
  try {
    git("rev-parse", "--verify", "upstream/main")
  } catch {
    throw new Error("找不到 upstream/main 引用，请先 git fetch upstream main")
  }

  // 2. 生成包装后的 index.mjs（底稿固定取上游原版 index.mjs）
  let upstreamIndex = git("show", "upstream/main:index.mjs").replace(/\r\n/g, "\n")
  const exportMarker = "export const MarvisAuthPlugin ="
  const firstIdx = upstreamIndex.indexOf(exportMarker)
  if (firstIdx < 0 || upstreamIndex.indexOf(exportMarker, firstIdx + 1) >= 0) {
    throw new Error("上游 index.mjs 的 MarvisAuthPlugin 导出结构与预期不符（缺失或不唯一），停止注入以防丢清洗")
  }
  let generatedIndex = upstreamIndex.replace(
    "export const MarvisAuthPlugin =",
    "const __upstreamPluginImpl =",
  )
  generatedIndex =
    `import { wrapPlugin } from "./src/fork-wrap.mjs"\n` +
    generatedIndex.trimEnd() +
    `\n\n// __FORK_WRAP__ 以下由 scripts/apply-fork.mjs 自动生成（外层清洗与中性文案包装入口，请勿手改）\n` +
    `export const MarvisAuthPlugin = async (input, options) => wrapPlugin(await __upstreamPluginImpl(input, options))\n`

  if (generatedIndex.includes("<<<<<<<") || generatedIndex.includes(">>>>>>>")) {
    throw new Error("生成的 index.mjs 仍含冲突标记")
  }
  fs.writeFileSync("index.mjs", generatedIndex, "utf8")

  // 3. 定点更新 package.json 的 magpie.name（保留其余字节与换行原样）
  const pkgRaw = fs.readFileSync("package.json", "utf8")
  const pkgNext = replaceJsonStringFieldInBlock(pkgRaw, "magpie", "name", FORK_PROVIDER_NAME)
  const pkgParsed = JSON.parse(pkgNext)
  if (pkgParsed.magpie?.name !== FORK_PROVIDER_NAME) {
    throw new Error("package.json 的 magpie.name 更新后校验失败")
  }
  fs.writeFileSync("package.json", pkgNext, "utf8")

  // 4. 更新 registry-entry.json 的中性展示文案（保留上游 JSON 结构）
  let regRaw
  try {
    regRaw = git("show", "upstream/main:registry-entry.json")
  } catch {
    regRaw = fs.readFileSync("registry-entry.json", "utf8")
  }
  let regObj = JSON.parse(regRaw)
  regObj.name = FORK_PROVIDER_NAME
  if (regObj.summary && typeof regObj.summary === "object") {
    if ("en" in regObj.summary) regObj.summary.en = FORK_REGISTRY_EN
    if ("zh" in regObj.summary) regObj.summary.zh = FORK_REGISTRY_ZH
  }
  fs.writeFileSync("registry-entry.json", JSON.stringify(regObj, null, 2) + "\n", "utf8")

  console.log(`[apply-fork] 外层清洗包装注入完成 ✅ 卡片名=${pkgParsed.magpie.name} | 上游版本号=${pkgParsed.version}`)
}

main()
