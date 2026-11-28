// 人格库与规则数据测试。预设文件是 660 KB 的数据，最容易出的问题是
// 结构不对、id 重复、内容有坑——这些在页面上看不出来，只能靠测试兜住。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 预设文件用的是 globalThis 赋值，不是模块导出，这里读出来求值。
const raw = readFileSync(new URL("./page/presets.js", import.meta.url), "utf8");
const sandbox = { globalThis: {} };
new Function("globalThis", raw)(sandbox.globalThis);
const presets = sandbox.globalThis.PROMPT_PRESETS;

test("预设文件能加载出数组", () => {
  assert.ok(Array.isArray(presets), "预设必须是数组");
  assert.ok(presets.length > 0, "预设不能是空的");
});

test("每个预设都有 id / name / text", () => {
  for (const p of presets) {
    assert.equal(typeof p.id, "string", `${p.name} 缺 id`);
    assert.equal(typeof p.name, "string", `${p.name} 缺 name`);
    assert.equal(typeof p.text, "string", `${p.name} 缺 text`);
  }
});

test("id 不重复（重复会让下拉框选错人格）", () => {
  const ids = presets.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "有重复的 id");
});

test("name 不重复（重名分不清是哪一个人格）", () => {
  const names = presets.map((p) => p.name);
  assert.equal(new Set(names).size, names.length, "有重复的名字");
});

test("没有内容完全相同的两个人格", () => {
  const texts = presets.map((p) => p.text);
  assert.equal(new Set(texts).size, texts.length, "有内容完全一样的预设");
});

test("没有空提示词的预设（选了等于没选）", () => {
  for (const p of presets) {
    assert.ok(p.text.trim().length > 0, `${p.name} 是空的`);
  }
});

test("预设里不含控制字符（会破坏 JSON 请求体）", () => {
  for (const p of presets) {
    assert.ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(p.text), `${p.name} 含控制字符`);
  }
});

test("预设内容长度合理，没有异常巨大的单条", () => {
  for (const p of presets) {
    assert.ok(p.text.length < 200000, `${p.name} 长度异常`);
  }
});

test("预设文件本身大小可控（页面要异步加载，太大会拖慢）", () => {
  assert.ok(raw.length < 2 * 1024 * 1024, "预设文件过大");
});

test("CRLF 会被统一成 LF，避免不同平台上行为不一致", () => {
  const crlf = presets.filter((p) => p.text.includes("\r"));
  assert.equal(crlf.length, 0, `有 ${crlf.length} 条含 CR：${crlf.map((p) => p.name).join(", ")}`);
});

test("分组字段是字符串（optgroup 的 label 必须是字符串）", () => {
  for (const p of presets) {
    assert.ok(p.group === undefined || typeof p.group === "string", `${p.name} 的 group 类型不对`);
  }
});
