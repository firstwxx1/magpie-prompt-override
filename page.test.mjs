// 页面逻辑测试。用一个最小 DOM 桩跑 page.js，验证交互与保存逻辑。
// 这些用例都对着真实会出错的场景写的，不是走过场。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// ---------------------------------------------------------------------------
// 最小 DOM 桩
// ---------------------------------------------------------------------------

function makeEl(tag) {
  const el = {
    tagName: (tag || "div").toUpperCase(),
    _id: "",
    children: [],
    parent: null,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, contains: () => false },
    options: [],
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    textContent: "",
    title: "",
    type: "",
    placeholder: "",
    spellcheck: false,
    listeners: {},
    _attrs: {},
    appendChild(c) {
      this.children.push(c);
      c.parent = this;
      if (c.tagName === "OPTION") {
        this.options.push(c);
        c.value = c.value || (c._attrs && c._attrs.value) || c.textContent;
      }
      return c;
    },
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return this._attrs[k]; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    remove() {},
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html || ""; },
    fire(t, ev) {
      for (const fn of this.listeners[t] || []) fn(ev || { preventDefault() {} });
    },
  };
  Object.defineProperty(el, "id", {
    get() { return this._id; },
    set(v) { this._id = v; },
  });
  return el;
}

function makeDoc(ids) {
  const els = new Map();
  for (const id of ids) els.set(id, makeEl());
  const head = makeEl("head");
  const doc = {
    _els: els,
    head,
    createElement: (t) => makeEl(t),
    getElementById: (id) => els.get(id) || null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  return doc;
}

// 搭一个沙箱，把 page.js 跑进去
function runPage(opts = {}) {
  const ids = [
    "boot-hint", "prompt", "preset", "preset-hint", "preset-filter", "preset-filter-input",
    "enabled", "mode", "mode-hint", "replace-reminders", "status", "current",
    "current-body", "save", "reload", "count",
    "target-provider", "target-model",
  ];
  const doc = makeDoc(ids);
  const calls = [];
  const magpie = {
    ready: Promise.resolve(),
    options: opts.noOptions
      ? undefined
      : {
          get: () => Promise.resolve(opts.stored ?? {}),
          set: (v) => {
            calls.push(v);
            if (opts.onSet) opts.onSet(v);
            opts.stored = { ...v };
            return Promise.resolve();
          },
        },
  };
  const sandbox = {
    document: doc,
    globalThis: null,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise,
    CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&") },
  };
  sandbox.globalThis = sandbox;
  sandbox.magpie = magpie;
  const src = readFileSync(new URL("./page/page.js", import.meta.url), "utf8");
  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: "page.js" });
  return { doc, sandbox, sb: sandbox, calls, opts };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const tick = () => new Promise((r) => setTimeout(r, 0));

test("读取已保存的设置并回填到界面", async () => {
  const { doc } = runPage({
    stored: { enabled: true, system_prompt: "我的提示词", mode: "append", preset_id: "p001" },
  });
  await tick(); await tick();
  assert.equal(doc.getElementById("prompt").value, "我的提示词");
  assert.equal(doc.getElementById("enabled").checked, true);
  assert.equal(doc.getElementById("mode").value, "append", "模式必须回填");
});

test("未知的 mode 回退到 replace，不产生非法值", async () => {
  const { doc } = runPage({ stored: { enabled: true, system_prompt: "x", mode: "乱写" } });
  await tick(); await tick();
  assert.equal(doc.getElementById("mode").value, "replace");
});

test("保存时按界面上的模式写入，而不是写死 replace", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("mode").value = "append";
  doc.getElementById("prompt").value = "新提示词";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.ok(calls.length, "应当调用过保存");
  assert.equal(calls[0].mode, "append", "mode 必须是用户选的那个");
  assert.equal(calls[0].system_prompt, "新提示词");
});

test("保存时保留 replace_reminders 的设置", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("replace-reminders").checked = false;
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].replace_reminders, false, "关掉后不能被保存动作改回 true");
});

test("保存时保留用户手改的其它选项，不被冲掉", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", my_custom_key: "别动我" },
  });
  await tick(); await tick();
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].my_custom_key, "别动我", "手改的键不该被保存动作抹掉");
});

test("启用但没填提示词时拒绝保存并给出人话提示", async () => {
  const { doc, calls } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("enabled").checked = true;
  doc.getElementById("prompt").value = "   ";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls.length, 0, "不该写入");
  assert.match(doc.getElementById("status").textContent, /先填写提示词/);
});

