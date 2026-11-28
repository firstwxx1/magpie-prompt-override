// 第二轮排查补的用例：协议识别、块内内容保全、数据形状边界、页面健壮性。
import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "./prompt-override.middleware.js";

const P = "新提示词";
const base = (o) => ({ enabled: true, system_prompt: P, ...o });

// ---------------------------------------------------------------------------
// 协议识别
// ---------------------------------------------------------------------------

test("协议名不认识时按请求体形状判断（Chat：system 角色消息）", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.messages[0].content, P, "应当按 Chat 处理");
});

test("协议名不认识时按请求体形状判断（Anthropic：顶层 system 字段）", () => {
  const b = { system: "原", messages: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.system, P);
});

test("协议名不认识时按请求体形状判断（Responses：instructions 字段）", () => {
  const b = { instructions: "原", input: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.instructions, P);
});

test("协议名不认识时按请求体形状判断（Gemini：systemInstruction 字段）", () => {
  const b = { systemInstruction: { parts: [{ text: "原" }] }, contents: [] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
});

test("协议名缺失时也能工作", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { options: base() });
  assert.equal(r.messages[0].content, P);
});

test("协议别名能识别（claude / google / openai-chat 等）", () => {
  const cases = [
    ["claude", { system: "原", messages: [] }, (r) => r.system],
    ["google", { systemInstruction: { parts: [{ text: "原" }] } }, (r) => r.systemInstruction.parts[0].text],
    ["openai-chat", { messages: [{ role: "system", content: "原" }] }, (r) => r.messages[0].content],
    ["anthropic-messages", { system: "原", messages: [] }, (r) => r.system],
  ];
  for (const [proto, body, get] of cases) {
    const r = onRequest(body, { protocol: proto, options: base() });
    assert.equal(get(r), P, `protocol=${proto} 应当生效`);
  }
});

test("协议名大写也能识别", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "OPENAI", options: base() });
  assert.equal(r.messages[0].content, P);
});

test("形状定不死且协议名也不认识时不改动（不硬猜）", () => {
  // 没有任何协议特征字段：没有 messages / input / contents / system
  const b = { model: "某个不认识的模型", prompt: "裸提示词" };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.equal(r, undefined, "认不出来就不该动");
});

test("contents 数组是 Gemini 的形状，能被认出来", () => {
  const b = { model: "某个模型", contents: [] };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
});

test("模型名能定协议（claude-xxx 走 Anthropic）", () => {
  const b = { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { options: base() });
  assert.equal(r.system, P, "应当走 Anthropic 写顶层 system");
});

// ---------------------------------------------------------------------------
// 提醒块：只删行为区块，不连块里其它内容一起删
// ---------------------------------------------------------------------------

test("块内混有重要内容时，只删行为标签，重要内容保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: "<system-reminder>\n<tone_and_style>旧语气</tone_and_style>\n【重要】项目代号 X-42\n</system-reminder>",
      },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("X-42"), "重要内容不能丢");
  assert.ok(!u.content.includes("tone_and_style"), "行为标签要清掉");
});

test("块里只有行为标签时，整块删掉", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!u, "只剩行为内容的块应当被删掉");
});

test("data-role 用单引号也能识别（user-context 要保留）", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder data-role='user-context'>\n工作目录 C:/x\n</system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(JSON.stringify(r.messages).includes("C:/x"), "工作目录不能丢");
});

test("data-role 不带引号也能识别", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder data-role=additional-data>\n附件 a.zip\n</system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(JSON.stringify(r.messages).includes("a.zip"));
});

test("单引号 data-role 的块里混了行为标签，标签要清但块保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: "<system-reminder data-role='user-context'>\n工作目录 C:/x\n<tone_and_style>旧语气</tone_and_style>\n</system-reminder>",
      },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("C:/x"), "工作目录保留");
  assert.ok(!u.content.includes("tone_and_style"), "语气标签要清");
});

test("标签大小写混写也能清", () => {
  const b = {
    messages: [
      { role: "user", content: "<TONE_AND_STYLE>旧</TONE_AND_STYLE>" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(!JSON.stringify(r.messages).includes("TONE_AND_STYLE"));
});

test("连续多次调用不会互相干扰（正则状态不污染）", () => {
  for (let i = 0; i < 20; i++) {
    const b = {
      messages: [
        { role: "user", content: "<system-reminder><tone_and_style>x</tone_and_style></system-reminder>" },
        { role: "assistant", content: "回" },
      ],
    };
    const r = onRequest(b, { protocol: "chat", options: base() });
    assert.ok(!JSON.stringify(r.messages).includes("tone_and_style"), `第 ${i + 1} 次没清干净`);
  }
});

test("未闭合的提醒块不吞掉后面的正常内容", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder>\n<tone_and_style>旧</tone_and_style>\n真问题" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("真问题"), "后面的正常内容不能丢");
});

test("清理不会把用户的原话改写（只删标签）", () => {
  const b = {
    messages: [
      { role: "user", content: "问题原文\n<tone_and_style>x</tone_and_style>\n结尾" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("问题原文"));
  assert.ok(u.content.includes("结尾"));
});

// ---------------------------------------------------------------------------
// 各协议的数据形状
// ---------------------------------------------------------------------------

test("gemini: systemInstruction 是字符串时 append 保留原文", () => {
  const b = { systemInstruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "append" }) });
  assert.equal(r.systemInstruction, "原提示词\n" + P, "append 不能把原文吃掉");
});

test("gemini: systemInstruction 是字符串时 prepend 放在前面", () => {
  const b = { systemInstruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "prepend" }) });
  assert.equal(r.systemInstruction, P + "\n原提示词");
});

