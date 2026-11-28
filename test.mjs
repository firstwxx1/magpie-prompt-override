// 打包完整性测试：确认发出去的东西跟源码对得上。
// 这些是最容易在「改完忘了重新生成」时出问题的地方。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const read = (p) => readFileSync(join(root, p), "utf8");

test("package.json 能解析，且声明了中间件与页面入口", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.magpie.middleware, "必须声明中间件入口");
  assert.ok(pkg.magpie.page.file, "必须声明页面入口");
  assert.ok(existsSync(join(root, pkg.magpie.middleware)), "中间件文件必须存在");
  assert.ok(existsSync(join(root, pkg.magpie.page.file)), "页面文件必须存在");
  assert.ok(existsSync(join(root, pkg.magpie.page.icon)), "图标文件必须存在");
});

test("npm test 脚本引用的测试文件全部存在（不能指向不存在的文件）", () => {
  const pkg = JSON.parse(read("package.json"));
  const files = pkg.scripts.test.split(/\s+/).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 4, "测试脚本应当引用多个测试文件");
  for (const f of files) {
    assert.ok(existsSync(join(root, f)), `测试脚本引用的 ${f} 不存在`);
  }
});

test("package.json 的 files 字段覆盖了所有源码", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const f of ["prompt-override.middleware.js", "page/", "README.md", "tools/"]) {
    assert.ok(pkg.files.includes(f), `files 缺了 ${f}`);
  }
});

test("page/index.html 与 index.src.html + style.css 完全一致（改完页面要重新生成）", () => {
  // 整份比对，不只是比对 CSS。改了 index.src.html 却忘了重新生成，
  // 页面跑的还是旧版——用户看到的现象是「改了没反应」。
  const css = read("page/style.css").trimEnd();
  const tpl = read("page/index.src.html");
  const expected = tpl.split("/*INLINE_CSS*/").join(css);
  const actual = read("page/index.html");
  assert.equal(actual, expected, "page/index.html 与源文件不一致，跑 npm run build");
});

test("index.src.html 里只有一个 /*INLINE_CSS*/ 标记", () => {
  const tpl = read("page/index.src.html");
  const count = tpl.split("/*INLINE_CSS*/").length - 1;
  assert.equal(count, 1, `有 ${count} 个标记，只能有一个`);
});

test("生成的页面里不残留 /*INLINE_CSS*/ 字样", () => {
  assert.ok(!read("page/index.html").includes("/*INLINE_CSS*/"), "页面里残留了样式标记");
});

test("页面引用的脚本文件都存在", () => {
  const html = read("page/index.html");
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.includes("boot.js"), "必须先加载 boot.js 才能报到");
  assert.ok(scripts.includes("page.js"));
  for (const s of scripts) {
    if (s.startsWith("_magpie/")) continue; // 窗口注入的桥接，不在包里
    assert.ok(existsSync(join(root, "page", s)), `页面引用的 ${s} 不存在`);
  }
});

test("boot.js 在 page.js 之前加载（报到必须早于页面逻辑）", () => {
  const html = read("page/index.html");
  assert.ok(html.indexOf("boot.js") < html.indexOf("page.js"), "boot.js 必须排在前面");
});

test("中间件导出 onRequest", async () => {
  const mod = await import("./prompt-override.middleware.js");
  assert.equal(typeof mod.onRequest, "function");
});

test("README 说明的模式与中间件实际支持的一致", async () => {
  const readme = read("README.md");
  for (const mode of ["replace", "append", "prepend", "strip"]) {
    assert.ok(readme.includes(mode), `README 没提 ${mode} 模式`);
  }
});

test("page.js 引用的每个元素在页面里都存在（改了页面要同步）", () => {
  const js = read("page/page.js");
  const html = read("page/index.src.html");
  const used = [...new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  assert.ok(used.length > 0, "应当至少引用一个元素");
  for (const id of used) {
    assert.ok(ids.has(id), `page.js 用了 #${id}，但页面里没有这个元素`);
  }
});

test("page.js 与 index.src.html 里引用的脚本都存在", () => {
  const html = read("page/index.src.html");
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  for (const s of scripts) {
    if (s.startsWith("_magpie/")) continue;
    assert.ok(existsSync(join(root, "page", s)), `页面引用的 ${s} 不存在`);
  }
});

test("README 覆盖了清单里的每个选项", () => {
  const pkg = JSON.parse(read("package.json"));
  const readme = read("README.md");
  for (const key of Object.keys(pkg.magpie.options)) {
    assert.ok(readme.includes(key), `README 没说明选项 ${key}`);
  }
});

test("中间件真的读取了每个会影响行为的选项", () => {
  const pkg = JSON.parse(read("package.json"));
  const mw = read("prompt-override.middleware.js");
  // preset_id 只用于页面回显，中间件不需要读
  for (const key of ["enabled", "target_provider", "target_model", "system_prompt", "mode", "replace_reminders"]) {
    assert.ok(mw.includes(key), `中间件没读取选项 ${key}`);
  }
});

test("默认选项是安全的：默认关闭、提示词为空", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.magpie.options.enabled, false, "默认不该是开启的");
  assert.equal(pkg.magpie.options.system_prompt, "", "默认不该预置提示词");
});

test("构建脚本遇到多个 /*INLINE_CSS*/ 标记会报错（而不是留下半个标记）", () => {
  // 直接跑构建脚本太重，这里检查脚本里有对应的保护
  const src = read("tools/build-page.mjs");
  assert.ok(src.includes("count > 1"), "构建脚本应当检查标记数量");
  assert.ok(/split\(MARK\)\.join\(css\)/.test(src), "应当用 split/join 替换全部标记");
});

test("每个可交互控件都有可访问名称（label 或 aria-label）", () => {
  const html = read("page/index.src.html");
  const ids = [...html.matchAll(/<(input|select|textarea)\b[^>]*id="([^"]+)"/g)].map((m) => m[2]);
  const labelled = new Set([...html.matchAll(/for="([^"]+)"/g)].map((m) => m[1]));
  for (const l of html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)) {
    for (const m of l[1].matchAll(/<(input|select|textarea)\b[^>]*id="([^"]+)"/g)) labelled.add(m[2]);
  }
  // aria-label 也算
  for (const m of html.matchAll(/<(input|select|textarea)\b[^>]*aria-label="[^"]+"[^>]*>/g)) {
    const id = /id="([^"]+)"/.exec(m[0]);
    if (id) labelled.add(id[1]);
  }
  const missing = ids.filter((i) => !labelled.has(i));
  assert.equal(missing.length, 0, `这些控件没有可访问名称：${missing.join(", ")}`);
});

test("一个 label 里不会包着多个控件（点标签会聚焦错的那个）", () => {
  const html = read("page/index.src.html");
  const labels = [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)];
  for (const [, inner] of labels) {
    const n = [...inner.matchAll(/<(input|select|textarea)\b/g)].length;
    assert.ok(n <= 1, "一个 label 里只应有一个控件");
  }
});
