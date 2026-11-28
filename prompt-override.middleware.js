// 网关提示词替换：把经过本网关的每一个请求，发给上游的 system prompt
// 换成你自己的那一套。不分 Agent、不分模型、不分上游，一律统一。
// 四种协议各按自己的位置处理：Anthropic 的 system、Chat 的首条 system/developer
// 消息、Responses 的 instructions 与 input 里的指令项、Gemini 的 systemInstruction。
//
//   {"system_prompt": "……", "mode": "replace"}
//
// mode：
//   replace（默认）只留你的提示词，Agent 自己的整段丢掉
//   append        你的接在 Agent 提示词之后（它的提示缓存仍然有效）
//   prepend       你的放在 Agent 提示词之前（上游每轮都要重读整段，缓存失效）
//   strip         把提示词删掉，什么都不加
//
// 这是有破坏性的中间件：Claude Code、Codex 的系统提示词里写着工具怎么调、文件
// 怎么改，整段换掉之后它们的行为会跟着变。先用 append 确认链路通，再考虑 replace。
//
// 正常的外部模型请求会经过中间件；部分特殊路径和 Magpie 内部调用可能绕过。

// 模式白名单。读到不认识的值一律按 replace 处理，不猜。
var MODES = ["replace", "append", "prepend", "strip"]

function normalizeMode(m) {
  return MODES.indexOf(m) >= 0 ? m : "replace"
}

// 开关只认真布尔与它常见的字符串/数字写法。插件配置是 JSON，正常是布尔；
// 但用户手改 plugins.json 时写成 "true" / 1 也不该被当成关闭。
function isEnabled(v) {
  if (v === true || v === 1) return true
  if (typeof v === "string") {
    var s = v.trim().toLowerCase()
    return s === "true" || s === "1" || s === "on" || s === "yes"
  }
  return false
}

// ---------------------------------------------------------------------------
// 作用范围：单一供应商 + 单一模型
// ---------------------------------------------------------------------------
//
// 不分范围地替换，等于让网关里每一个上游、每一个模型都吃同一份人格。
// 人格是给某一个模型写的，换个上游就是换了个模板、换了套工具调用约定，
// 整段被替掉的后果不是「效果差一点」，是那个渠道直接不能用。
//
// 两个字段都留空 = 不限（旧行为，向后兼容）。填了就只对得上的一对生效。
//
// provider 从 ctx 上取。magpie 不同版本字段名不一样，中间件契约里也没有
// 正式承诺过这个字段，所以这里按一张候选表逐个试；一个都取不到就当不认识。
var PROVIDER_KEYS = [
  "provider",
  "provider_name",
  "providerName",
  "provider_id",
  "upstream",
  "upstream_name",
  "upstreamName",
  "upstream_id",
  "channel",
  "channel_name",
  "channelName",
  "route",
  "route_name",
  "vendor",
]

// model 一般就在请求体里；Gemini 把模型名放在 URL 路径上，body 里没有，
// 这种情况下退回 ctx 上的字段。
var MODEL_KEYS = ["model", "model_name", "modelName", "model_id", "modelId"]

// 候选值可能是字符串，也可能是个对象（{name, id, slug}）。都试一遍。
function pickName(source, keys) {
  if (!source || typeof source !== "object") return ""
  for (var i = 0; i < keys.length; i++) {
    var v = source[keys[i]]
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase()
    if (v && typeof v === "object") {
      var n = v.name || v.id || v.slug || v.title
      if (typeof n === "string" && n.trim()) return n.trim().toLowerCase()
    }
  }
  return ""
}

function providerOf(ctx) {
  if (!ctx || typeof ctx !== "object") return ""
  var direct = pickName(ctx, PROVIDER_KEYS)
  if (direct) return direct
  // 有的版本把目标套在 request / meta 里
  var nested = pickName(ctx.request, PROVIDER_KEYS) || pickName(ctx.meta, PROVIDER_KEYS)
  if (nested) return nested
  // ctx.options 是插件自己的配置，不能当供应商名用
  return ""
}

function modelOf(body, ctx) {
  var m = pickName(body, MODEL_KEYS)
  if (m) return m
  return pickName(ctx, MODEL_KEYS) || pickName(ctx && ctx.request, MODEL_KEYS)
}

