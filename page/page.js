// 插件页：读写本插件在 plugins.json 里的选项。页面在 sandbox 里，
// 碰不到网络也碰不到 magpie 的接口，一切都经 bridge 转给窗口。
//
// 这里只有两样东西：提示词本身，和怎么处理原来的提示词。不分 Agent、
// 不分模型——网关级就是只要请求过网关，一律换成这一段。
const $ = (id) => document.getElementById(id);
let presets = Array.isArray(globalThis.PROMPT_PRESETS) ? globalThis.PROMPT_PRESETS : [];
let presetsReady = presets.length > 0;
let lastOptions = null;
let customDraft = "";
let currentPreset = "";
let presetFilter = "";
// 保存进行中。防止连点造成并发写入。
let saving = false;
// 用户改过界面但还没保存。用来在「重新读取」前提醒一句。
let dirty = false;
// 按 id 索引的人格表。筛选时每次都 find 一遍是 O(n²)，
// 40 个人格 × 40 个选项 = 1600 次比较，其中还夹着超长字符串比较。
let presetById = new Map();

function setupPresets() {
  const groups = new Map();
  presetById = new Map();
  for (const preset of presets) {
    if (!preset || typeof preset.id !== "string" || typeof preset.text !== "string") continue;
    presetById.set(preset.id, preset);
    const groupName = typeof preset.group === "string" ? preset.group : "其他";
    if (!groups.has(groupName)) {
      const group = document.createElement("optgroup");
      group.label = groupName;
      $("preset").appendChild(group);
      groups.set(groupName, group);
    }
    const option = document.createElement("option");
    option.value = preset.id;
    option.textContent = preset.name;
    groups.get(groupName).appendChild(option);
  }
}

// 人格库有 660 KB，不能挡在“向窗口报到”前面：报到晚了，Magpie 会判定
// 页面首次绘制没有回应，直接显示“此页面已停止工作”。所以先报到，
// 人格库之后再异步加载，失败就重试两次，仍不行就让用户手动填写。
function loadPresets(attempt = 0) {
  addScript("presets.js" + (attempt ? "?retry=" + attempt : ""), PRESET_TIMEOUT_MS).then((ok) => {
    // 脚本即使被判定超时，也可能稍后才真正执行完。
    // 这时数据其实已经到位，不必再重试一遍 660 KB。
    if (Array.isArray(globalThis.PROMPT_PRESETS) && globalThis.PROMPT_PRESETS.length) {
      applyPresets(globalThis.PROMPT_PRESETS);
      return;
    }
    if (attempt < 2) { loadPresets(attempt + 1); return; }
    presetHint("人格列表没有加载成功，可以继续手动填写提示词。");
  });
}

function presetHint(text) {
  const el = $("preset-hint");
  if (el) el.textContent = text;
}

function applyPresets(list) {
  if (presetsReady || !Array.isArray(list) || !list.length) return;
  presets = list;
  presetsReady = true;
  setupPresets();
  presetHint("选择后会填入下方，可继续编辑；点击「保存设置」后生效。");
  applyPresetFilter();
  if (lastOptions) selectPresetFor(lastOptions);
}

// 按关键字过滤人格列表。40 个条目用滚动找太费事，输两个字就能筛。
//
// 不用 <option hidden>：各浏览器对隐藏选项的支持不一致，
// Chromium 会把隐藏的选项照样列出来，用户看到「筛选没生效」。
// 改成直接改 display + disabled，两个属性各浏览器都认。
function applyPresetFilter() {
  const sel = $("preset");
  if (!sel) return;
  const q = presetFilter.trim().toLowerCase();
  // 先记住当前选中项，筛完还要保持它可见
  const keep = sel.value;
  let shown = 0;
  for (const opt of sel.options) {
    if (!opt.value) {
      opt.style.display = "";
      opt.disabled = false;
      continue;
    }
    const preset = presetById.get(opt.value);
    const hit = !q || (preset && (preset.name + " " + preset.id + " " + (preset.group || "")).toLowerCase().includes(q));
    opt.style.display = hit ? "" : "none";
    opt.disabled = !hit;
    if (hit) shown++;
  }
  // 选中项被筛掉了就把选择清空，别让下拉框显示一个看不见的选项
  if (keep) {
    let stillThere = false;
    for (const opt of sel.options) {
      if (opt.value === keep && !opt.disabled) { stillThere = true; break; }
    }
    if (stillThere) sel.value = keep;
    else sel.value = "";
  }
  const filterBox = $("preset-filter");
  if (filterBox && q) {
    filterBox.textContent = shown ? `匹配 ${shown} 个人格` : "没有匹配的人格，可以直接手写提示词";
  } else if (filterBox) {
    filterBox.textContent = "";
  }
}

