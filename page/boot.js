// Magpie 要求插件页在 10 秒内“报到”（hello），否则显示“此页面已停止工作”。
//
// 原生的报到只在 _magpie/bridge.js 加载成功时发生一次，而 bridge.js 与
// 页面文件是按同一个令牌分发的：新装或窗口正在刷新插件列表时，这一次请求
// 可能 404；消息也可能在窗口换页时被丢掉。两种情况都表现为“页面没有响应”。
//
// 所以这里自己再报一次到：只要本文件加载成功，就立即发 hello，并在 9 秒内
// 每 400 毫秒重发一次，直到窗口回话。窗口对重复的 hello 是幂等的（只置位
// 已报到并回主题），所以多发无害。
(() => {
  const EVERY_MS = 400;
  const MAX_MS = 9000;
  const pending = new Set();
  let next = 0;
  let answered = false;

  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (!m || m.magpie !== 1) return;
    // 窗口推来的主题/可见性事件也能证明它认识这个页面，不必再报
    if (m.event) { answered = true; applyTheme(m.result); return; }
    if (!pending.has(m.id)) return;
    pending.delete(m.id);
    answered = true;
    globalThis.__magpieHello = m.result; // 主题、context，供页面取用
    applyTheme(m.result);
  });

  // 主题。样式表里有 :root[data-theme="dark"] 这条规则，
  // 但没人给它赋值——窗口把主题告诉我们了，却没人用，
  // 深色模式下页面会按系统偏好渲染，跟 magpie 本身对不上。
  // 只在明确认出是深色时才标 deep，认不出来就交给 prefers-color-scheme。
  function applyTheme(result) {
    try {
      if (!result) return;
      let name = "";
      if (typeof result === "string") name = result;
      else if (result && typeof result === "object") {
        if (typeof result.theme === "string") name = result.theme;
        else if (typeof result.themeName === "string") name = result.themeName;
        else if (result.dark === true) name = "dark";
      }
      if (!name) return;
      var v = String(name).trim().toLowerCase();
      if (v !== "dark" && v !== "light") return;
      if (typeof document === "undefined" || !document.documentElement) return;
      document.documentElement.setAttribute("data-theme", v);
    } catch (err) {
      // 拿不到主题不影响功能，忽略
    }
  }

  function hello() {
    if (answered) return;
    const id = "boot-" + ++next;
    pending.add(id);
    try {
      parent.postMessage({ magpie: 1, id, method: "hello", params: {} }, "*");
    } catch (err) {
      // 跨域或窗口还没准备好时 postMessage 会抛。丢掉这次 id，
      // 下一次心跳再报一次，不能因为一次抛错就永远不再报到。
      pending.delete(id);
    }
  }

  hello();
  const timer = setInterval(hello, EVERY_MS);
  setTimeout(() => clearInterval(timer), MAX_MS);
  addEventListener("pagehide", () => clearInterval(timer));
})();