// 网关上的模型 id 是 <provider>/<model> 形式，例如
//   workbuddy/deepseek-v4.1-flash
//   codex/gpt-6.2-sol
// 客户端发来的 body.model 就是这个完整串。所以「填什么算对上」必须把
// 斜杠前后两段都算进去：填 gpt-6.2-sol 和填 codex/gpt-6.2-sol 应当命中同一条。
// 早先只做全串精确匹配，用户填短名永远不生效，而且不报错——最难查的那种。
function splitModelId(id) {
  var s = String(id || "").trim().toLowerCase()
  var i = s.indexOf("/")
  if (i < 0) return { provider: "", model: s, full: s }
  return { provider: s.slice(0, i), model: s.slice(i + 1), full: s }
}

// candidates 是同一目标的多种写法，任一命中即可。
// 结尾带 * 当前缀匹配，方便 "glm-5*" 覆盖同系列别名。
function matchesTarget(want, candidates) {
  var w = String(want).trim().toLowerCase()
  if (!w) return true // 没配 = 不限
  var list = []
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i]
    if (typeof c === "string" && c.trim()) list.push(c.trim().toLowerCase())
  }
  if (!list.length) return false // 配了但拿不到 → 不认
  var prefix = w.charAt(w.length - 1) === "*"
  var head = prefix ? w.slice(0, -1) : w
  for (var j = 0; j < list.length; j++) {
    if (prefix ? list[j].indexOf(head) === 0 : list[j] === w) return true
  }
  return false
}

// 两个条件是 AND：都填了就都要对上。
// 只认字符串：手改 plugins.json 写成对象/数字时按「不限」处理，
// 不能让一个写坏的字段把整条链路挡死。
function inScope(body, ctx, o) {
  var wantModel = typeof o.target_model === "string" ? o.target_model : ""
  var wantProvider = typeof o.target_provider === "string" ? o.target_provider : ""
  var id = splitModelId(modelOf(body, ctx))
  // 模型：全串或斜杠后那段都算对上
  if (!matchesTarget(wantModel, [id.full, id.model])) return false
  // 供应商：ctx 里取得到就用 ctx 的，取不到就用模型 id 的前缀。
  // 有前缀可推时不再 fail-closed——那才是这里真正的信息源。
  var provider = providerOf(ctx) || id.provider
  if (!matchesTarget(wantProvider, [provider])) return false
  return true
}

// 协议别名。magpie 不同版本给的 protocol 名字可能不一样，
// 认不出来时不能就这么放行——那等于「替换没生效」且没有任何提示。
var PROTOCOL_ALIASES = {
  anthropic: "anthropic",
  claude: "anthropic",
  "anthropic-messages": "anthropic",
  messages: "anthropic",
  chat: "chat",
  "chat-completions": "chat",
  "openai-chat": "chat",
  completions: "chat",
  responses: "responses",
  "openai-responses": "responses",
  gemini: "gemini",
  google: "gemini",
  generativelanguage: "gemini",
}

// 协议名认识就直接用。认识不了的（openai 同时指 chat 和 responses），
// 交给 detectProtocol 按请求体形状判断。
//
// 顺序：先用请求体形状判断。形状能定死的时候，形状比协议名可靠——
// 有的客户端叫自己 "claude"，发的却是 Chat 格式。
// 形状定不死时才用协议名兜底。
function resolveProtocol(body, ctx) {
  var shape = detectProtocol(body)
  if (shape) return shape
  var raw = ctx && typeof ctx.protocol === "string" ? ctx.protocol.trim().toLowerCase() : ""
  if (raw && PROTOCOL_ALIASES[raw]) return PROTOCOL_ALIASES[raw]
  // "openai" 同时指 Chat 和 Responses，形状定不死时按 Chat 处理：
  // 这条路径上最常见的就是 /v1/chat/completions。
  if (raw === "openai") return "chat"
  return ""
}

