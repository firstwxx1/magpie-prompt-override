// 由 index.src.html + style.css 生成 index.html：把样式内嵌进页面。
// 插件页面的资源若偶发取不到，外链样式会让整页失去样式；内嵌后至少版式还在。
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const page = join(here, "..", "page");
const css = readFileSync(join(page, "style.css"), "utf8").trimEnd();
const tpl = readFileSync(join(page, "index.src.html"), "utf8");

const MARK = "/*INLINE_CSS*/";
const count = tpl.split(MARK).length - 1;
if (count === 0) throw new Error("index.src.html 缺少 /*INLINE_CSS*/ 标记");
if (count > 1) {
  // 多个标记只替换第一个，剩下的会原样留在产物里，
  // 页面上会出现 /*INLINE_CSS*/ 这段字，样式全乱。
  throw new Error("index.src.html 里有 " + count + " 个 /*INLINE_CSS*/ 标记，只能有一个");
}

// 用 split/join 替换全部标记。String.replace 传字符串只换第一个，
// 这里虽然只有一个标记，但换成这个写法更不容易在以后出错。
const out = tpl.split(MARK).join(css);
if (out.includes(MARK)) throw new Error("替换后仍残留 /*INLINE_CSS*/ 标记");
writeFileSync(join(page, "index.html"), out, "utf8");
console.log("page/index.html 已生成：内嵌样式 " + css.length + " 字节");
