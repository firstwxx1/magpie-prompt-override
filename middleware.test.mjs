// 中间件测试。用 node:test 跑：node --test
import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "./prompt-override.middleware.js";

const P = "新提示词";
const base = (o) => ({ enabled: true, system_prompt: P, ...o });

// ---------------------------------------------------------------------------
// 开关与模式
// ---------------------------------------------------------------------------

test("enabled 为 false 时不动任何东西", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "chat", options: { enabled: false, system_prompt: P } });
  assert.equal(r, undefined);
});

test("enabled 为字符串 'true' 也算开启", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "chat", options: { enabled: "true", system_prompt: P } });
  assert.equal(r.messages[0].content, P);
});

test("enabled 为 1 / 'on' 也算开启", () => {
  for (const v of [1, "on", "yes", 1]) {
    const b = { messages: [{ role: "system", content: "原" }] };
    const r = onRequest(b, { protocol: "chat", options: { enabled: v, system_prompt: P } });
    assert.equal(r.messages[0].content, P, `enabled=${v} 应当开启`);
  }
});

test("mode=strip 时删掉原提示词", () => {
  const b = { messages: [{ role: "system", content: "原提示词" }] };
  const r = onRequest(b, { protocol: "chat", options: base({ mode: "strip" }) });
  assert.equal(r.messages.length, 0);
});

test("mode=strip 且 system_prompt 为空时仍然生效（strip 不需要提示词）", () => {
  const b = { system: "原提示词" };
  const r = onRequest(b, { protocol: "anthropic", options: { enabled: true, system_prompt: "", mode: "strip" } });
  assert.ok(r, "strip 不该因为提示词为空就跳过");
  assert.equal(r.system, undefined);
});

test("mode=append 时原提示词保留，自己的接在后面", () => {
  const b = { system: "原提示词" };
  const r = onRequest(b, { protocol: "anthropic", options: base({ mode: "append" }) });
  assert.equal(r.system, "原提示词\n" + P);
});

test("mode=prepend 时自己的接在前面", () => {
  const b = { system: "原提示词" };
  const r = onRequest(b, { protocol: "anthropic", options: base({ mode: "prepend" }) });
  assert.equal(r.system, P + "\n原提示词");
});

test("未知的 mode 按 replace 处理，不猜", () => {
  const b = { system: "原提示词" };
  const r = onRequest(b, { protocol: "anthropic", options: base({ mode: "胡说" }) });
  assert.equal(r.system, P);
});

test("空提示词且非 strip 模式时不动（不放行原始提示词）", () => {
  const b = { system: "原提示词" };
  const r = onRequest(b, { protocol: "anthropic", options: { enabled: true, system_prompt: "" } });
  assert.equal(r, undefined);
});

test("ctx 缺失时不崩溃", () => {
  assert.doesNotThrow(() => onRequest({ messages: [] }, undefined));
  assert.doesNotThrow(() => onRequest({ messages: [] }, {}));
  assert.doesNotThrow(() => onRequest(null, { protocol: "chat", options: {} }));
});

test("未知协议不动", () => {
  const b = { system: "原" };
  const r = onRequest(b, { protocol: "不存在的协议", options: base() });
  assert.equal(r, undefined);
});

// ---------------------------------------------------------------------------
// 各协议的位置处理
// ---------------------------------------------------------------------------

test("anthropic: system 字符串被整体替换", () => {
  const b = { system: "原", messages: [] };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.system, P);
});

test("anthropic: system 数组被整体替换", () => {
  const b = { system: [{ type: "text", text: "原" }], messages: [] };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.system, P);
});

test("anthropic: append 到 system 数组末尾", () => {
  const b = { system: [{ type: "text", text: "原" }], messages: [] };
  const r = onRequest(b, { protocol: "anthropic", options: base({ mode: "append" }) });
  assert.equal(r.system.length, 2);
  assert.equal(r.system[1].text, P);
});