// 按请求体形状判断协议。判断不了就返回 ""，不硬猜。
function detectProtocol(body) {
  if (!body || typeof body !== "object") return ""
  // Responses：instructions 字段或 input 数组
  if (Array.isArray(body.input) || typeof body.input === "string" || typeof body.instructions === "string") return "responses"
  // Gemini：systemInstruction 字段或 contents 数组
  if (body.systemInstruction !== undefined || body.system_instruction !== undefined) return "gemini"
  if (Array.isArray(body.contents)) return "gemini"
  if (!Array.isArray(body.messages)) return ""
  var msgs = body.messages
  for (var i = 0; i < msgs.length; i++) {
    var r = msgs[i] && msgs[i].role
    // 有 system / developer 角色的一定是 Chat：Anthropic 不这么放系统提示词
    if (r === "system" || r === "developer") return "chat"
  }
  // Anthropic 的系统提示词在顶层 system 字段上
  if (body.system !== undefined) return "anthropic"
  // 模型名是最硬的信号
  var model = typeof body.model === "string" ? body.model.toLowerCase() : ""
  if (model.indexOf("claude") >= 0) return "anthropic"
  if (model.indexOf("gemini") >= 0) return "gemini"
  if (/^(gpt|o1|o3|o4|text-)/.test(model)) return "chat"
  // 消息内容是块数组（{type:"text"}）是 Anthropic 的写法
  for (var j = 0; j < msgs.length; j++) {
    var c = msgs[j] && msgs[j].content
    if (Array.isArray(c) && c.length && c[0] && typeof c[0] === "object" && c[0].type) return "anthropic"
  }
  return ""
}

export function onRequest(body, ctx) {
  if (!body || typeof body !== "object") return
  var o = (ctx && ctx.options) || {}
  if (!isEnabled(o.enabled)) return
  // 不在作用范围内的请求，一个字段都不动。放在最前面：范围外连协议都不用识别。
  if (!inScope(body, ctx, o)) return
  var mode = normalizeMode(o.mode)
  var prompt = typeof o.system_prompt === "string" ? o.system_prompt : ""
  // strip 是“删掉提示词”，本来就不需要提示词内容；
  // 其余模式没有提示词就什么都不做（不放行空提示词，也不放行原始提示词）。
  if (!prompt && mode !== "strip") return
  var out
  try {
    switch (resolveProtocol(body, ctx)) {
      case "anthropic":
        out = anthropic(body, prompt, mode)
        break
      case "chat":
        out = chat(body, prompt, mode)
        break
      case "responses":
        out = responses(body, prompt, mode)
        break
      case "gemini":
        out = gemini(body, prompt, mode)
        break
      default:
        return
    }
    if (!out) return out
    // 有的客户端（WorkBuddy 等）把身份与行为规则塞进第一条 user 消息的
    // <system-reminder> 块里，或者直接写成 <product_identity> / <tone_and_style>
    // 顶层标签。换掉 system 字段不够，那套规则照样进模型，看着就像“替换没生效”。
    // 这里把它们一并处理掉。
    if (mode === "replace" && reminderPolicy(o.replace_reminders) !== "off") {
      var touched = applyReminders(out, reminderPolicy(o.replace_reminders))
      if (touched) out = touched
    }
    return out
  } catch (err) {
    // 改不动就原样放行，绝不能让插件把请求搞崩。
    // 常见触发：请求体被冻结（不可变结构）、字段类型异常、
    // 或者出现了没预料到的结构。宁可这次不替换（用户看到「提示词没生效」
    // 还能自查），也不能让整个请求 500。
    return undefined
  }
}

// ---------------------------------------------------------------------------
// 提醒块处理
// ---------------------------------------------------------------------------

// 行为类区块：身份与语气规则。它们和你的 system 提示词是同一层级的两套指令，
// 留着就会互相稀释，看着像“替换没生效”。
var BEHAVIOR_SECTIONS = ["product_identity", "tone_and_style"]

// 环境类区块：工作目录结构、连接器状态。这些是事实信息不是行为规则，
// 删了模型会丢掉工作区和可用能力，所以默认保留。
var ENV_SECTIONS = ["project_context", "connector-status"]

// data-role 在白名单里的块永远整块保留：用户资料、文件引用、当前时间、
// 附件——删了会丢工作目录与文件上下文。
var KEEP_ROLES = ["user-context", "additional-data", "craft_mode"]

// replace_reminders 选项：
//   true / "behavior"（默认）只清行为类区块，环境类保留
//   "all"               连环境类一起清（旧的激进行为）
//   false / "off"       完全不动 user 消息
function reminderPolicy(v) {
  if (v === false || v === "off" || v === "false") return "off"
  if (v === "all") return "all"
  return "behavior"
}

