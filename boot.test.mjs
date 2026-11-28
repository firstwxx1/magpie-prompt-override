// boot.js 测试：报到逻辑。这是插件新装时最常见的故障点，用例覆盖
// 「报到必须重发」「窗口回话后停止重发」「postMessage 抛错不能卡死」。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("./page/boot.js", import.meta.url), "utf8");

// 搭一个假窗口：记录 postMessage，可以模拟回话、模拟抛错。
function runBoot(opts = {}) {
  const sent = [];
  const listeners = [];
  const parent = {
    postMessage(msg) {
      if (opts.throwOnPost) throw new Error("跨域了");
      sent.push(msg);
    },
  };
  const timers = [];
  const rootAttrs = {};
  const root = {
    setAttribute(k, v) { rootAttrs[k] = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(rootAttrs, k) ? rootAttrs[k] : null; },
  };
  const sandbox = {
    parent,
    globalThis: null,
    document: { documentElement: root },
    setInterval(fn, ms) { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearInterval() {},
    setTimeout(fn, ms) { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout() {},
    addEventListener(t, fn) { if (t === "message") listeners.push(fn); },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: "boot.js" });
  return { sent, listeners, sandbox, timers };
}

test("加载后立刻报到一次", () => {
  const { sent } = runBoot();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "hello");
  assert.equal(sent[0].magpie, 1);
  assert.ok(sent[0].id, "要有请求 id 才能对上回话");
});

test("窗口没回话时会继续重发（不能只报一次就放弃）", () => {
  const { sent, timers } = runBoot();
  const heartbeat = timers.find((t) => t.ms === 400);
  assert.ok(heartbeat, "必须有重发心跳");
  heartbeat.fn();
  assert.equal(sent.length, 2, "心跳应当再报一次");
  heartbeat.fn();
  assert.equal(sent.length, 3);
});

test("重发的间隔不能超过 Magpie 的 10 秒时限", () => {
  const { timers } = runBoot();
  const heartbeat = timers.find((t) => t.ms === 400);
  const stop = timers.find((t) => t.ms === 9000);
  assert.ok(heartbeat && stop, "必须有重发与停止两个定时器");
  assert.ok(heartbeat.ms < 1000, "间隔太大，来不及在时限内报到");
  assert.ok(stop.ms < 10000, "停止时间必须早于 Magpie 的 10 秒判定");
});

test("窗口回话后停止重发", () => {
  const b = runBoot();
  const first = b.sent[0];
  b.listeners.forEach((fn) =>
    fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: { theme: "dark" } } }),
  );
  const heartbeat = b.timers.find((t) => t.ms === 400);
  heartbeat.fn();
  assert.equal(b.sent.length, 1, "回话后不该再报");
});

test("回话的主题被记录下来供页面取用", () => {
  const b = runBoot();
  const first = b.sent[0];
  b.listeners.forEach((fn) =>
    fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: { theme: "dark" } } }),
  );
  assert.equal(b.sandbox.__magpieHello.theme, "dark");
});

test("postMessage 抛错时不卡死，下一次心跳继续报", () => {
  const b = runBoot({ throwOnPost: true });
  assert.equal(b.sent.length, 0);
  const heartbeat = b.timers.find((t) => t.ms === 400);
  assert.doesNotThrow(() => heartbeat.fn(), "心跳不该因为抛错而崩掉");
});

test("来自非父窗口的消息被忽略", () => {
  const b = runBoot();
  b.listeners.forEach((fn) => fn({ source: { name: "别的窗口" }, data: { magpie: 1, id: b.sent[0].id } }));
  const heartbeat = b.timers.find((t) => t.ms === 400);
  heartbeat.fn();
  assert.equal(b.sent.length, 2, "别处来的消息不该被当成回话");
});

test("不是 magpie 协议的消息被忽略", () => {
  const b = runBoot();
  b.listeners.forEach((fn) => fn({ source: b.sandbox.parent, data: { hello: "world" } }));
  const heartbeat = b.timers.find((t) => t.ms === 400);
  heartbeat.fn();
  assert.equal(b.sent.length, 2);
});

// ---------------------------------------------------------------------------
// 第三轮：主题
// ---------------------------------------------------------------------------

test("窗口回话里的深色主题会写到根元素上", () => {
  const b = runBoot();
  const first = b.sent[0];
  b.listeners.forEach((fn) =>
    fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: { theme: "dark" } } }),
  );
  const el = b.sandbox.document && b.sandbox.document.documentElement;
  assert.ok(el, "要有 document.documentElement");
  assert.equal(el.getAttribute("data-theme"), "dark");
});

test("浅色主题同样会写上", () => {
  const b = runBoot();
  const first = b.sent[0];
  b.listeners.forEach((fn) =>
    fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: { theme: "light" } } }),
  );
  assert.equal(b.sandbox.document.documentElement.getAttribute("data-theme"), "light");
});

test("认不出的主题不会乱设（交给 prefers-color-scheme）", () => {
  const b = runBoot();
  const first = b.sent[0];
  b.listeners.forEach((fn) =>
    fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: { theme: "蓝色" } } }),
  );
  assert.equal(b.sandbox.document.documentElement.getAttribute("data-theme"), null);
});

test("没有主题信息时也不报错", () => {
  const b = runBoot();
  const first = b.sent[0];
  assert.doesNotThrow(() => {
    b.listeners.forEach((fn) =>
      fn({ source: b.sandbox.parent, data: { magpie: 1, id: first.id, result: {} } }),
    );
  });
});