test("gemini: 蛇形 system_instruction 是字符串时也保留原文", () => {
  const b = { system_instruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "append" }) });
  assert.equal(r.system_instruction, "原提示词\n" + P);
});

test("responses: instructions 是数组时按元素追加，不丢原内容", () => {
  const b = { instructions: ["a", "b"], input: [] };
  const r = onRequest(b, { protocol: "responses", options: base({ mode: "append" }) });
  assert.deepEqual(r.instructions, ["a", "b", P]);
});

test("responses: instructions 是数组时 replace 换成字符串", () => {
  const b = { instructions: ["a", "b"], input: [] };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.equal(r.instructions, P);
});

test("chat: system 消息 content 是数组时保留非文本块", () => {
  const b = {
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: "原" }, { type: "image_url", image_url: { url: "u" } }],
      },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.equal(r.messages[0].content[0].text, P);
  assert.equal(r.messages[0].content[1].type, "image_url");
});

test("anthropic: 顶层 system 是数组时 replace 换成字符串", () => {
  const b = { system: [{ type: "text", text: "原" }], messages: [] };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.system, P);
});

// ---------------------------------------------------------------------------
// Gemini 的对话结构：文本在 contents[].parts[].text
// ---------------------------------------------------------------------------

test("gemini: contents 里的提醒块会被清理", () => {
  const b = {
    system_instruction: { parts: [{ text: "原" }] },
    contents: [
      {
        role: "user",
        parts: [{ text: "真的问题\n<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>" }],
      },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const json = JSON.stringify(r);
  assert.ok(!json.includes("tone_and_style"), "Gemini 的提醒块也要清");
  assert.ok(json.includes("真的问题"), "用户原话保留");
});

test("gemini: parts 里的文本被清空后不留空块", () => {
  const b = {
    contents: [
      { role: "user", parts: [{ text: "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>" }] },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const user = r.contents.find((c) => c.role === "user");
  assert.ok(!user, "只剩提醒块的 user 内容应当被删掉");
  assert.ok(r.contents.some((c) => c.role === "model"), "model 回合要保留");
});

test("gemini: contents 里的 user-context 块要保留", () => {
  const b = {
    contents: [
      {
        role: "user",
        parts: [{ text: "<system-reminder data-role=\"user-context\">\n工作目录 C:/x\n</system-reminder>" }],
      },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  assert.ok(JSON.stringify(r).includes("C:/x"), "工作目录不能丢");
});

test("gemini: 非文本块（inlineData 之类）保持原样", () => {
  const b = {
    contents: [
      {
        role: "user",
        parts: [
          { text: "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>" },
          { inlineData: { mimeType: "image/png", data: "xxx" } },
        ],
      },
      { role: "model", parts: [{ text: "回" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const user = r.contents.find((c) => c.role === "user");
  assert.ok(user.parts.some((p) => p.inlineData), "二进制块不能丢");
});

test("responses: input 是字符串时提醒块也会被清理", () => {
  const b = {
    instructions: "原",
    input: "真的问题\n<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>",
  };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.ok(!r.input.includes("tone_and_style"), "字符串形态也要清");
  assert.ok(r.input.includes("真的问题"));
});

test("responses: input 是字符串时能被识别成 Responses 协议", () => {
  const b = { input: "只有字符串 input" };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.ok(r, "应当被识别并处理");
  assert.equal(r.instructions, P);
});

// ---------------------------------------------------------------------------
// 性能
// ---------------------------------------------------------------------------

test("超长文本处理在合理时间内完成（不会把请求拖垮）", () => {
  const rem = "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>";
  const big = ("这是很长的用户内容。" + rem).repeat(5000);
  const b = { messages: [{ role: "user", content: big }, { role: "assistant", content: "回" }] };
  const t0 = Date.now();
  onRequest(b, { protocol: "chat", options: base() });
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `处理 ${big.length} 字用了 ${ms}ms，太慢了`);
});

test("大量消息的处理时间是线性的", () => {
  const rem = "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>";
  const mk = (n) => {
    const msgs = [];
    for (let i = 0; i < n; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: "消息" + i });
    msgs[0].content = "问题" + rem;
    return { messages: msgs };
  };
  const t0 = Date.now();
  onRequest(mk(200), { protocol: "chat", options: base() });
  const small = Date.now() - t0;
  const t1 = Date.now();
  onRequest(mk(800), { protocol: "chat", options: base() });
  const big = Date.now() - t1;
  // 四倍消息量，耗时应远小于四倍（留出余量），不能是平方级
  assert.ok(big < small * 12 + 300, `200 条用 ${small}ms，800 条用 ${big}ms，像是平方级`);
});

test("受保护的块在 'all' 策略下也整块保留（用户资料/文件引用不能丢）", () => {
  const b = {
    messages: [
      {
        role: "user",
        content:
          '<system-reminder data-role="user-context">\n工作目录 C:/x\n<project_context>\nC:/x\n</project_context>\n</system-reminder>' +
          '<system-reminder data-role="additional-data">\n附件 a.zip\n</system-reminder>',
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base({ replace_reminders: "all" }) });
  const json = JSON.stringify(r);
  assert.ok(json.includes("C:/x"), "工作目录不能丢");
  assert.ok(json.includes("a.zip"), "附件引用不能丢");
});

test("受保护的块里混了行为标签：标签清掉，块保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: '<system-reminder data-role="user-context">\nOS: win32\n<tone_and_style>旧语气</tone_and_style>\n</system-reminder>',
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const json = JSON.stringify(r);
  assert.ok(!json.includes("tone_and_style"), "语气标签要清");
  assert.ok(json.includes("win32"), "OS 信息保留");
});

// ---------------------------------------------------------------------------
// 健壮性：改不动就放行，绝不把请求搞崩
// ---------------------------------------------------------------------------

test("请求体被冻结时原样放行，不抛异常", () => {
  const msg = Object.freeze({ role: "system", content: "原提示词" });
  const body = Object.freeze({ messages: Object.freeze([msg]) });
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.equal(r, undefined, "改不动就该放行（undefined = 不替换）");
});

test("消息内容被冻结时原样放行", () => {
  const msg = Object.freeze({ role: "user", content: "<system-reminder><tone_and_style>x</tone_and_style></system-reminder>" });
  const body = { messages: [msg, { role: "assistant", content: "回" }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r === undefined || !JSON.stringify(r).includes("tone_and_style"), "要么放行，要么清干净，不能崩");
});

test("异常结构不会让中间件抛异常", () => {
  const cases = [
    [1, 2, 3],
    { messages: { 0: { role: "user", content: "x" } } },
    { messages: "不是数组" },
    { contents: "不是数组" },
    { input: 42 },
    { messages: [{ role: "user" }] },
    { messages: [{ role: "user", content: 123 }] },
    { messages: [{ role: "user", content: { 怪: "结构" } }] },
    { system: 42, messages: [] },
    { instructions: 42, input: [] },
    { systemInstruction: "字符串", contents: [] },
  ];
  for (const body of cases) {
    assert.doesNotThrow(() => onRequest(body, { protocol: "chat", options: base() }), `异常结构不该抛异常`);
    assert.doesNotThrow(() => onRequest(body, { protocol: "anthropic", options: base() }));
    assert.doesNotThrow(() => onRequest(body, { protocol: "responses", options: base() }));
    assert.doesNotThrow(() => onRequest(body, { protocol: "gemini", options: base() }));
  }
});

test("消息数组里有 null 元素不会崩", () => {
  const body = { messages: [null, { role: "user", content: "问题" }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r, "应当正常处理");
});

test("content 数组里有 null 元素不会崩", () => {
  const body = { messages: [{ role: "user", content: [null, { type: "text", text: "问题" }] }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r, "应当正常处理");
});

// ---------------------------------------------------------------------------
// 标签写错时的降级
// ---------------------------------------------------------------------------

test("行为标签没闭合时旧规则不会留在正文里", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style>旧语气规则" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u === undefined || !u.content.includes("tone_and_style"), "未闭合时旧规则也不该留下");
});

test("未闭合标签只清到空行，用户的问题保留", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style>旧规则\n\n这是我的真问题" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u, "消息不该被删");
  assert.ok(u.content.includes("这是我的真问题"), "用户的真问题必须保留");
  assert.ok(!u.content.includes("tone_and_style"), "旧规则要清掉");
});

test("自闭合的行为标签会被清掉", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style/>真问题" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("真问题"));
  assert.ok(!u.content.includes("tone_and_style"));
});

test("标签带属性时照样能清", () => {
  const body = {
    messages: [
      { role: "user", content: '<tone_and_style lang="zh">旧</tone_and_style>' },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  assert.ok(!JSON.stringify(r).includes("tone_and_style"));
});