// <system-reminder data-role="xxx"> ... </system-reminder>
// 客户端有时会嵌套提醒块，简单正则会在第一个结束标签处截断，
// 所以这里自己扫一遍，按嵌套深度配对。开闭标签都按原文保留，
// 重新拼装时不会把客户端的写法改掉。
function splitReminders(text) {
  var out = []
  var re = /<system-reminder\b([^>]*)>/gi
  var m
  while ((m = re.exec(text)) !== null) {
    var openEnd = m.index + m[0].length
    var depth = 1
    var closeRe = /<\/?system-reminder\b[^>]*>/gi
    closeRe.lastIndex = openEnd
    var c
    while ((c = closeRe.exec(text)) !== null) {
      if (c[0].charAt(1) === "/") {
        depth--
        if (depth === 0) {
          out.push({
            start: m.index,
            end: closeRe.lastIndex,
            attrs: m[1] || "",
            inner: text.slice(openEnd, c.index),
            open: text.slice(m.index, openEnd),
            close: c[0],
          })
          break
        }
      } else {
        depth++
      }
    }
    if (depth !== 0) break // 没配平，后面的不用管
    re.lastIndex = closeRe.lastIndex
  }
  return out
}

// data-role 的取值可能带双引号、单引号，也可能没引号。
function reminderRole(attrs) {
  var m = /data-role\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs || "")
  if (!m) return ""
  return m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] || ""
}

function sectionRe(names) {
  var alt = names.join("|")
  // 成对标签：<tone_and_style> … </tone_and_style>
  return new RegExp("<(" + alt + ")\\b[^>]*>[\\s\\S]*?<\\/\\1[^>]*>", "gi")
}

// 自闭合写法：<tone_and_style/> 或 <tone_and_style />
// 没有内容，清掉标签本身就够了。
var SELF_CLOSING_RE = /<(product_identity|tone_and_style|project_context|connector-status)\b[^>]*\/>/gi

var BEHAVIOR_RE = sectionRe(BEHAVIOR_SECTIONS)
var ENV_RE = sectionRe(ENV_SECTIONS)

// 未闭合标签：客户端写错了，比如只写了 <tone_and_style> 没有结束标签。
// 这时旧规则会整段留在正文里，替换看起来「没生效」。
//
// 清到哪为止是个取舍：清到文本末尾最彻底，但客户端常常把标签和真正的
// 问题写在同一段，一刀切到末尾会把用户的问题也删掉。
// 所以只清到「下一个空行」——客户端的注入块之间用空行分隔，
// 用户的正文在空行之后，不会被误删。
function stripUnclosedSections(text, policy) {
  var s = String(text)
  var changed = false
  var names = policy === "all" ? BEHAVIOR_SECTIONS.concat(ENV_SECTIONS) : BEHAVIOR_SECTIONS
  for (var i = 0; i < names.length; i++) {
    var name = names[i]
    var openRe = new RegExp("<" + name + "\\b[^>]*>", "i")
    var m = openRe.exec(s)
    if (!m) continue
    // 后面还有配对的结束标签就不是未闭合
    var closeIdx = s.toLowerCase().indexOf("</" + name.toLowerCase(), m.index + m[0].length)
    if (closeIdx >= 0) continue
    var tail = s.slice(m.index)
    // 只清到下一个空行；没有空行就清到末尾
    var brk = tail.search(/\r?\n[ \t]*\r?\n/)
    var cut = brk >= 0 ? m.index + brk : s.length
    s = s.slice(0, m.index) + (brk >= 0 ? tail.slice(brk) : "")
    changed = true
    break
  }
  return changed ? s : null
}

// 去掉文本里的成对区块。返回 null 表示没改动。
// 每次新建正则：带 g 标志的共享正则会带 lastIndex 状态，
// 上一次匹配的位置会影响下一次匹配，串起来会漏删。
function stripSections(text, policy) {
  var s = String(text)
  var changed = false
  // 这里只用到 replace。replace 每次都会把 lastIndex 归零，
  // 所以模块级正则可以安全复用，不必每次调用都新建一个。
  var next = s.replace(BEHAVIOR_RE, function () {
    changed = true
    return ""
  })
  if (policy === "all") {
    next = next.replace(ENV_RE, function () {
      changed = true
      return ""
    })
  }
  // 自闭合写法
  next = next.replace(SELF_CLOSING_RE, function () {
    changed = true
    return ""
  })
  // 未闭合写法
  var unclosed = stripUnclosedSections(next, policy)
  if (unclosed !== null) {
    next = unclosed
    changed = true
  }
  return changed ? next : null
}