function findPresetById(id) {
  if (!id) return null;
  const hit = presetById.get(id);
  if (hit) return hit;
  // 索引还没建好（人格库还没到）时退回线性查找
  return presets.find((p) => p.id === id) || null;
}

function selectPresetFor(o) {
  const text = $("prompt").value;
  // 先按长度筛一遍。人格文本动辄几万字，逐个全等比较又慢又没必要。
  const byText = presets.find((p) => p.text.length === text.length && p.text === text);
  const match = findPresetById(o.preset_id) || byText;
  currentPreset = match ? match.id : "";
  $("preset").value = currentPreset;
  customDraft = currentPreset ? "" : text;
}

function choosePreset() {
  if (!currentPreset) customDraft = $("prompt").value;
  const selected = findPresetById($("preset").value);
  currentPreset = selected ? selected.id : "";
  $("prompt").value = selected ? selected.text : customDraft;
  updateCount();
}

// 桥接的调用是发消息给父窗口，等它回。如果父窗口是旧版 magpie（不认识
// options.set 这条消息），Promise 永远不返回，按钮就一直卡在"保存中"，
// 看起来像点不动。所以每个调用都要有超时，宁可报错也不无限等。
const CALL_TIMEOUT_MS = Number(globalThis.__magpieCallTimeoutMs) || 8000;

function withTimeout(promise, what) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(
        new Error(
          "窗口 " +
            CALL_TIMEOUT_MS / 1000 +
            " 秒没有回应" +
            what +
            "。多半是 magpie 版本比插件旧，或者页面是缓存的旧版：强制刷新一次（Ctrl+Shift+R），还不行就重启 magpie。",
        ),
      );
    }, CALL_TIMEOUT_MS);
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// 把服务端的原始错误翻成人话，翻不动的原样返回
function friendly(err) {
  const m = String((err && err.message) || err || "");
  if (/once a second|429/i.test(m)) {
    return "刚保存过一次，magpie 限制每秒只能写一次，等一秒再点。";
  }
  if (/no plugin page/i.test(m)) {
    return "magpie 不认识这个插件的页面定义，去插件列表里关掉再打开一次。";
  }
  // 桥接对象缺接口：magpie 版本比插件旧，或者 bridge.js 没加载成功
  if (/is not a function|Cannot read properties of undefined \(reading '(get|set|then)'\)/.test(m)) {
    return "页面桥接不完整，magpie 版本比插件旧或脚本没加载成功。强制刷新一次（Ctrl+Shift+R），还不行就重启 magpie。";
  }
  return m;
}

// 调用桥接接口前先确认它在。旧版 magpie 可能没有某个方法，
// 直接调用会抛 TypeError，用户看到的是没头没尾的英文报错。
//
// magpie.ready 是一个 Promise（不是方法），magpie.options.get/set 是方法。
// 这里两种都照顾到：函数就调用，不是函数就当现成的值用。
function bridgeCall(obj, method, args) {
  if (!obj) {
    throw new Error("窗口没有提供 " + method + " 接口，magpie 版本比插件旧。");
  }
  var v = obj[method];
  if (typeof v === "function") return v.apply(obj, args || []);
  if (v === undefined || v === null) {
    throw new Error("窗口没有提供 " + method + " 接口，magpie 版本比插件旧。");
  }
  return v;
}

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text || "";
  el.dataset.kind = kind || "";
}

// 字数统计。提示词是要发给模型的，太长会挤掉上下文——让人事先看见。
function updateCount() {
  const el = $("count");
  if (!el) return;
  const text = $("prompt").value || "";
  const n = text.length;
  el.textContent = n ? `${n} 字` : "";
  el.dataset.warn = n > 40000 ? "1" : "";
  el.title = n > 40000 ? "超过 4 万字，可能挤占模型的上下文空间，建议精简" : "";
}

function fill(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  lastOptions = o;
  $("prompt").value = typeof o.system_prompt === "string" ? o.system_prompt : "";
  $("target-provider").value = typeof o.target_provider === "string" ? o.target_provider : "";
  $("target-model").value = typeof o.target_model === "string" ? o.target_model : "";
  selectPresetFor(o);
  $("enabled").checked = o.enabled === true;
  const mode = ["replace", "append", "prepend", "strip"].includes(o.mode) ? o.mode : "replace";
  $("mode").value = mode;
  const rr = $("replace-reminders");
  if (rr) rr.checked = o.replace_reminders !== false;
  // 界面已经跟磁盘上的配置一致了，标脏清掉。
  // 保存后也会走这里，所以保存完不会残留「有未保存修改」的状态。
  dirty = false;
  updateCount();
  showCurrent(o);
}