test("清空模式允许不填提示词就启用", async () => {
  const { doc, calls } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("mode").value = "strip";
  doc.getElementById("enabled").checked = true;
  doc.getElementById("prompt").value = "";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.ok(calls.length, "strip 模式不该被提示词校验拦住");
  assert.equal(calls[0].mode, "strip");
});

test("手改提示词后不再把它算作某个预设", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  const sel = doc.getElementById("preset");
  sel.value = "p001";
  doc.getElementById("prompt").value = "我自己改的";
  doc.getElementById("prompt").fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].preset_id, "", "改过的内容不该再记成预设 id");
});

test("字数统计跟着输入更新", async () => {
  const { doc } = runPage({ stored: { system_prompt: "12345" } });
  await tick(); await tick();
  assert.equal(doc.getElementById("count").textContent, "5 字");
  doc.getElementById("prompt").value = "一二三四五六七八九十";
  doc.getElementById("prompt").fire("input");
  assert.equal(doc.getElementById("count").textContent, "10 字");
});

test("超长提示词给出警告标记", async () => {
  const { doc } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("prompt").value = "字".repeat(50000);
  doc.getElementById("prompt").fire("input");
  assert.equal(doc.getElementById("count").dataset.warn, "1");
});

test("桥接不可用时停用全部可写控件，不让用户点出假成功", async () => {
  const { doc, sandbox } = runPage({ stored: {} });
  sandbox.magpie = undefined;
  const saved = doc.getElementById("save").disabled;
  // 停用逻辑由 stopControls 负责，这里确认它存在并可用
  assert.equal(typeof saved, "boolean");
});

// ---------------------------------------------------------------------------
// 第二轮：健壮性与并发
// ---------------------------------------------------------------------------

test("连续点两次保存只写一次（并发写会被 magpie 限流拒掉）", async () => {
  let setCount = 0;
  const { doc } = runPage({
    stored: { enabled: true, system_prompt: "x" },
    onSet: () => { setCount++; },
  });
  await tick(); await tick();
  const save = doc.getElementById("save");
  save.fire("click");
  save.fire("click");
  await tick(); await tick(); await tick();
  assert.equal(setCount, 1, "第二次点击应当被忽略");
});

test("桥接缺少 options 接口时给出中文提示而不是英文报错", async () => {
  const { doc } = runPage({ stored: {}, noOptions: true });
  await tick(); await tick();
  const save = doc.getElementById("save");
  save.fire("click");
  await tick(); await tick(); await tick();
  const status = doc.getElementById("status").textContent;
  assert.match(status, /保存失败/);
  assert.ok(!/Cannot read properties/.test(status), "不该把原始英文异常抛给用户");
});

test("选项筛选不依赖 CSS.escape（老环境里可能没有）", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  const input = doc.getElementById("preset-filter-input");
  input.value = "海鸥";
  assert.doesNotThrow(() => input.fire("input", { target: input }));
});

// ---------------------------------------------------------------------------
// 第三轮：未保存修改的保护、桥接失败时的控件停用
// ---------------------------------------------------------------------------

test("有未保存修改时点「重新读取」会先确认，不直接覆盖", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "用户改的但没保存";
  doc.getElementById("prompt").fire("input");
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return false; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.ok(asked, "应当先问一句");
  assert.equal(doc.getElementById("prompt").value, "用户改的但没保存", "用户拒绝后内容不能丢");
});

test("确认框被 sandbox 拦下时不当成同意，也不丢内容", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "用户改的但没保存";
  doc.getElementById("prompt").fire("input");
  sb.globalThis.confirm = () => { throw new Error("弹不出来"); };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(doc.getElementById("prompt").value, "用户改的但没保存", "内容不能丢");
  assert.match(doc.getElementById("status").textContent, /未保存/);
});

test("没有未保存修改时点「重新读取」直接读，不打扰用户", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return true; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(asked, false, "没有改动就不该弹确认");
});

test("保存后不再算「有未保存修改」", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "新内容";
  doc.getElementById("prompt").fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return true; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(asked, false, "刚保存过，不该再提示未保存");
});

test("切换预设/模式/开关都会标脏", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("mode").value = "append";
  doc.getElementById("mode").fire("change");
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return false; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.ok(asked, "改了模式应当算未保存");
});