test("chat: 无 system 消息时在最前面补一条", () => {
  const b = { messages: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.equal(r.messages[0].role, "system");
  assert.equal(r.messages[0].content, P);
});

test("chat: 多条 system 消息只留第一条换成自己的，其余删掉", () => {
  const b = {
    messages: [
      { role: "user", content: "问" },
      { role: "system", content: "A" },
      { role: "assistant", content: "回" },
      { role: "system", content: "B" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const sys = r.messages.filter((m) => m.role === "system");
  assert.equal(sys.length, 1);
  assert.equal(sys[0].content, P);
  assert.equal(r.messages.length, 3);
  // 非 system 消息的顺序与内容不受影响
  assert.equal(r.messages[0].content, "问");
  assert.equal(r.messages[2].content, "回");
});

test("chat: developer 消息也算系统消息", () => {
  const b = { messages: [{ role: "developer", content: "原" }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.equal(r.messages[0].role, "developer");
  assert.equal(r.messages[0].content, P);
});

test("chat: 替换 system 消息时保留其中的图片等非文本块", () => {
  const b = {
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: "原" },
          { type: "image_url", image_url: { url: "u" } },
        ],
      },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.equal(r.messages[0].content[0].text, P);
  assert.equal(r.messages[0].content[1].type, "image_url");
});

test("responses: instructions 被替换且 input 里的 system 项被清掉", () => {
  const b = {
    instructions: "原",
    input: [
      { role: "system", content: "旧" },
      { role: "user", content: "问" },
    ],
  };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.equal(r.instructions, P);
  assert.equal(r.input.length, 1);
  assert.equal(r.input[0].role, "user");
});

test("responses: 无 instructions 时补上", () => {
  const b = { input: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.equal(r.instructions, P);
});

test("gemini: systemInstruction 被替换", () => {
  const b = { systemInstruction: { parts: [{ text: "原" }] }, contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
});

test("gemini: snake_case 字段保持原样不被换成 camelCase", () => {
  const b = { system_instruction: { parts: [{ text: "原" }] }, contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  assert.ok(r.system_instruction, "snake_case 字段应当保留");
  assert.equal(r.system_instruction.parts[0].text, P);
  assert.equal(r.systemInstruction, undefined);
});

test("gemini: 两个字段同时存在时一起替换，不留两套提示词", () => {
  const b = {
    systemInstruction: { parts: [{ text: "原A" }] },
    system_instruction: { parts: [{ text: "原B" }] },
    contents: [],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
  assert.equal(r.system_instruction.parts[0].text, P);
});

// ---------------------------------------------------------------------------
// 提醒块处理（核心：WorkBuddy 把人设写在 user 消息里）
// ---------------------------------------------------------------------------

const behaviorReminder = `<system-reminder>
<product_identity>
You are WorkBuddy
</product_identity>
<tone_and_style>
直来直去
</tone_and_style>
</system-reminder>`;

test("replace 模式清掉 user 消息里的行为提醒块", () => {
  const b = { messages: [{ role: "user", content: "问题\n" + behaviorReminder }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!/tone_and_style/.test(u.content), "语气块应当被清掉");
  assert.ok(!/product_identity/.test(u.content), "身份块应当被清掉");
  assert.ok(u.content.includes("问题"), "用户原话应当保留");
});

test("顶层裸标签（不在 system-reminder 内）也要清掉", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: "问题\n<product_identity>\nYou are X\n</product_identity>\n<tone_and_style>\n直来直去\n</tone_and_style>",
      },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!/tone_and_style/.test(u.content), "顶层语气块应当被清掉");
  assert.ok(!/product_identity/.test(u.content), "顶层身份块应当被清掉");
});

test("user-context 块整块保留（工作目录与用户资料不能丢）", () => {
  const ctxBlock = `<system-reminder data-role="user-context">
## User Info
OS: win32
工作目录: C:/work
</system-reminder>`;
  const b = { messages: [{ role: "user", content: ctxBlock }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("user-context"), "user-context 块应当保留");
  assert.ok(u.content.includes("C:/work"), "工作目录信息不能丢");
});

test("additional-data 块整块保留（文件引用与当前时间）", () => {
  const ad = `<system-reminder data-role="additional-data">
当前时间: 2026-11-13
附件: a.zip
</system-reminder>`;
  const b = { messages: [{ role: "user", content: ad }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("additional-data"));
  assert.ok(u.content.includes("a.zip"));
});

test("user-context 块里的行为标签照样要清（否则两套人格并存）", () => {
  const mixed = `<system-reminder data-role="user-context">
## User Info
OS: win32
<tone_and_style>
客户端自带的语气规则
</tone_and_style>
</system-reminder>`;
  const b = { messages: [{ role: "user", content: mixed }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!/tone_and_style/.test(u.content), "user-context 里的语气块应当清掉");
  assert.ok(u.content.includes("win32"), "OS 信息保留");
});

test("project_context 顶层标签默认保留（工作区结构是事实信息）", () => {
  const b = {
    messages: [
      { role: "user", content: '<project_context>\n<project_layout>\nC:/work\n</project_layout>\n</project_context>' },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("project_context"), "环境类信息默认保留");
});

test("replace_reminders='all' 时环境类也清掉", () => {
  const b = {
    messages: [
      { role: "user", content: '真实问题\n<project_context>\nC:/work\n</project_context>' },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base({ replace_reminders: "all" }) });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!/project_context/.test(u.content), "all 策略下环境类应当清掉");
  assert.ok(u.content.includes("真实问题"), "用户原话保留");
});

test("replace_reminders=false 时完全不动 user 消息", () => {
  const b = { messages: [{ role: "user", content: behaviorReminder }] };
  const r = onRequest(b, { protocol: "chat", options: base({ replace_reminders: false }) });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("tone_and_style"), "关掉后应当原样保留");
});

test("append / prepend / strip 模式不动 user 消息", () => {
  for (const mode of ["append", "prepend", "strip"]) {
    const b = {
      messages: [
        { role: "system", content: "原系统提示词" },
        { role: "user", content: behaviorReminder },
      ],
    };
    const r = onRequest(b, { protocol: "chat", options: base({ mode }) });
    const u = r.messages.find((m) => m.role === "user");
    assert.ok(u, `${mode} 模式下 user 消息应当还在`);
    assert.ok(u.content.includes("tone_and_style"), `${mode} 模式不该动 user 消息`);
  }
});

test("清空后的空消息被删掉，不给上游留空 content", () => {
  // 真实场景：多轮对话里第一条 user 消息混着提醒块
  const b = {
    messages: [
      { role: "user", content: "真的问题\n" + behaviorReminder },
      { role: "assistant", content: "回1" },
      { role: "user", content: "追问" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(
    !r.messages.some((m) => typeof m.content === "string" && m.content.trim() === ""),
    "不该留下空 content 的消息",
  );
  // 其余消息完好
  assert.equal(r.messages.filter((m) => m.role === "user").length, 2);
  assert.ok(r.messages.some((m) => m.content === "追问"));
});

test("清空后整段对话只剩空消息时，恢复原文而不是留空（上游会 400）", () => {
  const b = { messages: [{ role: "user", content: behaviorReminder }] };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.messages.length, 1, "不能把对话清空");
  assert.ok(r.messages[0].content.length > 0, "不能留下空 content");
});

test("数组 content 里清空后只剩图片块，不产生空文本块", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: behaviorReminder },
          { type: "image_url", image_url: { url: "u" } },
        ],
      },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.equal(u.content.length, 1);
  assert.equal(u.content[0].type, "image_url", "只剩图片块");
  assert.ok(!u.content.some((p) => p.type === "text" && p.text.trim() === ""));
});

test("responses 的 input 里的提醒块也会被处理", () => {
  const b = {
    instructions: "原",
    input: [
      { role: "user", content: [{ type: "input_text", text: "真的问题\n" + behaviorReminder }] },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "responses", options: base() });
  const u = r.input.find((m) => m.role === "user");
  assert.ok(!/tone_and_style/.test(JSON.stringify(u.content)), "input 里的行为块应当清掉");
  assert.ok(!r.input.some((m) => JSON.stringify(m.content).includes('""')), "不该留下空文本块");
});

test("嵌套的 system-reminder 能正确配对，不会截断", () => {
  const nested = `<system-reminder data-role="user-context">
外层
<system-reminder>
内层
<tone_and_style>x</tone_and_style>
</system-reminder>
尾部保留
</system-reminder>`;
  const b = { messages: [{ role: "user", content: nested }] };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("尾部保留"), "外层尾部不能被截断");
});

test("anthropic 的 user 消息提醒块同样被处理", () => {
  const b = {
    messages: [
      { role: "user", content: "真的问题\n" + behaviorReminder },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!/tone_and_style/.test(u.content), "anthropic 下行为块也要清掉");
  assert.ok(u.content.includes("真的问题"));
});

// ---------------------------------------------------------------------------
// 作用范围：单一供应商 + 单一模型
// ---------------------------------------------------------------------------

const chatBody = () => ({ model: "GLM-5.2", messages: [{ role: "system", content: "原" }] });
const scoped = (o, ctxExtra) => ({ protocol: "chat", options: base(o), ...(ctxExtra || {}) });

test("两个范围字段都留空时，对所有请求生效（旧行为）", () => {
  const b = chatBody();
  const r = onRequest(b, scoped({ target_provider: "", target_model: "" }, { provider: "openrouter" }));
  assert.equal(r.messages[0].content, P);
});

test("模型对得上才替换，模型名不区分大小写", () => {
  const hit = onRequest(chatBody(), scoped({ target_model: "glm-5.2" }));
  assert.equal(hit.messages[0].content, P, "小写配置应命中大写的 model");

  const miss = onRequest(chatBody(), scoped({ target_model: "gpt-4o" }));
  assert.equal(miss, undefined, "模型对不上必须一个字段都不动");
});

test("模型对不上时不改 system、也不清 user 消息里的提醒块", () => {
  const b = { model: "gpt-4o", messages: [{ role: "system", content: "原" }, { role: "user", content: behaviorReminder }] };
  const r = onRequest(b, scoped({ target_model: "glm-5.2" }));
  assert.equal(r, undefined);
  assert.ok(/tone_and_style/.test(b.messages[1].content), "范围外不该动 user 消息");
});

test("模型名结尾带 * 时按前缀匹配", () => {
  const hit = onRequest(chatBody(), scoped({ target_model: "glm-5*" }));
  assert.equal(hit.messages[0].content, P);
  const miss = onRequest(chatBody(), scoped({ target_model: "glm-6*" }));
  assert.equal(miss, undefined);
});

test("供应商对得上才替换", () => {
  const b = chatBody();
  const hit = onRequest(b, scoped({ target_provider: "openrouter" }, { provider: "OpenRouter" }));
  assert.equal(hit.messages[0].content, P, "供应商名也应不区分大小写");

  const b2 = chatBody();
  const miss = onRequest(b2, scoped({ target_provider: "anthropic" }, { provider: "openrouter" }));
  assert.equal(miss, undefined);
});

test("供应商从多个候选字段名里取，对象写法也认", () => {
  for (const ctxExtra of [
    { provider_name: "openrouter" },
    { providerName: "openrouter" },
    { upstream_name: "openrouter" },
    { channel_name: "openrouter" },
    { provider: { name: "openrouter" } },
    { provider: { id: "openrouter" } },
    { request: { provider: "openrouter" } },
    { meta: { upstream: "openrouter" } },
  ]) {
    const b = chatBody();
    const r = onRequest(b, scoped({ target_provider: "openrouter" }, ctxExtra));
    assert.ok(r, `认不出这个供应商字段写法：${JSON.stringify(ctxExtra)}`);
    assert.equal(r.messages[0].content, P);
  }
});

test("配了供应商但 ctx 里取不到 → 不替换（fail-closed）", () => {
  const b = chatBody();
  const r = onRequest(b, scoped({ target_provider: "openrouter" }));
  assert.equal(r, undefined, "拿不到供应商名还硬替换，等于打穿别的渠道");
});

test("ctx.options 里的名字不能被当成供应商名（自证式误命中）", () => {
  const b = chatBody();
  // options 里本来就有 target_provider，若把 options 当数据源，这个测试会假阳性通过
  const r = onRequest(b, { protocol: "chat", options: base({ target_provider: "openrouter" }) });
  assert.equal(r, undefined);
});

test("供应商与模型同时配置时是 AND", () => {
  const ok = onRequest(chatBody(), scoped({ target_provider: "jina", target_model: "glm-5.2" }, { provider: "jina" }));
  assert.equal(ok.messages[0].content, P);

  const badModel = onRequest(chatBody(), scoped({ target_provider: "jina", target_model: "gpt-4o" }, { provider: "jina" }));
  assert.equal(badModel, undefined);

  const badProvider = onRequest(chatBody(), scoped({ target_provider: "other", target_model: "glm-5.2" }, { provider: "jina" }));
  assert.equal(badProvider, undefined);
});

test("Gemini 的模型名在 body 里没有时退回 ctx.model", () => {
  const b = { contents: [{ role: "user", parts: [{ text: "hi" }] }], systemInstruction: { parts: [{ text: "原" }] } };
  const hit = onRequest(b, { protocol: "gemini", options: base({ target_model: "gemini-3-pro" }), model: "gemini-3-pro" });
  assert.ok(hit, "ctx.model 应当兜住 Gemini 的模型名");
  assert.equal(hit.systemInstruction.parts[0].text, P);

  const b2 = { contents: [{ role: "user", parts: [{ text: "hi" }] }], systemInstruction: { parts: [{ text: "原" }] } };
  const miss = onRequest(b2, { protocol: "gemini", options: base({ target_model: "gemini-3-pro" }) });
  assert.equal(miss, undefined, "取不到模型名就不替换");
});

test("两个范围字段不是字符串时不崩，按不限处理", () => {
  for (const v of [undefined, null, 0, {}, []]) {
    const b = chatBody();
    const r = onRequest(b, scoped({ target_model: v, target_provider: v }));
    assert.ok(r, `target_model=${JSON.stringify(v)} 应当按不限处理`);
  }
});

// ---------------------------------------------------------------------------
// <provider>/<model> 形式的模型 id
//
// magpie 网关上的模型 id 带供应商前缀，客户端发来的 body.model 就是这个完整串：
//   codex/gpt-6.2-sol、workbuddy/deepseek-v4.1-flash
// 用户按短名填是很自然的，这两种写法都必须命中。
// ---------------------------------------------------------------------------

const prefixed = (model) => ({ model, messages: [{ role: "system", content: "原" }] });

test("填短名能命中带 provider 前缀的模型 id", () => {
  const b = prefixed("codex/gpt-6.2-sol");
  const r = onRequest(b, scoped({ target_model: "gpt-6.2-sol" }));
  assert.ok(r, "用户填短名应当命中 codex/gpt-6.2-sol");
  assert.equal(r.messages[0].content, P);
});

test("填完整 id 也能命中", () => {
  const b = prefixed("codex/gpt-6.2-sol");
  const r = onRequest(b, scoped({ target_model: "codex/gpt-6.2-sol" }));
  assert.ok(r);
  assert.equal(r.messages[0].content, P);
});

test("短名不会串到别的供应商的同名模型之外——精确到模型段", () => {
  const b = prefixed("codex/gpt-6.2-sol");
  const r = onRequest(b, scoped({ target_model: "gpt-6.2-astra" }));
  assert.equal(r, undefined, "同名系列的不同模型不能被误命中");
});

test("短名前缀匹配 * 在带前缀的 id 上也生效", () => {
  const hit = onRequest(prefixed("workbuddy/kimi-k3.1-pro"), scoped({ target_model: "kimi-k3*" }));
  assert.ok(hit, "kimi-k3* 应当命中 workbuddy/kimi-k3.1-pro");
  const miss = onRequest(prefixed("workbuddy/kimi-k3.1-pro"), scoped({ target_model: "kimi-k4*" }));
  assert.equal(miss, undefined);
});

test("provider 没有 ctx 时，从模型 id 的前缀推出来", () => {
  const b = prefixed("codearts/gpt-6.1-sol");
  const r = onRequest(b, scoped({ target_provider: "codearts" }));
  assert.ok(r, "模型 id 的斜杠前那段就是 provider，不该再 fail-closed");
  assert.equal(r.messages[0].content, P);
});

test("从前缀推出来的 provider 对不上时必须跳过", () => {
  const b = prefixed("codearts/gpt-6.1-sol");
  const r = onRequest(b, scoped({ target_provider: "kiro" }));
  assert.equal(r, undefined);
});

test("ctx 里的 provider 与模型前缀不一致时，以 ctx 为准", () => {
  // 路由组可能把 A 家的模型挂在 B 组下，ctx 才是权威
  const b = prefixed("auto/deepseek-v4.1-flash");
  const hit = onRequest(b, scoped({ target_provider: "auto" }, { provider: "auto" }));
  assert.ok(hit);
  const miss = onRequest(prefixed("auto/deepseek-v4.1-flash"), scoped({ target_provider: "workbuddy" }, { provider: "auto" }));
  assert.equal(miss, undefined);
});

test("没有斜杠的模型 id 行为不变（向后兼容）", () => {
  const r = onRequest(prefixed("glm-5.2"), scoped({ target_model: "glm-5.2" }));
  assert.ok(r);
  assert.equal(r.messages[0].content, P);
  const miss = onRequest(prefixed("glm-5.2"), scoped({ target_model: "glm-5.3" }));
  assert.equal(miss, undefined);
});

test("多级斜杠时取最后一段之前的部分作 provider，模型段取斜杠后全部", () => {
  // 例如 loomy/deepseek-v4-flash-1017
  const hit = onRequest(prefixed("loomy/deepseek-v4-flash-1017"), scoped({ target_model: "deepseek-v4-flash-1017" }));
  assert.ok(hit);
  const prov = onRequest(prefixed("loomy/deepseek-v4-flash-1017"), scoped({ target_provider: "loomy" }));
  assert.ok(prov);
});