function showCurrent(o) {
  const box = $("current");
  const body = $("current-body");
  if (!o || !Object.keys(o).length) {
    box.hidden = true;
    body.textContent = "";
    return;
  }
  // 提示词可能很长，摘要里只给前 60 个字
  const view = {
    enabled: o.enabled === true,
    target_provider: o.target_provider || "（不限）",
    target_model: o.target_model || "（不限）",
    mode: o.mode || "replace",
    replace_reminders: o.replace_reminders !== false,
    system_prompt: o.system_prompt,
  };
  if (typeof view.system_prompt === "string") {
    const s = view.system_prompt;
    view.system_prompt =
      s.length > 60 ? s.slice(0, 60) + "…（共 " + s.length + " 字）" : s;
  }
  box.hidden = false;
  body.textContent = JSON.stringify(view, null, 2);
}

async function load(quiet) {
  if (!quiet) setStatus("读取中…");
  try {
    const opts = await withTimeout(bridgeCall(magpie.options, "get"), "读取选项");
    fill(opts);
    if (!quiet) setStatus("");
  } catch (err) {
    setStatus("读取失败：" + friendly(err), "error");
  }
}

// 重新读取会丢掉用户还没保存的编辑。用户辛辛苦苦写了一段提示词，
// 点一下「重新读取」就没了，还没任何提示——这是最容易惹火用户的地方。
// 有未保存改动时先确认再读。
async function reload() {
  if (dirty) {
    const ok = confirmDiscard();
    if (!ok) return;
  }
  await load(false);
}

// 确认框在 sandbox 里可能被拦（弹不出来）。弹不出来时不能当成「用户同意」，
// 也不能当成「用户拒绝」——那会让按钮看起来没反应。
// 弹不出来就返回 false（不读），用户可以再点保存。
function confirmDiscard() {
  try {
    return globalThis.confirm("当前有未保存的修改，重新读取会丢掉它们。确定要重新读取吗？");
  } catch (err) {
    setStatus("有未保存的修改。要重新读取请先保存，或刷新页面放弃修改。", "error");
    return false;
  }
}

// 标脏：用户改过任何会影响结果的控件。
function markDirty() {
  dirty = true;
}

async function save(ev) {
  if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
  // 保存期间再点一次会并发写两次。magpie 限制每秒只能写一次，
  // 第二次会被拒，用户看到「保存失败」但其实第一次已经存上了。
  if (saving) return;
  saving = true;
  const btn = $("save");
  btn.disabled = true;
  setStatus("保存中…");
  try {
    const mode = $("mode").value;
    const prompt = $("prompt").value;
    // strip 是“删掉提示词”，本来就不需要提示词内容。
    // 其余模式没有提示词就不该启用——那等于什么都不做，用户以为开了。
    if ($("enabled").checked && mode !== "strip" && !prompt.trim()) {
      throw new Error("请先填写提示词，再启用替换。");
    }
    // 把上次读到的、页面不管的键原样带回去。options.set 是整体写入，
    // 不带回去的键会被冲掉——用户手改 plugins.json 加的东西不该被点一次
    // 保存就抹了。
    const next = { ...(lastOptions || {}) };
    next.enabled = $("enabled").checked;
    next.system_prompt = prompt;
    next.mode = mode;
    next.preset_id = currentPreset;
    // 作用范围按填写值原样存，比对时中间件自己转小写。
    next.target_provider = $("target-provider").value.trim();
    next.target_model = $("target-model").value.trim();
    const rr = $("replace-reminders");
    next.replace_reminders = rr ? rr.checked !== false : true;
    // 不依赖 set 的返回值：桥接只保证写入成功，返回什么由窗口决定。
    // 写完再读一次，看到的才是 plugins.json 里真正存下的东西。
    await withTimeout(bridgeCall(magpie.options, "set", [next]), "保存");
    const saved = await withTimeout(bridgeCall(magpie.options, "get"), "读回保存结果");
    fill(saved && typeof saved === "object" ? saved : next);
    setStatus("已保存，下一个请求生效。", "ok");  } catch (err) {
    setStatus("保存失败：" + friendly(err), "error");
  } finally {
    saving = false;
    btn.disabled = false;
  }
}