// 去掉所有标签后还剩不剩实质内容。
function hasContent(s) {
  return String(s).replace(/<[^>]*>/g, "").trim().length > 0
}

// 把文本里的行为类区块删掉。你的提示词已经写进 system 字段了，
// 这里的旧规则只会稀释它。返回 null 表示没改动。
//
// 关键点：只删「行为区块」本身，不连块里的其它内容一起删。
// 客户端经常把行为标签和真正的上下文放进同一个提醒块，
// 整块丢掉会连带丢掉用户资料、工作目录、附件引用——
// 那比不清理更糟。
function rewriteText(text, policy) {
  if (typeof text !== "string" || !text) return null
  // 快速路径：没有尖括号就没有标签要处理
  if (text.indexOf("<") < 0) return null
  var changed = false
  var result = ""
  var cursor = 0
  var blocks = text.indexOf("<system-reminder") >= 0 ? splitReminders(text) : []
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i]
    result += text.slice(cursor, b.start)
    cursor = b.end
    // 受保护的块：用户资料、工作目录、文件引用、当前时间。
    // 块里的行为标签照样要清（语气规则仍会和你的提示词打架），
    // 但块本身和块里的环境信息一律不动，哪怕策略是 "all"。
    var protectedBlock = KEEP_ROLES.indexOf(reminderRole(b.attrs)) >= 0
    var inner = b.inner
    var stripped = protectedBlock
      ? stripBehaviorOnly(inner)
      : stripSections(inner, policy)
    var innerChanged = stripped !== null
    var body = innerChanged ? stripped : inner
    if (!protectedBlock && !hasContent(body)) {
      // 块里只剩行为标签（或本来就是空的）→ 整块删掉，留个空壳没有意义
      changed = true
      continue
    }
    if (innerChanged) changed = true
    result += b.open + body + b.close
  }
  result += text.slice(cursor)
  // 块之外裸露的行为标签（客户端常这么写）也要清
  var top = stripSections(result, policy)
  if (top !== null) {
    result = top
    changed = true
  }
  return changed ? result : null
}

// 只清行为类区块，环境类保留。受保护的提醒块用这个。
function stripBehaviorOnly(text) {
  var s = String(text)
  var changed = false
  var next = s.replace(BEHAVIOR_RE, function () {
    changed = true
    return ""
  })
  return changed ? next : null
}

// 对一个消息的 content 做处理：字符串，或带文本块的数组（各协议都长这样）。
// 返回新 content，或 null 表示没改动。
function rewriteContent(content, policy) {
  if (typeof content === "string") {
    var t = rewriteText(content, policy)
    return t === null ? null : t
  }
  if (!Array.isArray(content)) return null
  var changed = false
  var kept = []
  for (var i = 0; i < content.length; i++) {
    var part = content[i]
    if (!part || typeof part.text !== "string") {
      kept.push(part)
      continue
    }
    var t2 = rewriteText(part.text, policy)
    if (t2 === null) {
      kept.push(part)
      continue
    }
    changed = true
    if (t2.trim() !== "") kept.push({ type: part.type, text: t2 })
    // 文本被清空的块直接丢掉：上游不接受空文本块
  }
  if (!changed) return null
  return kept
}

// 各协议把文本放在哪儿不一样：Chat / Anthropic / Responses 用 content，
// Gemini 用 parts。这里统一成「文本所在的字段名」，处理完再写回去。
function textHolder(msg) {
  if (!msg || typeof msg !== "object") return null
  if (typeof msg.content === "string" || Array.isArray(msg.content)) return "content"
  if (Array.isArray(msg.parts)) return "parts"
  return null
}

// 把 body 里所有消息的提醒块处理掉。返回 body（就地改），没找到就返回 null。
function applyReminders(body, policy) {
  var lists = []
  if (Array.isArray(body.messages)) lists.push(body.messages)
  if (Array.isArray(body.input)) lists.push(body.input)
  // Responses 的 input 也可以是一整段字符串，不是数组。
  // 提醒块就在那字符串里，按数组处理会整个漏掉。
  if (typeof body.input === "string") {
    var t = rewriteText(body.input, policy)
    if (t !== null) {
      body.input = t
      return body
    }
  }
  // Gemini 的对话在 contents 里，文本在 parts 里。不处理的话
  // 提醒块会原样发给 Gemini——对 Gemini 用户来说就是「替换没生效」。
  if (Array.isArray(body.contents)) lists.push(body.contents)
  var any = false
  for (var i = 0; i < lists.length; i++) {
    var msgs = lists[i]
    // 先记下每条消息清理后的内容，最后统一决定要不要移除空消息。
    // 移除必须留后手：清空的若是最后一条对话消息，上游会因为“没有用户消息”
    // 直接 400，比留一条带提醒块的原消息更糟。那种情况下恢复原文。
    var empties = []
    for (var j = 0; j < msgs.length; j++) {
      var m = msgs[j]
      if (!m) continue
      var holder = textHolder(m)
      if (!holder) continue
      var orig = m[holder]
      var c = rewriteContent(orig, policy)
      if (c !== null) {
        m[holder] = c
        any = true
      }
      // 内容被清空了，这条消息就什么都不剩了。上游会拒绝空消息，
      // 留着必定 400。记下来等会儿统一处理。
      if (isEmptyContent(m[holder])) empties.push({ idx: j, orig: orig, holder: holder })
    }
    if (!empties.length) continue
    // 移除后必须还剩至少一条真正的对话消息（user / assistant）
    var keepRoles = 0
    for (var k = 0; k < msgs.length; k++) {
      if (empties.some((e) => e.idx === k)) continue
      var role = msgs[k] && msgs[k].role
      if (role !== "system" && role !== "developer") keepRoles++
    }
    if (keepRoles === 0) {
      // 移除完就没有对话消息了。恢复原文，别把请求改成上游必然拒绝的样子。
      for (var e = empties.length - 1; e >= 0; e--) msgs[empties[e].idx][empties[e].holder] = empties[e].orig
      continue
    }
    for (var d = empties.length - 1; d >= 0; d--) msgs.splice(empties[d].idx, 1)
    any = true
  }
  return any ? body : null
}

function isEmptyContent(c) {
  if (typeof c === "string") return c.trim() === ""
  if (Array.isArray(c)) {
    if (!c.length) return true
    for (var i = 0; i < c.length; i++) {
      var p = c[i]
      if (!p) continue
      if (typeof p.text === "string" && p.text.trim() === "") continue
      return false
    }
    return true
  }
  return false
}

// isEmpty 判断 Anthropic 的 system 是不是等于没写。
function isEmpty(s) {
  if (s === undefined || s === null || s === "") return true
  if (Array.isArray(s) && !s.length) return true
  return false
}

function anthropic(body, prompt, mode) {
  var s = body.system
  if (mode === "strip") {
    if (s === undefined) return
    delete body.system
    return body
  }
  if (mode === "replace") {
    body.system = prompt
    return body
  }
  if (isEmpty(s)) {
    body.system = prompt
    return body
  }
  if (typeof s === "string") {
    body.system = mode === "prepend" ? prompt + "\n" + s : s + "\n" + prompt
    return body
  }
  if (Array.isArray(s)) {
    var block = { type: "text", text: prompt }
    if (mode === "prepend") s.unshift(block)
    else s.push(block)
    return body
  }
  return
}

// systemIndexes 列出 messages 里全部 system / developer 消息的下标。
function systemIndexes(msgs) {
  var idx = []
  for (var i = 0; i < msgs.length; i++) {
    var r = msgs[i] && msgs[i].role
    if (r === "system" || r === "developer") idx.push(i)
  }
  return idx
}

// replaceContent 换掉一条消息的提示文本，图片等非文本块留着。
function replaceContent(msg, prompt) {
  var c = msg.content
  if (Array.isArray(c)) {
    var keep = []
    for (var i = 0; i < c.length; i++) {
      if (c[i] && c[i].type !== "text") keep.push(c[i])
    }
    msg.content = [{ type: "text", text: prompt }].concat(keep)
    return
  }
  msg.content = prompt
}