// 不走表单提交：插件页面在 sandbox 里，CSP 写着 form-action 'none'，
// 提交型按钮在沙箱里会被直接拦掉，submit 事件根本不触发，点了就是没反应。
// 所以按钮是 type="button"，走 click。
if (presetsReady) setupPresets();
$("preset").addEventListener("change", () => {
  choosePreset();
  markDirty();
});
$("save").addEventListener("click", save);
$("reload").addEventListener("click", reload);
$("prompt").addEventListener("input", () => {
  updateCount();
  markDirty();
  // 提示词被手改过，就不再属于任何一个预设了。否则保存时会把 preset_id
  // 记成那个预设，下次打开时选中项和实际内容对不上。
  const sel = $("preset");
  if (sel && sel.value) {
    const preset = findPresetById(sel.value);
    if (!preset || preset.text !== $("prompt").value) {
      currentPreset = "";
      sel.value = "";
      customDraft = $("prompt").value;
    }
  }
});
$("enabled")?.addEventListener?.("change", markDirty);
$("replace-reminders")?.addEventListener?.("change", markDirty);
$("target-provider")?.addEventListener?.("input", markDirty);
$("target-model")?.addEventListener?.("input", markDirty);
$("preset-filter-input")?.addEventListener?.("input", (e) => {
  presetFilter = e.target.value || "";
  applyPresetFilter();
});
$("mode")?.addEventListener?.("change", () => {
  markDirty();
  const strip = $("mode").value === "strip";
  $("prompt").disabled = false; // strip 也允许填，只是没用到
  const hint = $("mode-hint");
  if (hint) {
    hint.textContent = strip
      ? "清空模式：把上游的系统提示词删掉，不加任何内容。"
      : $("mode").value === "append"
        ? "追加模式：保留原提示词，你的接在后面（提示缓存仍然有效）。"
        : $("mode").value === "prepend"
          ? "前置模式：你的放在原提示词前面（上游每轮都要重读整段，缓存失效）。"
          : "整体替换：原系统提示词整段换成你的，只保留这一段。";
  }
});

// 页面已经能跑起来，撤掉「脚本没加载」的兜底提示
$("boot-hint")?.remove?.();

// 桥接脚本与页面文件走同一个令牌分发：新装或窗口刷新插件列表时，这一次
// 请求可能短暂 404，页面就永远收不到 magpie 对象。这里重试几次，
// 通常几百毫秒内就能补上，用户不必刷新。
const BRIDGE_RETRIES = Number(globalThis.__magpieBridgeRetries ?? 12);
const BRIDGE_DELAY_MS = Number(globalThis.__magpieBridgeDelayMs ?? 300);

const SCRIPT_TIMEOUT_MS = Number(globalThis.__magpieScriptTimeoutMs ?? 1500);

// 人格库 660 KB，冷缓存或杀毒软件首次扫描时可能加载很久。
// 跟只有几 KB 的 bridge.js 用同一个 1.5 秒超时，会误判成加载失败，
// 然后重试三次——同一个大文件白下载三遍，用户还看到
// 「人格列表没有加载成功」。这里给大文件单独放宽。
const PRESET_TIMEOUT_MS = Number(globalThis.__magpiePresetTimeoutMs ?? 15000);

// 请求既没成功也没失败时也要收尾，否则会一直挂着等
function addScript(src, timeoutMs) {
  return new Promise((resolve) => {
    if (!document.createElement || !document.head) return resolve(false);
    const s = document.createElement("script");
    const done = (ok) => { clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs || SCRIPT_TIMEOUT_MS);
    s.src = src;
    s.onload = () => done(true);
    s.onerror = () => done(false);
    document.head.appendChild(s);
  });
}

async function ensureBridge(attempt = 0) {
  if (globalThis.magpie) return true;
  if (attempt >= BRIDGE_RETRIES) return false;
  if (attempt > 0) await new Promise((r) => setTimeout(r, BRIDGE_DELAY_MS));
  if (globalThis.magpie) return true;
  await addScript("_magpie/bridge.js?retry=" + attempt);
  return ensureBridge(attempt + 1);
}

function stopControls() {
  // 桥接不可用时，所有能改配置的控件都要停用。
  // 漏掉一两个，用户改了以为生效了，其实根本没存进去。
  const ids = [
    "save",
    "reload",
    "enabled",
    "mode",
    "prompt",
    "preset",
    "preset-filter-input",
    "replace-reminders",
    "target-provider",
    "target-model",
  ];
  for (const id of ids) {
    const el = $(id);
    if (el) el.disabled = true;
  }
}

if (globalThis.magpie) {
  start();
} else {
  setStatus("正在重新加载页面桥接…");
  ensureBridge().then((ok) => {
    if (ok && globalThis.magpie) { setStatus(""); start(); return; }
    setStatus("页面桥接没有加载成功，请刷新页面（Ctrl+Shift+R）再试。", "error");
    stopControls();
  });
}

function start() {
  withTimeout(bridgeCall(magpie, "ready"), "完成握手").then(
    () => {
      load(true);
      if (!presetsReady) loadPresets();
    },
    (err) => setStatus("窗口没有应答：" + friendly(err), "error"),
  );
}