function chat(body, prompt, mode) {
  if (!Array.isArray(body.messages)) return
  var msgs = body.messages
  var idx = systemIndexes(msgs)

  if (mode === "strip") {
    if (!idx.length) return
    for (var k = idx.length - 1; k >= 0; k--) msgs.splice(idx[k], 1)
    return body
  }

  if (mode === "replace") {
    if (!idx.length) {
      msgs.unshift({ role: "system", content: prompt })
      return body
    }
    // 第一条换成自己的，其余的删掉：留着就是旧的提示词还在
    replaceContent(msgs[idx[0]], prompt)
    for (var m = idx.length - 1; m >= 1; m--) msgs.splice(idx[m], 1)
    return body
  }

  if (!idx.length) {
    msgs.unshift({ role: "system", content: prompt })
    return body
  }
  var first = msgs[idx[0]]
  var pre = mode === "prepend"
  if (typeof first.content === "string") {
    first.content = pre ? prompt + "\n" + first.content : first.content + "\n" + prompt
    return body
  }
  if (Array.isArray(first.content)) {
    var part = { type: "text", text: prompt }
    if (pre) first.content.unshift(part)
    else first.content.push(part)
    return body
  }
  return
}

// dropInputRoles 清掉 Responses 的 input 里的 system / developer 指令项，
// 否则换了 instructions，旧指令还留在 input 里。
function dropInputRoles(body) {
  if (!Array.isArray(body.input)) return
  var kept = []
  for (var i = 0; i < body.input.length; i++) {
    var r = body.input[i] && body.input[i].role
    if (r !== "system" && r !== "developer") kept.push(body.input[i])
  }
  body.input = kept
}

function responses(body, prompt, mode) {
  var s = body.instructions
  if (mode === "strip") {
    var hasInputInstructions = Array.isArray(body.input) && systemIndexes(body.input).length > 0
    if (s === undefined && !hasInputInstructions) return
    delete body.instructions
    dropInputRoles(body)
    return body
  }
  if (mode === "replace") {
    body.instructions = prompt
    dropInputRoles(body)
    return body
  }
  if (Array.isArray(s)) {
    // instructions 传数组时按元素处理，别把原内容整段丢掉
    if (mode === "prepend") s.unshift(prompt)
    else s.push(prompt)
    return body
  }
  if (typeof s !== "string" || !s) {
    body.instructions = prompt
    return body
  }
  body.instructions = mode === "prepend" ? prompt + "\n" + s : s + "\n" + prompt
  return body
}

function gemini(body, prompt, mode) {
  var camel = body.systemInstruction
  var snake = body.system_instruction
  // 原来用哪个键就接着用哪个，别把渠道认的字段名换掉
  var useSnake = !camel && !!snake
  var key = useSnake ? "system_instruction" : "systemInstruction"
  var s = useSnake ? snake : camel

  if (mode === "strip") {
    var any = false
    if (camel !== undefined) {
      delete body.systemInstruction
      any = true
    }
    if (snake !== undefined) {
      delete body.system_instruction
      any = true
    }
    return any ? body : undefined
  }

  // 有的客户端把 systemInstruction 直接写成字符串，不是 {parts:[...]}。
  // 这种情况下追加要接在原文后面，不能把原文悄悄丢掉。
  // 必须排在下面那个 parts 检查之前——字符串没有 parts，
  // 先判 parts 会直接走进整体替换，把原文吃掉。
  if (typeof s === "string") {
    if (mode === "replace") {
      body[key] = { parts: [{ text: prompt }] }
    } else {
      body[key] = mode === "prepend" ? prompt + "\n" + s : s + "\n" + prompt
    }
    if (camel && snake) {
      body.systemInstruction = body[key]
      body.system_instruction = body[key]
    }
    return body
  }

  if (mode === "replace" || !s || !Array.isArray(s.parts) || !s.parts.length) {
    body[key] = { parts: [{ text: prompt }] }
    // 两个键同时存在时一起换，别让一条请求里出现两套提示词
    if (camel && snake) {
      body.systemInstruction = body[key]
      body.system_instruction = body[key]
    }
    return body
  }

  var pre = mode === "prepend"
  if (pre) s.parts.unshift({ text: prompt })
  else s.parts.push({ text: prompt })
  return body
}
